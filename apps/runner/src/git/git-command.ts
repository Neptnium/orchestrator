import { spawn } from 'node:child_process';
import { withoutSecrets } from '../secrets.js';

/** Deadline of a local git command the runner runs (config, rev-parse, log), in milliseconds. */
export const GIT_LOCAL_TIMEOUT_MS = 30_000;

/**
 * Deadline of a git command of the runner that talks to the remote (fetch,
 * ls-remote), in milliseconds. A credential request alone may take 30 s.
 */
export const GIT_NETWORK_TIMEOUT_MS = 2 * 60 * 1000;

/** Most bytes of standard output a git command of the runner may print. */
const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;

/** Most characters of standard error kept for an error message. */
const MAX_GIT_STDERR_CHARS = 4000;

/**
 * How long a stopped git command may take to release its pipes before the
 * runner closes them itself, in milliseconds: a descendant that left git's
 * process group can still hold them.
 */
const GIT_RELEASE_GRACE_MS = 2000;

/**
 * Configuration every git command of the runner runs with (`git -c`).
 *
 * @remarks
 * The workspace belongs to the agent, which can write hooks and
 * configuration into it. The runner's own git commands run no hook and no
 * file system monitor, and accept a workspace another uid owns
 * (`safe.directory`): a volume created by another user must not stop branch
 * creation or push detection.
 *
 * Nor do they start automatic maintenance (`maintenance.auto`). After a
 * fetch, git runs `git maintenance run --auto`, which detaches by default
 * (`maintenance.autoDetach`, `gc.autoDetach`) into a session of its own,
 * out of reach of the process group kill of `runGit`. It then repacks and
 * rewrites `.git/shallow` while the runner's next git command runs: a
 * review checkout's next `git fetch --deepen` failed with "shallow file
 * has changed since we read it".
 */
const RUNNER_GIT_CONFIG: readonly (readonly [string, string])[] = [
  ['safe.directory', '*'],
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', 'false'],
  ['maintenance.auto', 'false'],
];

/**
 * Environment of git processes started by the runner and by agents: the
 * runner's environment without credentials, and nothing that could prompt.
 *
 * @remarks
 * `GIT_TERMINAL_PROMPT=0` stops git from asking on a terminal, and an empty
 * `GIT_ASKPASS` stops it from running an askpass program (git runs one even
 * when terminal prompts are disabled). Without a credential, git fails with
 * its own error instead of waiting.
 *
 * @param base - Environment to start from (`process.env` by default).
 * @returns The environment.
 */
export function gitEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...withoutSecrets(base), ...GIT_NO_PROMPT_ENV };
}

/** Variables that keep git from prompting; see {@link gitEnvironment}. */
export const GIT_NO_PROMPT_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
};

/** Options of {@link runGit}. */
export interface GitRunOptions {
  /** Working directory. */
  cwd: string;
  /** Deadline in milliseconds; {@link GIT_LOCAL_TIMEOUT_MS} by default. */
  timeoutMs?: number;
  /** Aborts the command (session closed, runner stopping). */
  signal?: AbortSignal;
  /** Text written to standard input; standard input is closed at once otherwise. */
  input?: string;
  /** Exit codes that are not failures; `[0]` by default. */
  okCodes?: readonly number[];
  /** Additional `git -c` configuration for this command only. */
  config?: readonly (readonly [string, string])[];
  /**
   * Receives standard output as it comes, instead of buffering it (no size
   * cap; `stdout` of the result is then empty). Returning true means it has
   * read enough: git is stopped and the command counts as successful.
   */
  onStdout?: (chunk: Buffer) => boolean;
}

/** Outcome of {@link runGit}. */
export interface GitResult {
  /** Exit code. */
  code: number;
  /** Standard output. */
  stdout: string;
  /** Standard error, cut to a few thousand characters. */
  stderr: string;
}

/**
 * Thrown when a git command of the runner fails, times out or cannot start.
 *
 * @remarks
 * The message holds git's standard error, which can name the remote URL;
 * callers redact it with the runner's secret redactor before it leaves the
 * process.
 */
