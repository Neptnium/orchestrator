import { GIT_NETWORK_TIMEOUT_MS, runGit } from '../git/git-command.js';
import { commitOf } from '../git/repository.js';

/*
 * The checkout before a review turn: the reviewer's clone shows exactly the
 * commit the review was asked for.
 */

/**
 * Checks out the commit a review is about, detached, in the reviewer's
 * clone.
 *
 * @remarks
 * - The commit is fetched from `origin` by its id when the clone does not
 *   have it (`git fetch origin <commit>`, shallow when the clone is). Git
 *   asks its credential helper, and a session without a branch gets a
 *   `fetch` credential only: a reviewer can read, never push.
 * - The checkout is detached (`--detach`): a reviewer session never creates
 *   or moves a branch.
 * - Forced, then `git clean -ffd`: files of an earlier review checkout, and
 *   untracked files an agent left, do not survive (ignored files such as
 *   installed dependencies do).
 * - Every git call has a deadline and cannot prompt (`runGit`).
 *
 * @param dir - The reviewer's clone.
 * @param commit - The commit to review (a full id).
 * @param signal - Aborts the git commands.
 * @throws Error when the commit cannot be found on the remote; GitCommandError
 *   when git fails (fetch refused, deadline).
 */
export async function checkoutReviewCommit(
  dir: string,
  commit: string,
  signal?: AbortSignal,
): Promise<void> {
  if ((await commitOf(dir, commit, signal)) === null) {
    const shallow =
      (
        await runGit(['rev-parse', '--is-shallow-repository'], { cwd: dir, signal })
      ).stdout.trim() === 'true';
    await runGit(
      ['fetch', '--quiet', '--no-tags', ...(shallow ? ['--depth=1'] : []), 'origin', commit],
      { cwd: dir, signal, timeoutMs: GIT_NETWORK_TIMEOUT_MS },
    );
    if ((await commitOf(dir, commit, signal)) === null) {
      throw new Error(`The remote has no commit ${commit}`);
    }
  }
  await runGit(['checkout', '--quiet', '--force', '--detach', commit], { cwd: dir, signal });
  await runGit(['clean', '-ffdq'], { cwd: dir, signal });
}
