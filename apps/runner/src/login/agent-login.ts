import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AGENT_CATALOG_PROBE_ENV,
  AGENT_CATALOG_PROBE_PREFIX,
  AGENT_HOME_DIR,
  AGENT_HOME_ENV,
  AGENT_LOGIN_CODE_POLL_MS,
  AGENT_LOGIN_ENV,
  AGENT_LOGIN_TTL_MS,
  AGENT_LOGIN_URL_TIMEOUT_MS,
  AGENT_LOGIN_USER_CODE_PATTERN,
  AGENT_LOGIN_VERIFY_TIMEOUT_MS,
  type AgentLoginAgent,
  AgentLoginAgentSchema,
  type AgentLoginFailureCode,
  IdSchema,
  isAgentLoginUrl,
  type RunnerAgentLoginCodeResponse,
  RunnerAgentLoginCodeResponseSchema,
  type RunnerAgentLoginPrompt,
  type RunnerAgentLoginResult,
  runnerAgentLoginCodePath,
  runnerAgentLoginPromptPath,
  runnerAgentLoginResultPath,
  SANDBOX_RUNNER_EPOCH,
  SANDBOX_RUNNER_EPOCH_HEADER,
} from '@app/protocol';
import { readRunnerCa } from '../connection/runner-tls.js';
import { agentEnvironment } from '../drivers/agent-process.js';
import {
  CLAUDE_MORE_MODELS_TIMEOUT_MS,
  readLoginMetadata,
  readProbeModels,
  ProbeSignedOut,
} from './login-metadata.js';
import type { Logger } from '../log.js';
import { secrets } from '../secrets.js';

/*
 * Sign-in mode of the runner (docs/protocol.md, "Agent accounts", "Signing
 * in with the CLI"). In a sign-in sandbox the runner attaches no session: it
 * runs the unmodified agent CLI's own login with the account's credential
 * volume as the CLI's home, finds the sign-in address (and Codex's one-time
 * code) in what the CLI prints, reports only that to the server, writes the
 * code the user pasted to the CLI's input, and reports how the CLI ended.
 * After success it can also relay the CLI's sign-in email and model catalog.
 * It keeps the sign-in code in memory only. A CLI catalog probe uses the
 * account's writable mount so the agent can persist token rotation.
 */

/** Configuration of the sign-in mode, read from the container's environment. */
export interface AgentLoginConfig {
  /** Server base URL for HTTP (`http(s)://`). */
  serverUrl: string;
  /** Installation CA certificate installed at process startup. */
  caCertificate?: string;
  /** The sign-in id (`ORCH_SANDBOX_ID`). */
  loginId: string;
  /** Bearer token of the sign-in. Secret: never logged. */
  runnerToken: string;
  /** The agent to sign in (`ORCH_AGENT_LOGIN`). */
  agent: AgentLoginAgent;
  /** The CLI's home: the account's credential volume (`ORCH_AGENT_HOME`). */
  agentHome: string;
  /** Selects read-only catalog discovery instead of interactive login. */
  probe?: 'cli_login' | 'oauth_token';
  /**
   * Replaces the CLI command (`ORCH_AGENT_LOGIN_COMMAND`, a JSON array):
   * tests only, to run a fake CLI. Run with plain pipes.
   */
  command?: readonly string[];
  /** Replaces the account status command in tests. */
  identityCommand?: readonly string[];
  /** Replaces the Claude model listing command in tests. */
  modelCommand?: readonly string[];
  /** Replaces native Claude model discovery in tests. */
  fullModelCommand?: readonly string[];
}

/** Deadlines of a sign-in, in milliseconds; the protocol's by default. */
export interface AgentLoginTimings {
  /** How long the CLI has to print its address. */
  urlMs: number;
  /** How long the CLI has to finish once it got the code. */
  verifyMs: number;
  /** How often the server is asked for the code. */
  pollMs: number;
  /** How long the whole sign-in may take. */
  deadlineMs: number;
}

