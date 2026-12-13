import { isSafeGitRefName, sameRepository } from '@app/protocol';
import { GIT_NETWORK_TIMEOUT_MS, runGit } from '../git/git-command.js';
import { commitOf } from '../git/repository.js';

/*
 * The checkout before a review turn: the reviewer's clone shows exactly the
 * commit the review was asked for, with enough history to see the change
 * (`git diff origin/<default>...HEAD`, `git show`, `git log`).
 */

/** Depth of the first fetch of the reviewed commit, in a shallow clone. */
export const REVIEW_FETCH_DEPTH = 50;

/** Commits added on each side each time the history is deepened to find the merge base. */
export const REVIEW_DEEPEN_STEP = 50;

/** How many times the history is deepened before the whole history is fetched. */
export const MAX_REVIEW_DEEPEN_STEPS = 4;

/** Deadline of the whole checkout (fetches included), in milliseconds. */
export const REVIEW_CHECKOUT_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Checks out the commit a review is about, detached, in the reviewer's
 * clone, with the history of the change.
 *
 * @remarks
 * - The commit is fetched from `origin` by its id when the clone does not
 *   have it (`git fetch origin <commit>`, {@link REVIEW_FETCH_DEPTH} deep
 *   when the clone is shallow). Git asks its credential helper, and a
 *   session without a branch gets a `fetch` credential only: a reviewer can
 *   read, never push.
 * - Then the history is deepened until the commit and the default branch
 *   (`origin/HEAD`, the pull request's base) have a merge base
 *   ({@link deepenToMergeBase}), so the agent sees the change and not a
 *   whole tree.
 * - The checkout is detached (`--detach`): a reviewer session never creates
 *   or moves a branch.
 * - Forced, then `git clean -ffd`: files of an earlier review checkout, and
 *   untracked files an agent left, do not survive (ignored files such as
 *   installed dependencies do).
 * - Every git call has a deadline and cannot prompt (`runGit`), and the
 *   whole checkout {@link REVIEW_CHECKOUT_TIMEOUT_MS}.
 *
 * @param dir - The reviewer's clone.
 * @param commit - The commit to review (a full id).
 * @param repoUrl - The repository assigned to the reviewer by the server.
 * @param signal - Aborts the git commands.
 * @throws Error when the commit cannot be found on the remote; GitCommandError
 *   when git fails (fetch refused, deadline).
 */
export async function checkoutReviewCommit(
  dir: string,
  commit: string,
  repoUrl: string,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = AbortSignal.timeout(REVIEW_CHECKOUT_TIMEOUT_MS);
  const bounded = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
  const origin = await runGit(['remote', 'get-url', 'origin'], { cwd: dir, signal: bounded });
  const remote = origin.stdout.trim();
  if (remote !== repoUrl && !sameRepository(repoUrl, remote)) {
    throw new Error('Review checkout remote differs from the session repository');
  }
  if ((await commitOf(dir, commit, bounded)) === null) {
    const depth = (await isShallow(dir, bounded)) ? [`--depth=${String(REVIEW_FETCH_DEPTH)}`] : [];
    await fetchFromOrigin(dir, [...depth, 'origin', commit], bounded);
    if ((await commitOf(dir, commit, bounded)) === null) {
      throw new Error(`The remote has no commit ${commit}`);
    }
  }
  await deepenToMergeBase(dir, commit, bounded);
  await runGit(['checkout', '--quiet', '--force', '--detach', commit], {
    cwd: dir,
    signal: bounded,
  });
  await runGit(['clean', '-ffdq'], { cwd: dir, signal: bounded });
}

/**
 * Deepens a shallow clone until a commit and the default branch have a
 * merge base.
 *
 * @remarks
 * A shallow clone cuts history: the reviewed commit and the default branch
 * (`origin/HEAD`) can share no commit the clone has, and
 * `git diff origin/<default>...HEAD` then fails while `git show` shows the
 * whole tree.
 * Both are deepened by {@link REVIEW_DEEPEN_STEP} commits, at most
 * {@link MAX_REVIEW_DEEPEN_STEPS} times, then their whole history is
 * fetched. Unrelated histories, or a clone without `origin/HEAD`, have no
 * merge base: the checkout goes on without one.
 *
 * Each deepen fetch asks for the default branch by name, without a
 * destination (`refs/heads/<default>`), next to the refspec that updates
 * `origin/<default>`. Git leaves a ref out of the request when its
 * remote-tracking ref already has the remote's commit, and since git 2.54 a
 * server deepens only the history of the commits asked for: through the
 * remote-tracking refspec alone, the default branch was never deepened, and a
 * deepen that reached no shallow commit cut the reviewed commit's history
 * back to {@link REVIEW_DEEPEN_STEP} commits. A ref without a destination is
 * always asked for.
 *
 * @param dir - The clone.
 * @param commit - The reviewed commit.
 * @param signal - Aborts the git commands.
 * @returns True when a merge base exists.
 * @throws GitCommandError when a fetch fails.
 */
export async function deepenToMergeBase(
  dir: string,
  commit: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const base = await defaultBranchRef(dir, signal);
  if (base === null) return false;
  const branch = `refs/heads/${base.branch}`;
  const refspecs = ['origin', commit, branch, `+${branch}:${base.ref}`];
  for (let step = 0; ; step++) {
    if (await hasMergeBase(dir, base.ref, commit, signal)) return true;
    if (!(await isShallow(dir, signal))) return false;
    const how =
      step < MAX_REVIEW_DEEPEN_STEPS ? [`--deepen=${String(REVIEW_DEEPEN_STEP)}`] : ['--unshallow'];
    await fetchFromOrigin(dir, [...how, ...refspecs], signal);
    if (step >= MAX_REVIEW_DEEPEN_STEPS) return hasMergeBase(dir, base.ref, commit, signal);
  }
}

/**
 * Runs a `git fetch` from `origin` with the network deadline.
 *
 * @param dir - The clone.
 * @param args - Arguments after `fetch --quiet --no-tags`.
 * @param signal - Aborts the fetch.
 * @returns Resolves once fetched.
 */
async function fetchFromOrigin(dir: string, args: string[], signal?: AbortSignal): Promise<void> {
  await runGit(['fetch', '--quiet', '--no-tags', ...args], {
    cwd: dir,
    signal,
    timeoutMs: GIT_NETWORK_TIMEOUT_MS,
  });
}

/**
 * Returns the default branch's remote-tracking ref (`origin/HEAD`'s target).
 *
 * @param dir - The clone.
 * @param signal - Aborts git.
 * @returns The ref and its branch, or null when the clone has none.
 */
async function defaultBranchRef(
  dir: string,
  signal?: AbortSignal,
): Promise<{ ref: string; branch: string } | null> {
  // Exit 1 (with -q): not a symbolic ref.
  const result = await runGit(['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], {
    cwd: dir,
    signal,
    okCodes: [0, 1],
  });
  const ref = result.stdout.trim();
  const prefix = 'refs/remotes/origin/';
  if (result.code !== 0 || !ref.startsWith(prefix)) return null;
  const branch = ref.slice(prefix.length);
  return isSafeGitRefName(branch) ? { ref, branch } : null;
}

/**
 * Tells whether two revisions have a merge base in the clone.
 *
 * @param dir - The clone.
 * @param a - A revision.
 * @param b - Another revision.
 * @param signal - Aborts git.
 * @returns True when they share a commit the clone has.
 */
async function hasMergeBase(
  dir: string,
  a: string,
  b: string,
  signal?: AbortSignal,
): Promise<boolean> {
  // Exit 1: no common ancestor.
  const result = await runGit(['merge-base', a, b], { cwd: dir, signal, okCodes: [0, 1] });
  return result.code === 0;
}

/**
 * Tells whether the clone is shallow.
 *
 * @param dir - The clone.
 * @param signal - Aborts git.
 * @returns True when its history is cut.
 */
async function isShallow(dir: string, signal?: AbortSignal): Promise<boolean> {
  const result = await runGit(['rev-parse', '--is-shallow-repository'], { cwd: dir, signal });
  return result.stdout.trim() === 'true';
}
