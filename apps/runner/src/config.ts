import { SANDBOX_WAKE_ATTEMPT_ENV, SANDBOX_WAKE_SESSION_ENV } from '@app/protocol';
import { AGENT_CREDENTIAL_KEY_ENV, AGENT_HOME_ENV, IdSchema } from '@app/protocol';
import { loadBrowserConfig, type BrowserConfig } from './browser/config.js';
import { readRunnerCa } from './connection/runner-tls.js';
import { parseAgentCredentialKey } from './environment/agent-credential.js';
import { LOG_LEVELS, type LogLevel } from './log.js';
import { DEFAULT_EVENT_LOG_MAX_BYTES } from './store/session-store.js';

/** Deadlines for starting an agent and shutting it down, in milliseconds. */
export interface AgentDeadlines {
  /** Total time for the driver to start and open its session. */
  agentStartupTimeoutMs: number;
  /** How long a cancelled turn can finish while the session stays attached. */
  agentCancelGraceMs: number;
  /** How long a cancelled turn can finish during detach or halt. */
  agentDetachGraceMs: number;
  /** How long the agent process group can exit after SIGTERM before SIGKILL. */
  agentStopGraceMs: number;
}

/**
 * The agent deadlines, for production and direct runtime callers.
 *
 * @remarks
 * Constants: no operator setting changes them. The server hands a runner
 * another value only while an installation still sets a deprecated
 * `ORCH_AGENT_*_MS` variable, and keeps a copy of these values to tell
 * (`apps/server/src/config/legacy-environment.ts`, compared by a test).
 */
export const DEFAULT_AGENT_DEADLINES: Readonly<AgentDeadlines> = {
  agentStartupTimeoutMs: 30_000,
  agentCancelGraceMs: 15_000,
  agentDetachGraceMs: 2000,
  agentStopGraceMs: 3000,
};

/**
 * Runner configuration, read from the environment by {@link loadConfigFromEnv}
 * or built directly by tests.
 */
export interface RunnerConfig extends AgentDeadlines {
  /** Base WebSocket URL of the server; the runner path is appended. */
  serverUrl: string;
  /** Installation CA certificate installed at process startup. */
  caCertificate?: string;
  /** Id of the sandbox this runner serves (UUID), sent in `hello`. */
  sandboxId: string;
  /** Bearer token of the sandbox. Secret: never logged. */
  runnerToken: string;
  /** Id of the current wake attempt, set on a replacement runner. */
  wakeAttemptId?: string;
  /** Session addressed by a shared wake. */
  wakeSessionId?: string;
  /**
   * The sandbox's agent credential key (`ORCH_AGENT_CREDENTIAL_KEY`): an
   * X25519 private key, PKCS#8 DER in base64, that opens the agent
   * credential the server seals to the sandbox. Secret: never logged.
   * Absent in a container created by an older server.
   */
  agentCredentialKey?: string;
  /** Root of the persistent volume (`/data` in a sandbox). */
  dataDir: string;
  /**
   * Mount point of the session owner's agent account credential volume
   * (`ORCH_AGENT_HOME`), when the server mounted one: the agent CLI's home
   * (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`), where the CLI's own sign-in keeps
   * its credentials (docs/protocol.md, "Agent accounts").
   */
  agentHome?: string;
  /** Multiplier applied to every delay of the fake driver (1 = about 15 s per turn). */
  fakeSpeed: number;
  /** Minimum log level. */
  logLevel: LogLevel;
  /** Max bytes of one session's event buffer; defaults to 256 MiB. */
  eventLogMaxBytes?: number;
  /** Max UTF-8 bytes of a reassembled event; defaults to 32 MiB. */
  chunkMaxBytes?: number;
  /** Settings of the sandbox's browser; `DEFAULT_BROWSER_CONFIG` when absent. */
  browser?: BrowserConfig;
}

/** Default root of the persistent volume inside a sandbox. */
export const DEFAULT_DATA_DIR = '/data';

/** Default byte budget for an event assembled from chunks. */
export const DEFAULT_CHUNK_MAX_BYTES = 32 * 1024 ** 2;

/**
 * Thrown when the environment does not hold a usable configuration.
 *
 * @remarks
 * The message lists every problem at once and names the variables, never
 * their values (the token is one of them).
 */