/** The protocol's deadlines. */
export const DEFAULT_AGENT_LOGIN_TIMINGS: Readonly<AgentLoginTimings> = {
  urlMs: AGENT_LOGIN_URL_TIMEOUT_MS,
  verifyMs: AGENT_LOGIN_VERIFY_TIMEOUT_MS,
  pollMs: AGENT_LOGIN_CODE_POLL_MS,
  deadlineMs: AGENT_LOGIN_TTL_MS,
};

/** Variable that replaces the CLI command, for tests. */
export const AGENT_LOGIN_COMMAND_ENV = 'ORCH_AGENT_LOGIN_COMMAND';

/** How a CLI is started for its login. */
interface LoginRecipe {
  /** Executable and arguments. */
  readonly command: readonly string[];
  /** Variable naming the CLI's home. */
  readonly homeVariable: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME';
  /** What ends the line of a code written to the CLI: `\r` for a terminal, `\n` for a pipe. */
  readonly newline: '\r' | '\n';
}

/**
 * The login command of each CLI.
 *
 * @remarks
 * Claude Code: `claude auth login`, its documented shell sign-in, under a
 * pseudo-terminal (`script`, util-linux) because its paste prompt is
 * interactive; the terminal is made wide so the address is never wrapped.
 * Codex: `codex login --device-auth`, its documented headless sign-in, which
 * prints an address and a one-time code and waits for the approval.
 */
const RECIPES: Readonly<Record<AgentLoginAgent, LoginRecipe>> = {
  'claude-code': {
    command: [
      'script',
      '--quiet',
      '--flush',
      '--return',
      '--command',
      'stty cols 2000 rows 50 2>/dev/null; exec claude auth login',
      '/dev/null',
    ],
    homeVariable: 'CLAUDE_CONFIG_DIR',
    newline: '\r',
  },
  codex: {
    command: ['codex', 'login', '--device-auth'],
    homeVariable: 'CODEX_HOME',
    newline: '\n',
  },
};

/**
 * Tells whether the container asks for the sign-in mode.
 *
 * @param env - The runner's environment.
 * @returns True when `ORCH_AGENT_LOGIN` is set.
 */
export function isAgentLoginMode(env: NodeJS.ProcessEnv): boolean {
  return (env[AGENT_LOGIN_ENV] ?? '') !== '';
}

/**
 * Reads the sign-in mode's configuration.
 *
 * @param env - The runner's environment.
 * @returns The configuration.
 * @throws Error naming the variable at fault, never quoting a value.
 */
export function loadAgentLoginConfig(env: NodeJS.ProcessEnv): AgentLoginConfig {
  const mode = env[AGENT_LOGIN_ENV] ?? '';
  const isProbe = mode.startsWith(AGENT_CATALOG_PROBE_PREFIX);
  const probe = env[AGENT_CATALOG_PROBE_ENV];
  if (
    isProbe !== (probe !== undefined) ||
    (probe !== undefined && probe !== 'cli_login' && probe !== 'oauth_token')
  )
    throw new Error(`${AGENT_CATALOG_PROBE_ENV} must name the account kind for a catalog probe`);
  const agent = AgentLoginAgentSchema.safeParse(
    isProbe ? mode.slice(AGENT_CATALOG_PROBE_PREFIX.length) : mode,
  );
  if (!agent.success) throw new Error(`${AGENT_LOGIN_ENV} must be claude-code or codex`);
  const loginId = IdSchema.safeParse(env.ORCH_SANDBOX_ID);
  if (!loginId.success) throw new Error('ORCH_SANDBOX_ID must be a UUID');
  const runnerToken = env.ORCH_RUNNER_TOKEN ?? '';
  if (runnerToken === '') throw new Error('ORCH_RUNNER_TOKEN is required');
  const raw = env.ORCH_SERVER_URL ?? '';
  let url: URL;
  try {
    url = new URL(raw.replace(/^ws(s?):/, 'http$1:'));
  } catch {
    throw new Error('ORCH_SERVER_URL must be a URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('ORCH_SERVER_URL must be an http(s) or ws(s) URL');
  }
  const caCertificate = readRunnerCa(env, url.href);
  const agentHome = env[AGENT_HOME_ENV] ?? AGENT_HOME_DIR;
  if (!agentHome.startsWith('/')) throw new Error(`${AGENT_HOME_ENV} must be an absolute path`);
  let command: string[] | undefined;
  const override = env[AGENT_LOGIN_COMMAND_ENV];
  if (override !== undefined && override !== '') {
    const parsed: unknown = JSON.parse(override);
    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      !parsed.every((part) => typeof part === 'string')
    ) {
      throw new Error(`${AGENT_LOGIN_COMMAND_ENV} must be a JSON array of strings`);
    }
    command = parsed;
  }
  return {
    ...(probe === undefined ? {} : { probe }),
    serverUrl: url.origin + url.pathname.replace(/\/+$/, ''),
    ...(caCertificate === undefined ? {} : { caCertificate }),
    loginId: loginId.data,
    runnerToken,
    agent: agent.data,
    agentHome,
    ...(command === undefined ? {} : { command }),
  };
}

