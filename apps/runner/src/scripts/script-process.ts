import { spawn } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { MAX_SCRIPT_OUTPUT_CHARS, SecretStream, type EventPayload } from '@app/protocol';
import { secrets } from '../secrets.js';

const KILL_GRACE_MS = 10_000;
const DROPPED_OUTPUT = '[earlier output dropped by the runner]\n';

/** Process result shared by Setup, Cleanup and command cues. */
export type ScriptResult = Omit<EventPayload<'script.finished'>, 'runId'>;

/**
 * Runs the exact shell text in the runner's sandbox user account (the same
 * account as the agent), with an empty stdin and bounded, redacted output.
 *
 * @param command - The unmodified command received from the server.
 * @param cwd - The session's workspace.
 * @param env - Filtered sandbox environment, project variables and script path variables.
 * @param timeLimitMs - Time before sending SIGTERM to the group.
 * @param signal - Stop requested by the user or the session lifecycle.
 * @returns The result, including the redacted output tail.
 */
export async function runScriptProcess(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeLimitMs: number,
  signal: AbortSignal,
): Promise<ScriptResult> {
  const { exitSignal: _exitSignal, ...result } = await runShellProcess(
    command,
    cwd,
    env,
    timeLimitMs,
    signal,
  );
  return result;
}

/**
 * Runs shell text with bounded, redacted output and process group cancellation.
 *
 * @param command - The exact command text.
 * @param cwd - The workspace directory.
 * @param env - The sandbox environment for the command.
 * @param timeLimitMs - Time before sending SIGTERM to the group.
 * @param signal - Aborted when the caller can no longer use the result.
 * @param outputLimit - Maximum length of the captured output in UTF-16 code units.
 * @returns The outcome, exit status, signal and redacted output tail.
 */
export async function runShellProcess(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeLimitMs: number,
  signal: AbortSignal,
  outputLimit = MAX_SCRIPT_OUTPUT_CHARS,
): Promise<ScriptResult & { exitSignal: NodeJS.Signals | null }> {
  const started = performance.now();
  const output = new ScriptOutput(outputLimit);
  const result = (
    outcome: ScriptResult['outcome'],
    exitCode: number | null,
    exitSignal: NodeJS.Signals | null = null,
  ) => ({
    outcome,
    exitCode,
    exitSignal,
    durationMs: Math.max(0, Math.round(performance.now() - started)),
    ...output.finish(outcome === 'stopped' || outcome === 'timed_out'),
    blobKey: null,
  });

  if (signal.aborted) return result('stopped', null);
  try {
    // Merge the file descriptors before exec so a single pipe preserves
    // write order. The inner shell gets the command as one unchanged argument.
    const child = spawn('/bin/sh', ['-c', 'exec /bin/sh -c "$1" 2>&1', 'sh', command], {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const stdout = child.stdout.setEncoding('utf8');
    stdout.on('data', (text: string) => {
      output.push(text);
    });

    return await new Promise((resolve) => {
      let stopped: 'stopped' | 'timed_out' | undefined;
      let exitCode: number | null = null;
      let exitSignal: NodeJS.Signals | null = null;
      let kill: NodeJS.Timeout | undefined;
      let closed = false;
      let groupPoll: NodeJS.Timeout | undefined;
      const pid = child.pid;
      const timer = setTimeout(() => {
        stop('timed_out');
      }, timeLimitMs);
      const abort = addAbortListener(signal, () => {
        stop('stopped');
      });

      /**
       * Resolves once the shell and its output end, keeping the kill timer
       * while a signalled descendant could still be alive.
       */
      function finish(): void {
        clearTimeout(timer);
        clearTimeout(kill);
        clearInterval(groupPoll);
        abort[Symbol.dispose]();
        resolve(result(stopped ?? (exitCode === 0 ? 'succeeded' : 'failed'), exitCode, exitSignal));
      }

      /**
       * Signals the group, even after its leader exits.
       *
       * @param outcome - Why the process is being stopped.
       */
      function stop(outcome: NonNullable<typeof stopped>): void {
        if (stopped !== undefined) return;
        stopped = outcome;
        clearTimeout(timer);
        if (!signalGroup(pid, 'SIGTERM')) {
          stdout.destroy();
          if (closed) finish();
          return;
        }
        groupPoll = setInterval(() => {
          if (closed && !signalGroup(pid, 0)) finish();
        }, 25);
        kill = setTimeout(() => {
          signalGroup(pid, 'SIGKILL');
          kill = undefined;
          // A descendant can leave the group and keep a pipe open. The
          // runner no longer waits for those streams after the grace.
          stdout.destroy();
          if (closed) finish();
        }, KILL_GRACE_MS);
      }

      // Never use spawn error details: they can include the command.
      let spawnFailed = false;
      child.on('error', () => {
        spawnFailed = true;
      });
      child.once('close', (code, signal) => {
        closed = true;
        exitCode = spawnFailed ? null : code;
        exitSignal = signal;
        if (kill === undefined || !signalGroup(pid, 0)) finish();
      });
    });
  } catch {
    // Invalid spawn arguments can throw synchronously.
    return result('failed', null);
  }
}

/**
 * Sends a POSIX signal to the run's process group.
 *
 * @param pid - Shell pid, also its process group id.
 * @param signal - Signal to send, or zero to check whether the group exists.
 * @returns Whether the group may still exist.
 */
function signalGroup(pid: number | undefined, signal: NodeJS.Signals | 0): boolean {
  if (pid === undefined) return false;
  try {
    return process.kill(-pid, signal);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Keeps a tail of stdout and stderr with the protocol's marker at the front.
 *
 * @param output - Redacted output, possibly already shortened.
 * @param limit - Maximum UTF-16 length, including the marker.
 * @returns The output or its marked tail, without splitting a surrogate pair.
 */
export function scriptOutputTail(output: string, limit: number): string {
  if (output.length <= limit) return output;
  if (limit < DROPPED_OUTPUT.length) return '';
  const start = output.length - limit + DROPPED_OUTPUT.length;
  const first = output.charCodeAt(start);
  return DROPPED_OUTPUT + output.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start);
}

/** Collects a bounded output tail, redacting before any text is dropped. */
class ScriptOutput {
  private readonly stream = new SecretStream(secrets);
  private tail = '';
  private truncated = false;

  constructor(private readonly limit: number) {}

  /**
   * Adds one decoded chunk of combined stdout and stderr.
   *
   * @param chunk - Text from the shell's merged output pipe.
   */
  push(chunk: string): void {
    this.keep(this.stream.push(chunk));
  }

  /**
   * Flushes the decoder's tail and returns the bounded output.
   *
   * @param cut - Whether the runner stopped the command before it could finish writing.
   * @returns Redacted output, with a marker if any earlier output was dropped.
   */
  finish(cut: boolean): Pick<ScriptResult, 'output' | 'truncated'> {
    this.keep(cut ? this.stream.cut() : this.stream.end());
    return {
      output: this.tail,
      truncated: this.truncated,
    };
  }

  private keep(text: string): void {
    // PostgreSQL JSON text cannot contain a NUL character.
    const next = this.tail + text.replaceAll('\0', '\uFFFD');
    if (next.length > this.limit) this.truncated = true;
    this.tail = scriptOutputTail(next, this.limit);
  }
}