export class ConfigError extends Error {
  /**
   * Creates the error.
   *
   * @param problems - One human-readable line per invalid or missing variable.
   */
  constructor(readonly problems: string[]) {
    super(`Invalid runner configuration: ${problems.join('; ')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Reads and validates the runner configuration from environment variables.
 *
 * @remarks
 * The server writes this environment when it creates the sandbox; an
 * operator does not. The byte limits (`ORCH_RUNNER_CHUNK_MAX_BYTES`,
 * `ORCH_RUNNER_EVENT_LOG_MAX_BYTES`) are the server's own, sent with every
 * sandbox, so both sides agree whatever version the image's runner is; the
 * defaults here are the same values, for a runner started by hand.
 *
 * `http(s)://` server URLs are accepted and mapped to `ws(s)://`, because the
 * value is easy to copy from a browser address bar.
 *
 * @param env - Environment, `process.env` in production.
 * @returns The validated configuration.
 * @throws {@link ConfigError} when a required variable is missing or a value is invalid.
 */
export function loadConfigFromEnv(env: NodeJS.ProcessEnv): RunnerConfig {
  const problems: string[] = [];

  const serverUrl = parseServerUrl(env.ORCH_SERVER_URL, problems);
  let caCertificate: string | undefined;
  if (serverUrl !== '') {
    try {
      caCertificate = readRunnerCa(env, serverUrl);
    } catch (error) {
      problems.push((error as Error).message);
    }
  }

  const sandboxId = env.ORCH_SANDBOX_ID ?? '';
  if (sandboxId === '') problems.push('ORCH_SANDBOX_ID is required');
  else if (!IdSchema.safeParse(sandboxId).success) problems.push('ORCH_SANDBOX_ID must be a UUID');

  const runnerToken = env.ORCH_RUNNER_TOKEN ?? '';
  if (runnerToken === '') problems.push('ORCH_RUNNER_TOKEN is required');

  const wakeSessionId = env[SANDBOX_WAKE_SESSION_ENV];
  if (wakeSessionId !== undefined && !IdSchema.safeParse(wakeSessionId).success) {
    problems.push(`${SANDBOX_WAKE_SESSION_ENV} must be a UUID`);
  }
  const wakeAttemptId = env[SANDBOX_WAKE_ATTEMPT_ENV];
  if (wakeAttemptId !== undefined && !IdSchema.safeParse(wakeAttemptId).success) {
    problems.push(`${SANDBOX_WAKE_ATTEMPT_ENV} must be a UUID`);
  }

  const agentCredentialKey = env[AGENT_CREDENTIAL_KEY_ENV] ?? '';
  if (agentCredentialKey !== '') {
    try {
      parseAgentCredentialKey(agentCredentialKey);
    } catch {
      problems.push(`${AGENT_CREDENTIAL_KEY_ENV} must be an X25519 private key (PKCS#8, base64)`);
    }
  }

  const dataDir =
    env.ORCH_DATA_DIR === undefined || env.ORCH_DATA_DIR === ''
      ? DEFAULT_DATA_DIR
      : env.ORCH_DATA_DIR;
  if (!dataDir.startsWith('/')) problems.push('ORCH_DATA_DIR must be an absolute path');

  const agentHome = env[AGENT_HOME_ENV] ?? '';
  if (agentHome !== '' && !agentHome.startsWith('/')) {
    problems.push(`${AGENT_HOME_ENV} must be an absolute path`);
  }

  let fakeSpeed = 1;
  if (env.ORCH_FAKE_SPEED !== undefined && env.ORCH_FAKE_SPEED !== '') {
    fakeSpeed = Number(env.ORCH_FAKE_SPEED);
    if (!Number.isFinite(fakeSpeed) || fakeSpeed <= 0) {
      problems.push('ORCH_FAKE_SPEED must be a positive number');
    }
  }

  let logLevel: LogLevel = 'info';
  if (env.ORCH_LOG_LEVEL !== undefined && env.ORCH_LOG_LEVEL !== '') {
    const level = LOG_LEVELS.find((candidate) => candidate === env.ORCH_LOG_LEVEL);
    if (level === undefined)
      problems.push(`ORCH_LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`);
    else logLevel = level;
  }

  const agentStartupTimeoutMs = parseDeadline(
    env,
    'ORCH_AGENT_STARTUP_TIMEOUT_MS',
    DEFAULT_AGENT_DEADLINES.agentStartupTimeoutMs,
    problems,
  );
  const agentCancelGraceMs = parseDeadline(
    env,
    'ORCH_AGENT_CANCEL_GRACE_MS',
    DEFAULT_AGENT_DEADLINES.agentCancelGraceMs,
    problems,
  );
  const agentDetachGraceMs = parseDeadline(
    env,
    'ORCH_AGENT_DETACH_GRACE_MS',
    DEFAULT_AGENT_DEADLINES.agentDetachGraceMs,
    problems,
  );
  const agentStopGraceMs = parseDeadline(
    env,
    'ORCH_AGENT_STOP_GRACE_MS',
    DEFAULT_AGENT_DEADLINES.agentStopGraceMs,
    problems,
  );

  const eventLogMaxBytes = byteLimit(
    env,
    'ORCH_RUNNER_EVENT_LOG_MAX_BYTES',
    DEFAULT_EVENT_LOG_MAX_BYTES,
    problems,
  );
  const chunkMaxBytes = byteLimit(
    env,
    'ORCH_RUNNER_CHUNK_MAX_BYTES',
    DEFAULT_CHUNK_MAX_BYTES,
    problems,
  );
  const browser = loadBrowserConfig(env, problems);

  if (problems.length > 0) throw new ConfigError(problems);
  return {
    serverUrl,
    ...(caCertificate === undefined ? {} : { caCertificate }),
    sandboxId,
    runnerToken,
    ...(wakeAttemptId === undefined ? {} : { wakeAttemptId }),
    ...(wakeSessionId === undefined ? {} : { wakeSessionId }),
    ...(agentCredentialKey === '' ? {} : { agentCredentialKey }),
    dataDir,
    ...(agentHome === '' ? {} : { agentHome }),
    fakeSpeed,
    logLevel,
    browser,
    agentStartupTimeoutMs,
    agentCancelGraceMs,
    agentDetachGraceMs,
    agentStopGraceMs,
    eventLogMaxBytes,
    chunkMaxBytes,
  };
}

/**
 * Parses a duration within the range supported by Node timers.
 *
 * @param env - Runner environment.
 * @param key - Variable to read.
 * @param fallback - Default when the variable is missing or empty.
 * @param problems - Problem list to append to.
 * @returns The duration in milliseconds.
 */
function parseDeadline(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  problems: string[],
): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    problems.push(`${key} must be an integer from 1 to 2147483647 milliseconds`);
  }
  return value;
}

/**
 * Reads a configured byte limit with room for an event envelope.
 * @param env - Runner environment.
 * @param key - Variable name.
 * @param fallback - Default size in bytes.
 * @param problems - Configuration errors to report together.
 * @returns The parsed limit.
 */
function byteLimit(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  problems: string[],
): number {
  const value = Number(env[key] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1024)
    problems.push(`${key} must be an integer of at least 1024`);
  return value;
}

/**
 * Validates `ORCH_SERVER_URL` and normalizes it to a `ws(s)://` origin plus
 * optional path prefix, without a trailing slash.
 *
 * @param value - Raw variable value.
 * @param problems - Problem list to append to.
 * @returns The normalized URL, or an empty string when invalid.
 */
function parseServerUrl(value: string | undefined, problems: string[]): string {
  if (value === undefined || value === '') {
    problems.push('ORCH_SERVER_URL is required (for example wss://server:3443)');
    return '';
  }
  const url = URL.parse(value);
  const schemes: Record<string, string> = {
    'ws:': 'ws:',
    'wss:': 'wss:',
    'http:': 'ws:',
    'https:': 'wss:',
  };
  const scheme = url === null ? undefined : schemes[url.protocol];
  if (url === null || scheme === undefined) {
    problems.push('ORCH_SERVER_URL must be a ws://, wss://, http:// or https:// URL');
    return '';
  }
  url.protocol = scheme;
  return url.toString().replace(/\/+$/, '');
}