/** Escape sequences of a terminal: CSI, OSC (hyperlinks included) and single-character ones. */
const ESCAPES =
  // eslint-disable-next-line no-control-regex
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

/** The target of a terminal hyperlink (OSC 8). */
// eslint-disable-next-line no-control-regex
const HYPERLINK = /\u001b\]8;[^;\u0007\u001b]*;([^\u0007\u001b]*)(?:\u0007|\u001b\\)/g;

/** An address in printed text. */
// eslint-disable-next-line no-control-regex
const URL_IN_TEXT = /https:\/\/[^\s"'<>`\u0000-\u001f\u007f]+/g;

/** Codex's one-time code in printed text. */
const USER_CODE_IN_TEXT = /\b[A-Z0-9]{4,10}(?:-[A-Z0-9]{4,10}){1,2}\b/g;

/** Most text kept from the CLI's output to look for the address, in characters. */
const MAX_SCANNED_CHARS = 256 * 1024;

/**
 * Finds the sign-in address (and Codex's one-time code) in what a CLI
 * printed so far.
 *
 * @remarks
 * Only complete lines are read, so an address cut between two chunks is
 * never taken half. Terminal escapes are removed; an address carried by a
 * terminal hyperlink is found too. Only an address on the agent vendor's
 * own site counts ({@link isAgentLoginUrl}); for Codex, the first one-time
 * code printed after it.
 *
 * @param agent - The agent signing in.
 * @param printed - Everything the CLI printed so far, stdout and stderr.
 * @returns The prompt to report, or null when it is not complete yet.
 */
export function findLoginPrompt(
  agent: AgentLoginAgent,
  printed: string,
): RunnerAgentLoginPrompt | null {
  const end = Math.max(printed.lastIndexOf('\n'), printed.lastIndexOf('\r'));
  if (end === -1) return null;
  const complete = printed.slice(0, end + 1);
  const hyperlinks = [...complete.matchAll(HYPERLINK)]
    .map((match) => match[1] ?? '')
    .filter((url) => isAgentLoginUrl(agent, url));
  const text = complete.replace(ESCAPES, '');
  let url: string | null = null;
  let after = 0;
  for (const match of text.matchAll(URL_IN_TEXT)) {
    const candidate = match[0].replace(/[).,;:]+$/, '');
    if (isAgentLoginUrl(agent, candidate)) {
      url = candidate;
      after = match.index + match[0].length;
      break;
    }
  }
  url ??= hyperlinks[0] ?? null;
  if (url === null) return null;
  if (agent === 'claude-code') return { url, userCode: null };
  for (const match of text.slice(after).matchAll(USER_CODE_IN_TEXT)) {
    if (AGENT_LOGIN_USER_CODE_PATTERN.test(match[0])) return { url, userCode: match[0] };
  }
  return null;
}

/** Why the sign-in stopped without a result to report: the server closed it. */
class LoginClosed extends Error {
  constructor() {
    super('The sign-in ended on the server');
    this.name = 'LoginClosed';
  }
}

