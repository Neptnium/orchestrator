import { IdSchema } from '@app/protocol';
import { LOG_LEVELS, type LogLevel } from './log.js';

/**
 * Runner configuration, read from the environment by {@link loadConfigFromEnv}
 * or built directly by tests.
 */
export interface RunnerConfig {
  /** Base WebSocket URL of the server (`ws://server:3000`); the runner path is appended. */
  serverUrl: string;
  /** Id of the sandbox this runner serves (UUID), sent in `hello`. */
  sandboxId: string;
  /** Bearer token of the sandbox. Secret: never logged. */
  runnerToken: string;
  /** Root of the persistent volume (`/data` in a sandbox). */
  dataDir: string;
  /** Multiplier applied to every delay of the fake driver (1 = about 15 s per turn). */
  fakeSpeed: number;
  /** Minimum log level. */
  logLevel: LogLevel;
}

/** Default root of the persistent volume inside a sandbox. */
export const DEFAULT_DATA_DIR = '/data';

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

  const sandboxId = env.ORCH_SANDBOX_ID ?? '';
  if (sandboxId === '') problems.push('ORCH_SANDBOX_ID is required');
  else if (!IdSchema.safeParse(sandboxId).success) problems.push('ORCH_SANDBOX_ID must be a UUID');

  const runnerToken = env.ORCH_RUNNER_TOKEN ?? '';
  if (runnerToken === '') problems.push('ORCH_RUNNER_TOKEN is required');

  const dataDir =
    env.ORCH_DATA_DIR === undefined || env.ORCH_DATA_DIR === ''
      ? DEFAULT_DATA_DIR
      : env.ORCH_DATA_DIR;
  if (!dataDir.startsWith('/')) problems.push('ORCH_DATA_DIR must be an absolute path');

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

  if (problems.length > 0) throw new ConfigError(problems);
  return { serverUrl, sandboxId, runnerToken, dataDir, fakeSpeed, logLevel };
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
    problems.push('ORCH_SERVER_URL is required (for example ws://server:3000)');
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