export class GitCommandError extends Error {
  /**
   * Creates the error.
   *
   * @param message - What failed, with git's standard error.
   * @param code - Exit code, or null when git did not exit by itself.
   */
  constructor(
    message: string,
    readonly code: number | null,
  ) {
    super(message);
    this.name = 'GitCommandError';
  }
}

/**
 * Runs one git command of the runner, bounded by a deadline.
 *
 * @remarks
 * No shell (`spawn` with an argument list), the environment of
 * {@link gitEnvironment}, the configuration of `RUNNER_GIT_CONFIG` (no
 * hook, no monitor, any owner).
 *
 * Git runs in a process group of its own (POSIX): at the deadline or on
 * abort the whole group gets `SIGKILL`, so a remote helper git started
 * (`git-remote-https` stalled on a host that accepts the connection and
 * never answers) dies with it instead of keeping the output pipes, and the
 * command, open. The group is also killed once git exits, so no straggler
 * outlives the command. If the pipes are still open
 * `GIT_RELEASE_GRACE_MS` after a kill, the runner closes them and settles
 * anyway.
 *
 * @param args - Git arguments, after the global options.
 * @param options - Directory, deadline, input and accepted exit codes.
 * @returns The exit code and output.
 * @throws GitCommandError when git cannot start, times out, is aborted,
 *   prints too much or exits with a code not in `okCodes`.
 */
export function runGit(args: readonly string[], options: GitRunOptions): Promise<GitResult> {
  const config = [...RUNNER_GIT_CONFIG, ...(options.config ?? [])].flatMap(([key, value]) => [
    '-c',
    `${key}=${value}`,
  ]);
  const okCodes = options.okCodes ?? [0];
  const timeoutMs = options.timeoutMs ?? GIT_LOCAL_TIMEOUT_MS;
  const command = args[0] ?? '';
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new GitCommandError(`git ${command} aborted`, null));
      return;
    }
    const child = spawn('git', [...config, ...args], {
      cwd: options.cwd,
      env: gitEnvironment(),
      stdio: ['pipe', 'pipe', 'pipe'],
      // Its own process group, so its descendants can be killed with it.
      detached: process.platform !== 'win32',
    });
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = '';
    let failure: GitCommandError | null = null;
    /** Set when `onStdout` read enough and git was stopped on purpose. */
    let enough = false;
    let release: NodeJS.Timeout | undefined;
    const killGroup = (): void => {
      const { pid } = child;
      if (pid === undefined) return;
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-pid, 'SIGKILL');
      } catch {
        // ESRCH: the group is already gone.
      }
    };
    const stop = (error: GitCommandError): void => {
      failure ??= error;
      killGroup();
      release ??= setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, GIT_RELEASE_GRACE_MS);
    };
    // Stragglers of a git that exited (a helper still running) die with it.
    child.on('exit', killGroup);
    const timer = setTimeout(() => {
      stop(new GitCommandError(`git ${command} timed out after ${String(timeoutMs)} ms`, null));
    }, timeoutMs);
    const onAbort = (): void => {
      stop(new GitCommandError(`git ${command} aborted`, null));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      if (options.onStdout !== undefined) {
        if (!enough && failure === null && options.onStdout(chunk)) {
          enough = true;
          killGroup();
        }
        return;
      }
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_GIT_OUTPUT_BYTES) {
        stop(new GitCommandError(`git ${command} printed more than the runner reads`, null));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < MAX_GIT_STDERR_CHARS) stderr += chunk;
    });
    // A command that exits before reading its input closes the pipe: ignore EPIPE.
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
    child.on('error', (error) => {
      stop(new GitCommandError(`git ${command} could not start: ${error.message}`, null));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(release);
      options.signal?.removeEventListener('abort', onAbort);
      const trimmedStderr = stderr.slice(0, MAX_GIT_STDERR_CHARS).trim();
      if (failure !== null) {
        reject(failure);
        return;
      }
      if (enough) {
        resolve({ code: 0, stdout: '', stderr: trimmedStderr });
        return;
      }
      if (code === null || !okCodes.includes(code)) {
        reject(
          new GitCommandError(
            `git ${command} failed (exit ${String(code)})${trimmedStderr === '' ? '' : `: ${trimmedStderr}`}`,
            code,
          ),
        );
        return;
      }
      resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: trimmedStderr });
    });
  });
}