/** A started CLI: its output so far and how it ended. */
interface RunningCli {
  readonly child: ChildProcessWithoutNullStreams;
  /** Text printed so far (bounded). */
  printed(): string;
  /** Resolves with the exit code (null after a signal), or `spawn_failed`. */
  readonly ended: Promise<number | null | 'spawn_failed'>;
  /** Called on each output chunk. */
  onOutput: (() => void) | null;
}

/**
 * Starts the CLI in its own process group, with the account's volume as its
 * home and nothing secret in its environment.
 *
 * @param config - The sign-in's configuration.
 * @param recipe - How to start the CLI.
 * @param env - The runner's environment.
 * @returns The running CLI.
 */
function startCli(
  config: AgentLoginConfig,
  recipe: LoginRecipe,
  env: NodeJS.ProcessEnv,
): RunningCli {
  const [command, ...args] = config.command ?? recipe.command;
  const child = spawn(command ?? '', args, {
    cwd: config.agentHome,
    env: agentEnvironment(env, { [recipe.homeVariable]: config.agentHome }),
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let printed = '';
  const cli: RunningCli = {
    child,
    printed: () => printed,
    ended: new Promise((resolve) => {
      child.once('error', () => {
        resolve('spawn_failed');
      });
      child.once('exit', (code) => {
        resolve(code);
      });
    }),
    onOutput: null,
  };
  const receive = (chunk: Buffer): void => {
    printed = (printed + chunk.toString('utf8')).slice(-MAX_SCANNED_CHARS);
    cli.onOutput?.();
  };
  child.stdout.on('data', receive);
  child.stderr.on('data', receive);
  child.stdin.on('error', () => undefined);
  return cli;
}

/**
 * Stops the CLI's process group: SIGTERM, then SIGKILL after a grace period.
 *
 * @param cli - The CLI.
 */
async function stopCli(cli: RunningCli): Promise<void> {
  const pid = cli.child.pid;
  if (pid === undefined || cli.child.exitCode !== null || cli.child.signalCode !== null) return;
  const send = (signal: NodeJS.Signals): void => {
    try {
      if (process.platform === 'win32') cli.child.kill(signal);
      else process.kill(-pid, signal);
    } catch {
      // Already gone.
    }
  };
  send('SIGTERM');
  const ended = await Promise.race([cli.ended.then(() => true), delay(2000, false)]);
  if (!ended) send('SIGKILL');
}

/**
 * Talks to the sign-in routes of the server.
 */
class LoginServer {
  constructor(private readonly config: AgentLoginConfig) {}

  /**
   * Reports the address (and Codex's code).
   *
   * @param prompt - What the CLI printed.
   */
  async prompt(prompt: RunnerAgentLoginPrompt): Promise<void> {
    await this.post(runnerAgentLoginPromptPath(this.config.loginId), prompt);
  }

  /**
   * Asks for the user's code.
   *
   * @returns The code, none yet, or `closed`.
   * @throws Error when the answer is not one.
   */
  async code(): Promise<RunnerAgentLoginCodeResponse> {
    const response = await this.post(runnerAgentLoginCodePath(this.config.loginId), {});
    const body: unknown = await response.json();
    const parsed = RunnerAgentLoginCodeResponseSchema.safeParse(body);
    if (!parsed.success) throw new Error('Invalid answer to the code request');
    if (parsed.data.state === 'code') secrets.add(parsed.data.code);
    if (parsed.data.state === 'probe' && parsed.data.token !== null) secrets.add(parsed.data.token);
    return parsed.data;
  }

  /**
   * Reports how the CLI ended.
   *
   * @param result - The outcome.
   */
  async result(result: RunnerAgentLoginResult): Promise<void> {
    await this.post(runnerAgentLoginResultPath(this.config.loginId), result);
  }

  /**
   * Posts JSON with the sign-in token, trying again a few times on a
   * transport error or a 5xx.
   *
   * @param path - Route path.
   * @param body - JSON body.
   * @returns The successful response.
   * @throws LoginClosed when the server says the sign-in ended (410).
   * @throws Error when the server refuses otherwise or cannot be reached.
   */
  private async post(path: string, body: unknown): Promise<Response> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) await delay(500 * 2 ** (attempt - 1));
      try {
        const response = await fetch(`${this.config.serverUrl}${path}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.config.runnerToken}`,
            'content-type': 'application/json',
            accept: 'application/json',
            [SANDBOX_RUNNER_EPOCH_HEADER]: SANDBOX_RUNNER_EPOCH,
          },
          body: JSON.stringify(body),
          cache: 'no-store',
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        });
        if (response.status === 410) throw new LoginClosed();
        if (response.ok) return response;
        lastError = new Error(`The server answered ${response.status.toString()}`);
        if (response.status < 500) break;
      } catch (error) {
        if (error instanceof LoginClosed) throw error;
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('The server cannot be reached');
  }
}

