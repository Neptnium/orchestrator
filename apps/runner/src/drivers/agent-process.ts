import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { REDACTED, type AgentDriverId } from '@app/protocol';
import { DEFAULT_AGENT_DEADLINES } from '../config.js';
import { sandboxEnvironment, secrets } from '../secrets.js';
import { sliceText } from '../session/event-bounds.js';

/** Lines of the agent's stderr kept to explain a crash. */
const STDERR_TAIL_LINES = 20;

/** Longest stderr line kept (after redaction). */
const STDERR_LINE_CHARS = 500;

/** Longest unterminated stderr line buffered before it is kept as is. */
const STDERR_PENDING_CHARS = 64 * 1024;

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
  private stopping: Promise<void> | null = null;
  private readonly stderrTail: string[] = [];
  private stderrHeld = '';
  private stderrHandled = 0;
  /** Start of a stderr line whose end has not arrived yet. */
  private stderrPending = '';
  /** True while dropping the rest of a line that overflowed. */
  private stderrSkipping = false;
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
   * @param stopGraceMs - Delay between SIGTERM and SIGKILL.
   */
  constructor(
    command: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    private readonly stopGraceMs = DEFAULT_AGENT_DEADLINES.agentStopGraceMs,
  ) {
    this.child = spawn(command, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stderr.setEncoding('utf8');
    // Redact the stream before splitting into lines or shortening the tail.
    this.child.stderr.on('data', (chunk: string) => {
      const { ready, held, handled } = secrets.redactStreamPart(
        this.stderrHeld + chunk,
        this.stderrHandled,
      );
      this.stderrHeld = held;
      this.stderrHandled = handled;
      this.receiveStderr(ready);
    });
    this.child.stderr.once('end', () => {
      this.receiveStderr(secrets.redactStreamPart(this.stderrHeld, this.stderrHandled, true).ready);
      this.stderrHeld = '';
      this.stderrHandled = 0;
      this.keepStderrLine(this.stderrPending);
      this.stderrPending = '';
    });
    this.exited = new Promise((resolve) => {
      this.child.once('error', (error) => {
        this.spawnFailed = true;
        resolve(`could not start ${command}: ${error.message}`);
      });
      this.child.once('exit', (code, signal) => {
        resolve(`${command} exited (${signal ?? `code ${String(code)}`})`);
        // Clean up any descendants immediately, while the group ID still
        // belongs to this agent. A later close awaits the same cleanup.
        void this.stop().catch(() => undefined);
      });
    });
  }

  /**
   * Adds already redacted stderr to the bounded line buffer.
   *
   * @param chunk - Text ready after stream redaction.
   */
  private receiveStderr(chunk: string): void {
    let text = chunk;
    if (this.stderrSkipping) {
      const end = text.indexOf('\n');
      if (end === -1) return;
      this.stderrSkipping = false;
      text = text.slice(end + 1);
    }
    const lines = (this.stderrPending + text).split('\n');
    this.stderrPending = lines.pop() ?? '';
    for (const line of lines) this.keepStderrLine(line);
    if (this.stderrPending.length > STDERR_PENDING_CHARS) {
      this.keepStderrLine(this.stderrPending);
      this.stderrPending = '';
      this.stderrSkipping = true;
    }
  }

  /**
   * Keeps one stderr line in the bounded tail, redacted then shortened.
   *
   * @param line - A complete line.
   */
  private keepStderrLine(line: string): void {
    if (line.trim() === '') return;
    this.stderrTail.push(sliceText(secrets.redact(line), STDERR_LINE_CHARS));
    if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift();
  }

  /** Numeric exit status, or null until exit or when killed by a signal. */
  get exitCode(): number | null {
    return this.child.exitCode;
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
    // The unterminated last line is often the error itself (a process that
    // reports and keeps running, or whose 'end' comes after 'exit').
    // Its end has not arrived: it may stop in the middle of a secret.
    const marker = this.stderrHeld.length > this.stderrHandled ? REDACTED : '';
    const pending = this.stderrSkipping ? '' : this.stderrPending + marker;
    const tail = pending.trim() === '' ? [] : [sliceText(pending, STDERR_LINE_CHARS)];
    return [...this.stderrTail, ...tail].join('\n');
  }

  /**
   * Stops the agent's process group: SIGTERM, then SIGKILL after a grace
   * period if any member remains. On Windows, signals the direct child.
   *
   * @param graceMs - Delay before SIGKILL.
   * @returns Resolves once the group exits or SIGKILL has been sent.
   */
  stop(graceMs = this.stopGraceMs): Promise<void> {
    return (this.stopping ??= this.stopGroup(graceMs));
  }

  private async stopGroup(graceMs: number): Promise<void> {
    const deadline = performance.now() + graceMs;
    let signal: NodeJS.Signals | 0 = 'SIGTERM';
    for (;;) {
      try {
        if (!this.signal(signal)) return;
        signal = 0;
      } catch (error) {
        // macOS can return EPERM for a group whose last member is exiting.
        // Let it be reaped within the grace period, then surface any persistent error.
        if (process.platform !== 'darwin' || (error as NodeJS.ErrnoException).code !== 'EPERM') {
          throw error;
        }
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await delay(Math.min(25, remaining));
    }
    this.signal('SIGKILL');
  }

  /**
   * Signals the POSIX process group (or direct child on Windows).
   *
   * @param signal - Signal to send, or zero to check whether the target exists.
   * @returns Whether the target was present.
   * @throws Error if signaling fails while the target still exists.
   */
  private signal(signal: NodeJS.Signals | 0): boolean {
    const pid = this.child.pid;
    if (pid === undefined) return false;
    if (process.platform === 'win32') return this.child.kill(signal);
    try {
      return process.kill(-pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw error;
    }
  }
}

/**
 * Environment for agent CLIs: the runner's environment minus runner
 * internals and minus every credential the CLI does not need, plus settings
 * that make CLIs behave in an unattended container.
 *
 * @param base - The runner's environment.
 * @param extra - Driver-specific additions, last the agent credential the
 *   server answered (`DriverSessionContext.credential`).
 * @param keep - Secret variables this CLI takes from the runner's own
 *   environment (Codex keeps its API keys).
 * @returns The environment for the agent process.
 */
export function agentEnvironment(
  base: NodeJS.ProcessEnv,
  extra: Record<string, string> = {},
  keep: readonly string[] = [],
): NodeJS.ProcessEnv {
  const inherited = sandboxEnvironment(base, keep);
  if (base.ORCH_RESTRICTED_EGRESS !== '1') return { ...inherited, NO_BROWSER: '1', ...extra };
  // Only the provisioned proxy settings reach the CLI in a restricted sandbox.
  const proxyKeys = new Set([
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'NODE_USE_ENV_PROXY',
  ]);
  const overrides = Object.fromEntries(
    Object.entries(extra).filter(([name]) => !proxyKeys.has(name.toUpperCase())),
  );
  const { ALL_PROXY: _allProxy, all_proxy: _allProxyLower, ...restricted } = inherited;
  return { ...restricted, NO_BROWSER: '1', ...overrides };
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
