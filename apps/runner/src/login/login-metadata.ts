import { execFile } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as acp from '@agentclientprotocol/sdk/unstable';
import {
  AGENT_EFFORTS,
  AgentAccountEmailSchema,
  AgentModelSchema,
  MAX_AGENT_MODELS,
  type AgentModel,
  type RunnerAgentLoginResult,
} from '@app/protocol';
import { z } from 'zod';
import { agentEnvironment, AgentProcess } from '../drivers/agent-process.js';
import {
  CLAUDE_ACP_COMMAND,
  CLAUDE_CONTAINER_ENV,
  initialClaudeModels,
} from '../drivers/claude-code-driver.js';
import { CODEX_COMMAND, listCodexModels } from '../drivers/codex-driver.js';
import { JsonLineRpc } from '../drivers/json-line-rpc.js';
import { RUNNER_VERSION } from '../version.js';
import type { AgentLoginConfig } from './agent-login.js';

const execFileAsync = promisify(execFile);
const REQUEST_TIMEOUT_MS = 5_000;
const MODEL_LOOKUP_TIMEOUT_MS = 10_000;
const CLIENT_INFO = { name: 'agent-login', version: RUNNER_VERSION };

/** Optional account identity and model catalog reported after a successful CLI sign-in. */
export type LoginMetadata = Omit<
  Extract<RunnerAgentLoginResult, { outcome: 'succeeded' }>,
  'outcome'
>;

const ClaudeStatusSchema = z.object({
  loggedIn: z.literal(true),
  authMethod: z.enum(['claude.ai', 'oauth_token']),
  email: AgentAccountEmailSchema,
});

/** The CLI explicitly reported that the account is signed out. */
export class ProbeSignedOut extends Error {}

const CodexAccountSchema = z.object({
  account: z.object({ type: z.string(), email: AgentAccountEmailSchema.nullish() }).nullish(),
});

async function codexMetadata(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  requireAccount = false,
): Promise<LoginMetadata> {
  const process = new AgentProcess(command, args, cwd, env, 100);
  const { input, output } = process.nodeStreams();
  const rpc = new JsonLineRpc(input, output, {
    onRequest: () => Promise.reject(new Error('Unexpected login metadata request')),
    onNotification: () => undefined,
  });
  try {
    signal.throwIfAborted();
    using _abort = addAbortListener(signal, () => {
      rpc.close();
    });
    await rpc.request('initialize', { clientInfo: CLIENT_INFO }, undefined, REQUEST_TIMEOUT_MS);
    rpc.notify('initialized', {});
    const accountResult = await rpc
      .request('account/read', { refreshToken: false }, CodexAccountSchema, REQUEST_TIMEOUT_MS)
      .catch((error: unknown) => {
        if (requireAccount) throw error;
        return undefined;
      });
    const account = accountResult?.account;
    if (requireAccount && account?.type !== 'chatgpt') throw new ProbeSignedOut();
    const email = account?.type === 'chatgpt' ? account.email : undefined;
    const catalog = await listCodexModels(rpc, null, MODEL_LOOKUP_TIMEOUT_MS).catch(
      (error: unknown) => {
        if (requireAccount) throw error;
        return undefined;
      },
    );
    const models = Array.from(catalog?.values() ?? [], ({ model }) => model);
    return {
      ...(email == null ? {} : { email }),
      ...(models.length === 0 ? {} : { models }),
    };
  } finally {
    rpc.close();
    await process.stop();
  }
}