/**
 * Writes the files a CLI needs to run unattended in its home, when absent:
 * Codex keeps its credentials in a file (no keyring in a container). Never
 * reads or changes anything already there.
 *
 * @param config - The sign-in's configuration.
 */
async function prepareHome(config: AgentLoginConfig): Promise<void> {
  await mkdir(config.agentHome, { recursive: true, mode: 0o700 });
  if (config.agent !== 'codex') return;
  await writeFile(join(config.agentHome, 'config.toml'), 'cli_auth_credentials_store = "file"\n', {
    flag: 'wx',
  }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  });
}

async function runProbe(
  config: AgentLoginConfig,
  server: LoginServer,
  recipe: LoginRecipe,
  env: NodeJS.ProcessEnv,
  log: Logger,
  signal?: AbortSignal,
): Promise<RunnerAgentLoginResult | 'closed'> {
  let temporaryHome: string | undefined;
  let result: RunnerAgentLoginResult;
  try {
    signal?.throwIfAborted();
    const admission = await server.code();
    if (admission.state === 'closed') return 'closed';
    if (admission.state !== 'probe') throw new Error('Invalid model probe admission');
    if ((admission.token === null) !== (config.probe === 'cli_login'))
      throw new Error('Invalid model probe credential');
    if (admission.token !== null)
      temporaryHome = await mkdtemp(join(tmpdir(), 'agent-model-probe-'));
    const runtime = { ...config, agentHome: temporaryHome ?? config.agentHome };
    await prepareHome(runtime);
    const deadline = AbortSignal.any([
      AbortSignal.timeout(25_000 + CLAUDE_MORE_MODELS_TIMEOUT_MS),
      ...(signal === undefined ? [] : [signal]),
    ]);
    const models = await readProbeModels(
      runtime,
      recipe.homeVariable,
      env,
      deadline,
      admission.token,
      (message) => {
        log.warn(message, { loginId: config.loginId });
      },
    );
    result = { outcome: 'succeeded', models };
  } catch (error) {
    if (error instanceof LoginClosed || signal?.aborted === true) return 'closed';
    const signedOut =
      error instanceof ProbeSignedOut || (error as NodeJS.ErrnoException).code === 'ENOENT';
    result = { outcome: 'failed', failure: signedOut ? 'probe_signed_out' : 'cli_failed' };
  } finally {
    if (temporaryHome !== undefined) await rm(temporaryHome, { recursive: true, force: true });
  }
  try {
    await server.result(result);
    return result;
  } catch (error) {
    if (error instanceof LoginClosed) return 'closed';
    throw error;
  }
}

/**
 * Runs one sign-in to its end.
 *
 * @param config - The sign-in's configuration.
 * @param log - Logger; never receives the CLI's output, the address or a code.
 * @param timings - Deadlines (tests shorten them).
 * @param env - The runner's environment, without its secrets.
 * @param signal - Aborted when the runner stops.
 * @returns The result reported, or `closed` when the server ended the sign-in first.
 */
