import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { runGit } from '../git/git-command.js';
import { commitOf } from '../git/repository.js';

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
 * Runs git without a shell, with `--` before the URL so it can never be
 * read as an option, and without prompts (`GIT_TERMINAL_PROMPT=0`, no
 * askpass): a private repository without a credential fails instead of
 * waiting. `config` is passed with `git -c` for the clone only (the
 * credential helper: the clone has no configuration of its own yet). An
 * existing non-empty target (the runner restarted during or after a clone)
 * is reused as is.
 *
 * @param repoUrl - Repository URL.
 * @param target - Destination directory.
 * @param signal - Aborts the clone (session closed, runner stopping).
 * @param config - Git configuration for the clone command.
 * @returns The commit of `HEAD`, or null for a repository without commits.
 * @throws GitCommandError when git fails or times out.
 */
export async function cloneRepository(
  repoUrl: string,
  target: string,
  signal: AbortSignal,
  config: readonly (readonly [string, string])[] = [],
): Promise<string | null> {
  if (!(await isNonEmptyDir(target))) {
    await runGit(['clone', '--quiet', '--depth', '1', '--', repoUrl, target], {
      cwd: dirname(target),
      signal,
      timeoutMs: CLONE_TIMEOUT_MS,
      config,
    });
  }
  return commitOf(target, 'HEAD', signal);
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
