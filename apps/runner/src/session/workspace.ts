import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { GitCommandError, runGit } from '../git/git-command.js';
import { commitOf, DEFAULT_GIT_IDENTITY, usesCredentialHelper } from '../git/repository.js';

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
 * credential helper: the clone has no configuration of its own yet).
 *
 * Git clones into a hidden sibling directory ({@link partialCloneDir}),
 * renamed to the target only once the clone succeeded. So a non-empty
 * target is always a complete clone (of an empty repository too), reused as
 * is after a runner restart; a clone the runner stopped half way (killed,
 * crashed) is left in the hidden directory, removed and done again.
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
    const partial = partialCloneDir(target);
    await rm(partial, { recursive: true, force: true });
    try {
      await runGit(['clone', '--quiet', '--depth', '1', '--', repoUrl, partial], {
        cwd: dirname(target),
        signal,
        timeoutMs: CLONE_TIMEOUT_MS,
        config,
      });
    } catch (error) {
      if (
        error instanceof GitCommandError &&
        usesCredentialHelper(repoUrl) &&
        /terminal prompts disabled|authentication failed/i.test(error.message)
      ) {
        throw new GitCommandError(
          `Git could not authenticate to ${repoUrl}. Check the source control connection and organization repository grant. For GitHub, verify that the App is installed on this repository.`,
          error.code,
        );
      }
      throw error;
    }
    // Replaces an empty target directory, if any.
    await rename(partial, target);
  }
  return commitOf(target, 'HEAD', signal);
}

/**
 * Prepares a session's linked checkout without changing the existing checkout.
 *
 * @param dataDir - Sandbox's mounted storage root.
 * @param sessionId - Session that owns the new checkout.
 * @param repoUrl - The shared repository's URL.
 * @param signal - Aborts workspace preparation.
 * @returns The linked checkout and its starting commit.
 */
export async function prepareLinkedWorkspace(
  dataDir: string,
  sessionId: string,
  repoUrl: string,
  signal: AbortSignal,
): Promise<{ workdir: string; commit: string | null }> {
  const root = workspaceRoot(dataDir);
  const primary = join(root, repoDirName(repoUrl));
  const workdir = join(root, '.sessions', sessionId);
  const options = { cwd: primary, signal, timeoutMs: CLONE_TIMEOUT_MS };
  await mkdir(dirname(workdir), { recursive: true });
  const linked = await stat(join(workdir, '.git')).then(
    (entry) => entry.isFile(),
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    },
  );
  // The clone's default ref is independent of which branch its worktree uses.
  const commit =
    (await commitOf(primary, 'refs/remotes/origin/HEAD', signal)) ??
    (await commitOf(primary, 'HEAD', signal));
  if (!linked) {
    // Git 2.39 needs a commit to register a worktree. For an empty clone,
    // use an unreferenced empty commit, then give the worktree an unborn HEAD.
    let start = commit;
    if (start === null) {
      const tree = (await runGit(['mktree'], { ...options, input: '' })).stdout.trim();
      start = (
        await runGit(['commit-tree', tree, '-m', 'Initialize an empty linked worktree'], {
          ...options,
          config: [
            ['user.name', DEFAULT_GIT_IDENTITY.name],
            ['user.email', DEFAULT_GIT_IDENTITY.email],
          ],
        })
      ).stdout.trim();
    }
    await runGit(['worktree', 'add', '--no-checkout', '--detach', '--', workdir, start], options);
  }
  const inWorktree = { ...options, cwd: workdir };
  if (commit === null) {
    await runGit(['symbolic-ref', 'HEAD', `refs/heads/worktree/${sessionId}`], inWorktree);
  } else {
    // This is only called before the session records its workdir and runs Setup.
    await runGit(['reset', '--quiet', '--hard', commit], inWorktree);
  }
  return { workdir, commit };
}

/**
 * Returns where a clone is made before it is complete: a hidden directory
 * next to its target.
 *
 * @param target - The clone's final directory.
 * @returns `<parent>/.<name>.partial`.
 */
export function partialCloneDir(target: string): string {
  return join(dirname(target), `.${basename(target)}.partial`);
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