export async function runAgentLogin(
  config: AgentLoginConfig,
  log: Logger,
  timings: AgentLoginTimings = DEFAULT_AGENT_LOGIN_TIMINGS,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<RunnerAgentLoginResult | 'closed'> {
  secrets.add(config.runnerToken);
  const server = new LoginServer(config);
  const recipe = RECIPES[config.agent];
  if (config.probe !== undefined) return runProbe(config, server, recipe, env, log, signal);
  await prepareHome(config);
  const cli = startCli(config, recipe, env);
  const deadline = AbortSignal.any([
    AbortSignal.timeout(timings.deadlineMs),
    ...(signal === undefined ? [] : [signal]),
  ]);
  log.info('Sign-in started', { loginId: config.loginId, agent: config.agent });

  const fail = async (failure: AgentLoginFailureCode): Promise<RunnerAgentLoginResult> => {
    await stopCli(cli);
    const result: RunnerAgentLoginResult = { outcome: 'failed', failure };
    await server.result(result);
    return result;
  };

  try {
    // 1. The address (and Codex's code), within its deadline.
    const prompt = await new Promise<
      RunnerAgentLoginPrompt | number | null | 'spawn_failed' | 'timeout'
    >((resolve) => {
      const timer = setTimeout(() => {
        resolve('timeout');
      }, timings.urlMs);
      const check = (): void => {
        const found = findLoginPrompt(config.agent, cli.printed());
        if (found !== null) {
          clearTimeout(timer);
          cli.onOutput = null;
          resolve(found);
        }
      };
      cli.onOutput = check;
      void cli.ended.then((ended) => {
        clearTimeout(timer);
        // Output can still be buffered: read it once more.
        const found = findLoginPrompt(config.agent, `${cli.printed()}\n`);
        resolve(found ?? ended);
      });
      deadline.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve('timeout');
      });
      check();
    });
    if (prompt === 'spawn_failed') return await fail('cli_unavailable');
    if (prompt === 'timeout') return await fail('no_login_url');
    if (typeof prompt === 'number' || prompt === null) {
      return await fail(prompt === 127 ? 'cli_unavailable' : 'cli_failed');
    }
    await server.prompt(prompt);
    log.info('Sign-in address shown', { loginId: config.loginId });

    const succeed = async (): Promise<RunnerAgentLoginResult> => {
      const metadata = await readLoginMetadata(
        config,
        recipe.homeVariable,
        env,
        deadline,
        (message) => {
          log.warn(message, { loginId: config.loginId });
        },
      );
      const result: RunnerAgentLoginResult = { outcome: 'succeeded', ...metadata };
      await server.result(result);
      log.info('Sign-in succeeded', { loginId: config.loginId });
      return result;
    };

    // 2. Claude: the user's code, written to the CLI once. Codex: the
    // approval on the vendor's page. Both: the server may close it meanwhile.
    for (;;) {
      const ended = await Promise.race([
        cli.ended,
        delay(timings.pollMs, 'poll' as const, { signal: deadline }).catch(
          () => 'deadline' as const,
        ),
      ]);
      if (ended === 'deadline') return await fail('cli_failed');
      if (ended === 0) return await succeed();
      if (ended !== 'poll') return await fail('cli_failed');
      const answer = await server.code();
      if (answer.state === 'closed') throw new LoginClosed();
      if (answer.state === 'code' && config.agent === 'claude-code') {
        const newline = config.command === undefined ? recipe.newline : '\n';
        cli.child.stdin.write(`${answer.code}${newline}`);
        log.info('Sign-in code sent to the CLI', { loginId: config.loginId });
        const verdict = await Promise.race([
          cli.ended,
          delay(timings.verifyMs, 'timeout' as const),
        ]);
        return verdict === 0 ? await succeed() : await fail('code_rejected');
      }
    }
  } catch (error) {
    await stopCli(cli);
    if (error instanceof LoginClosed) {
      log.info('Sign-in ended on the server', { loginId: config.loginId });
      return 'closed';
    }
    throw error;
  }
}