async function claudeEmail(
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<string | undefined> {
  const [command, ...args] = argv;
  if (command === undefined || signal.aborted) return undefined;
  const { stdout } = await execFileAsync(command, args, {
    cwd,
    env,
    timeout: REQUEST_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
    killSignal: 'SIGKILL',
    signal,
  });
  const status = ClaudeStatusSchema.safeParse(JSON.parse(stdout));
  return status.success ? status.data.email : undefined;
}

async function claudeModels(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<AgentModel[]> {
  const [command, ...args] = argv;
  if (command === undefined || signal.aborted) return [];
  const cwd = await mkdtemp(join(tmpdir(), 'agent-login-models-'));
  try {
    const process = new AgentProcess(command, args, cwd, { ...env, ...CLAUDE_CONTAINER_ENV }, 100);
    const { input, output } = process.streams();
    const peer = acp.client({ name: CLIENT_INFO.name }).connect(acp.ndJsonStream(input, output));
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(MODEL_LOOKUP_TIMEOUT_MS)]);
      deadline.throwIfAborted();
      using _abort = addAbortListener(deadline, () => {
        peer.close();
      });
      await peer.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: CLIENT_INFO,
      });
      // Open an empty ACP session to read its options. No prompt or project is attached.
      const session = await peer.agent.request<acp.NewSessionResponse>(
        acp.methods.agent.session.new,
        { cwd, mcpServers: [] },
      );
      return initialClaudeModels(session.configOptions ?? []);
    } finally {
      peer.close();
      await process.stop();
    }
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}

const CliOutputOnError = z.object({ stdout: z.string().min(1) });
const CLAUDE_LIST_REQUEST_ID = 'catalog-models';
const CLAUDE_LIST_COMMAND = [
  'claude',
  '--print',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--strict-mcp-config',
  '--setting-sources',
  '',
  '--no-session-persistence',
  '--settings',
  '{"disableAllHooks":true}',
];
const ClaudeModelList = z.object({
  type: z.literal('control_response'),
  response: z.object({
    subtype: z.literal('success'),
    request_id: z.literal(CLAUDE_LIST_REQUEST_ID),
    response: z.object({
      models: z.array(
        z.object({
          value: z.string(),
          displayName: z.string(),
          supportedEffortLevels: z.array(z.string()).optional(),
        }),
      ),
    }),
  }),
});

async function listNativeClaudeModels(
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  primary: readonly AgentModel[],
): Promise<AgentModel[]> {
  const [command, ...args] = argv;
  if (command === undefined) throw new Error('Missing Claude model listing command');
  const request = execFileAsync(command, args, {
    cwd,
    env: { ...env, ...CLAUDE_CONTAINER_ENV },
    signal,
    timeout: MODEL_LOOKUP_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: 512 * 1024,
  });
  const input = request.child.stdin;
  input?.on('error', () => undefined);
  input?.end(
    JSON.stringify({
      type: 'control_request',
      request_id: CLAUDE_LIST_REQUEST_ID,
      request: { subtype: 'list_models' },
    }) + '\n',
  );
  const { stdout } = await request.catch((error: unknown) => {
    const output = CliOutputOnError.safeParse(error);
    if (!output.success) throw error;
    return output.data;
  });
  const primaryIds = new Set(primary.map(({ id }) => id));
  const models = new Map<string, AgentModel>(
    primary.map((model) => [model.id, { ...model, featured: true }]),
  );
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    const parsed = ClaudeModelList.safeParse(JSON.parse(line));
    if (!parsed.success) continue;
    for (const [index, raw] of parsed.data.response.response.models.entries()) {
      const row = AgentModelSchema.safeParse({
        id: raw.value,
        label: raw.displayName,
        isDefault: raw.value === 'default',
        featured: primaryIds.size === 0 ? index < 4 : primaryIds.has(raw.value),
        supportedEfforts: AGENT_EFFORTS.filter((effort) =>
          raw.supportedEffortLevels?.includes(effort),
        ),
      });
      if (row.success)
        models.set(row.data.id, {
          ...row.data,
          isDefault: models.get(row.data.id)?.isDefault ?? row.data.isDefault,
        });
    }
    return [...models.values()].slice(0, MAX_AGENT_MODELS);
  }
  throw new Error('Claude Code did not report its full model list');
}

/**
 * Asks the signed-in CLI for its display identity and models on the same account volume.
 * Optional lookups are bounded. Output and errors can contain private values and stay local.
 * @param config - The sign-in and its account home.
 * @param homeVariable - The vendor's configuration directory variable.
 * @param env - Runner environment, filtered for the CLI.
 * @param signal - The sign-in deadline or shutdown signal.
 * @returns Only validated email and model metadata, when available.
 */
