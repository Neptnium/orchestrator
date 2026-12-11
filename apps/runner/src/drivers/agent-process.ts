import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import type { AgentDriverId } from '@app/protocol';
import { withoutSecrets } from '../secrets.js';

/** Lines of the agent's stderr kept to explain a crash. */
const STDERR_TAIL_LINES = 20;

/** Byte streams of an agent process, as web streams (what JSON-RPC transports use). */
export interface AgentStreams {
  /** Bytes to the agent (its stdin). */
  input: WritableStream<Uint8Array>;
  /** Bytes from the agent (its stdout). */
  output: ReadableStream<Uint8Array>;
}

/**
 * A CLI agent running as a child process of the runner, speaking a
 * line-delimited JSON-RPC protocol on stdin/stdout.
 *
 * @remarks
 * stderr is never forwarded to the runner's log stream verbatim (it could echo
 * environment details); only a bounded tail is kept to explain an unexpected
 * exit in an `agent.error`.
 */
export class AgentProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly stderrTail: string[] = [];
  /** True when the executable could not be started (typically not installed). */
  spawnFailed = false;
  /** Resolves with a description of how the process ended. */
  readonly exited: Promise<string>;

  /**
   * Starts the process.
   *
   * @param command - Executable (looked up in PATH).
   * @param args - Arguments.
   * @param cwd - Working directory (the session's workdir).
   * @param env - Full environment of the process.
   */
  constructor(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        if (line.trim() === '') continue;
        this.stderrTail.push(line.slice(0, 500));
        if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift();
      }
    });
    this.exited = new Promise((resolve) => {
      this.child.once('error', (error) => {
        this.spawnFailed = true;
        resolve(`could not start ${command}: ${error.message}`);
      });
      this.child.once('exit', (code, signal) => {
        resolve(`${command} exited (${signal ?? `code ${String(code)}`})`);
      });
    });
  }

  /**
   * Returns the process's stdin and stdout as web streams.
   *
   * @returns The streams.
   */
  streams(): AgentStreams {
    return {
      input: Writable.toWeb(this.child.stdin) as WritableStream<Uint8Array>,
      output: Readable.toWeb(this.child.stdout) as ReadableStream<Uint8Array>,
    };
  }

  /**
   * Returns the process's stdin and stdout as Node streams.
   *
   * @returns `input` (agent stdout, to read) and `output` (agent stdin, to write).
   */
  nodeStreams(): { input: Readable; output: Writable } {
    return { input: this.child.stdout, output: this.child.stdin };
  }

  /**
   * Describes the last stderr lines, for error messages.
   *
   * @returns The tail, or an empty string.
   */
  stderr(): string {
    return this.stderrTail.join('\n');
  }

  /**
   * Stops the process: SIGTERM, then SIGKILL after a grace period.
   *
   * @param graceMs - Delay before SIGKILL.
   */
  async stop(graceMs = 3000): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.child.kill('SIGTERM');
    const timer = setTimeout(() => this.child.kill('SIGKILL'), graceMs);
    await this.exited;
    clearTimeout(timer);
  }
}

/**
 * Environment for agent CLIs: the runner's environment minus runner
 * internals and minus every credential the CLI does not need, plus settings
 * that make CLIs behave in an unattended container.
 *
 * @param base - The runner's environment.
 * @param extra - Driver-specific additions.
 * @param keep - Secret variables this CLI needs (the Claude adapter keeps its token).
 * @returns The environment for the agent process.
 */
export function agentEnvironment(
  base: NodeJS.ProcessEnv,
  extra: Record<string, string> = {},
  keep: readonly string[] = [],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(withoutSecrets(base, keep))) {
    // Runner configuration is not the agent's business.
    if (key.startsWith('ORCH_')) continue;
    env[key] = value;
  }
  return { ...env, NO_BROWSER: '1', ...extra };
}

/**
 * Thrown when a driver's agent CLI cannot be started, typically because the
 * sandbox runs the default image instead of the agents image.
 *
 * @remarks
 * The runner reports it as a fatal `agent.error` with code
 * `driver_unavailable`, so the UI can tell it apart from a crash.
 */
export class DriverUnavailableError extends Error {
  /**
   * Creates the error.
   *
   * @param driverId - The requested driver.
   * @param detail - What failed.
   */
  constructor(
    readonly driverId: AgentDriverId,
    detail: string,
  ) {
    super(`Agent driver "${driverId}" is not available in this sandbox: ${detail}`);
    this.name = 'DriverUnavailableError';
  }
}

/**
 * Builds the error reported when a driver fails to start or a turn fails,
 * with the agent's last stderr lines.
 *
 * @param driverId - Driver that failed.
 * @param error - Original error.
 * @param process - The agent process, if any.
 * @returns A {@link DriverUnavailableError} when the CLI could not be started, otherwise an Error.
 */
export function agentFailure(
  driverId: AgentDriverId,
  error: unknown,
  process: AgentProcess | null,
): Error {
  const message = error instanceof Error ? error.message : JSON.stringify(error);
  if (process?.spawnFailed === true) {
    return new DriverUnavailableError(driverId, process.stderr() || message);
  }
  const stderr = process?.stderr() ?? '';
  return new Error(stderr === '' ? message : `${message}\n${stderr}`, { cause: error });
}
