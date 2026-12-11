import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { withoutSecrets } from '../secrets.js';

const execFileAsync = promisify(execFile);

/** Maximum duration of a `git clone`. */
export const CLONE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Returns the shared workspace directory of a sandbox.
 *
 * @param dataDir - Runner data directory.
 * @returns `<dataDir>/workspace`.
 */
export function workspaceRoot(dataDir: string): string {
  return join(dataDir, 'workspace');
}

/**
 * Derives the clone directory name from a repository URL, like `git clone`
 * does (`…/Hello-World.git` → `Hello-World`), restricted to safe characters.
 *
 * @param repoUrl - Repository URL.
 * @returns A single path segment; `repo` when nothing usable remains.
 */
export function repoDirName(repoUrl: string): string {
  const path = URL.parse(repoUrl)?.pathname ?? repoUrl;
  const last =
    path
      .split('/')
      .filter((part) => part !== '')
      .pop() ?? '';
  const name = last.replace(/\.git$/, '').replace(/[^A-Za-z0-9._-]/g, '-');
  return name === '' || name === '.' || name === '..' ? 'repo' : name;
}

/**
 * Shallow-clones a repository and returns the checked-out commit.
 *
 * @remarks
 * Uses `execFile` (no shell), `--` before the URL so it can never be read as
 * an option, and `GIT_TERMINAL_PROMPT=0` so a private repository fails
 * instead of waiting for credentials. An existing non-empty target (the
 * runner restarted during or after a clone) is reused as is.
 *
 * @param repoUrl - Repository URL.
 * @param target - Destination directory.
 * @param signal - Aborts the clone (session closed, runner stopping).
 * @returns The commit hash of `HEAD`.
 * @throws Error when git fails or times out.
 */
export async function cloneRepository(
  repoUrl: string,
  target: string,
  signal: AbortSignal,
): Promise<string> {
  // Git needs no agent credential (F07).
  const env = { ...withoutSecrets(process.env), GIT_TERMINAL_PROMPT: '0' };
  if (!(await isNonEmptyDir(target))) {
    await execFileAsync('git', ['clone', '--depth', '1', '--', repoUrl, target], {
      env,
      signal,
      timeout: CLONE_TIMEOUT_MS,
    });
  }
  const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
    cwd: target,
    env,
    signal,
    timeout: 30_000,
  });
  return stdout.trim();
}

/**
 * Tells whether a path is a directory with at least one entry.
 *
 * @param dir - Path to check.
 * @returns False when it does not exist or is empty.
 */
async function isNonEmptyDir(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir)).length > 0;
  } catch {
    return false;
  }
}