export async function readLoginMetadata(
  config: AgentLoginConfig,
  homeVariable: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME',
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<LoginMetadata> {
  if (signal.aborted) return {};
  const cliEnv = agentEnvironment(env, { [homeVariable]: config.agentHome });
  const useRealCli = config.command === undefined;
  if (config.agent === 'codex') {
    const [command, ...args] =
      config.identityCommand ?? (useRealCli ? [CODEX_COMMAND, 'app-server'] : []);
    return command === undefined
      ? {}
      : await codexMetadata(command, args, config.agentHome, cliEnv, signal).catch(() => ({}));
  }
  const [email, primary] = await Promise.all([
    claudeEmail(
      config.identityCommand ?? (useRealCli ? ['claude', 'auth', 'status'] : []),
      config.agentHome,
      cliEnv,
      signal,
    ).catch(() => undefined),
    claudeModels(
      config.modelCommand ?? (useRealCli ? [CLAUDE_ACP_COMMAND] : []),
      cliEnv,
      signal,
    ).catch(() => []),
  ]);
  const nativeCommand = config.fullModelCommand ?? (useRealCli ? CLAUDE_LIST_COMMAND : undefined);
  const models =
    nativeCommand === undefined
      ? primary
      : await listNativeClaudeModels(
          nativeCommand,
          config.agentHome,
          cliEnv,
          signal,
          primary,
        ).catch(() => primary);
  return {
    ...(email === undefined ? {} : { email }),
    ...(models.length === 0 ? {} : { models }),
  };
}

/**
 * Reads models from an already authenticated agent without submitting a prompt.
 * @param config - Probe mode and disposable account home.
 * @param homeVariable - Vendor's CLI configuration-directory variable.
 * @param env - Runner environment, filtered for the CLI.
 * @param signal - Probe deadline or shutdown signal.
 * @param token - Optional pasted Claude OAuth token, delivered to the CLI only.
 * @returns Non-empty CLI model list.
 * @throws ProbeSignedOut when the CLI reports a signed-out account.
 */
export async function readProbeModels(
  config: AgentLoginConfig,
  homeVariable: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME',
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  token: string | null,
): Promise<AgentModel[]> {
  const cliEnv = agentEnvironment(env, {
    [homeVariable]: config.agentHome,
    ...(token === null ? {} : { CLAUDE_CODE_OAUTH_TOKEN: token }),
  });
  let models: AgentModel[] | undefined;
  if (config.agent === 'codex') {
    const [command, ...args] = config.identityCommand ?? [CODEX_COMMAND, 'app-server'];
    if (command === undefined) throw new Error('Missing model probe command');
    models = (await codexMetadata(command, args, config.agentHome, cliEnv, signal, true)).models;
  } else {
    const [command, ...args] = config.identityCommand ?? ['claude', 'auth', 'status'];
    if (command === undefined) throw new Error('Missing model probe command');
    const status = await execFileAsync(command, args, {
      cwd: config.agentHome,
      env: cliEnv,
      timeout: REQUEST_TIMEOUT_MS,
      signal,
      maxBuffer: 64 * 1024,
    }).catch((error: unknown) => {
      const output = CliOutputOnError.safeParse(error);
      if (!output.success) throw error;
      return output.data;
    });
    const signedIn = z.object({ loggedIn: z.boolean() }).parse(JSON.parse(status.stdout));
    if (!signedIn.loggedIn) throw new ProbeSignedOut();
    const primary = await claudeModels(
      config.modelCommand ?? [CLAUDE_ACP_COMMAND],
      cliEnv,
      signal,
    ).catch(() => []);
    models = await listNativeClaudeModels(
      config.fullModelCommand ?? CLAUDE_LIST_COMMAND,
      config.agentHome,
      cliEnv,
      signal,
      primary,
    );
  }
  if (models === undefined || models.length === 0) throw new Error('Empty model probe response');
  return models;
}
