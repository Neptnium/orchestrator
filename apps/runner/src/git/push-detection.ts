import {
  commitSubject,
  MAX_PUSHED_COMMITS,
  PUSHED_COMMIT_PATCH_ID_ARGS,
  type EventPayload,
  type PushedCommit,
} from '@app/protocol';
import { runGit } from './git-command.js';
import { commitOf } from './repository.js';

/*
 * Push detection: the runner compares the remote-tracking branch of the
 * session's branch (`refs/remotes/origin/<branch>`, which git moves when the
 * agent pushes) with the commit it reported last, and describes the push as
 * a `branch.pushed` event. Local reads only: no network, no credential.
 */

/** Most removed commits a forced push compares with the ones it added. */
export const MAX_REPLACED_CANDIDATES = 200;

/** What the runner knew of the branch before the push. */
export interface PushBaseline {
  /** Head the runner reported last (`branch.pushed`), or null before the first push. */
  previousCommit: string | null;
  /** Commit the branch started from (`branch.created`), or null. */
  baseCommit: string | null;
}

/**
 * Returns the remote-tracking head of a branch.
 *
 * @param dir - The clone.
 * @param branch - The session's branch.
 * @param signal - Aborts the command.
 * @returns `refs/remotes/origin/<branch>`, or null before the first push.
 * @throws GitCommandError when git fails.
 */
export function remoteBranchHead(
  dir: string,
  branch: string,
  signal?: AbortSignal,
): Promise<string | null> {
  return commitOf(dir, `refs/remotes/origin/${branch}`, signal);
}

/**
 * Describes a push of the session's branch, as the payload of a
 * `branch.pushed` event.
 *
 * @remarks
 * `commitCount` counts the commits reachable from `head` and not from the
 * previous head, or not from the base for a first push (or when the
 * previous head is no longer in the clone); `commits` lists the newest
 * {@link MAX_PUSHED_COMMITS}, newest first. A push is forced when the
 * previous head is not an ancestor of the new one. In a forced push, each
 * listed commit whose diff has the same `git patch-id --verbatim` as a
 * removed commit (reachable from the previous head, not from the new one)
 * names it in `replaces`, each removed commit at most once; when git has no
 * `--verbatim` (before 2.39), no commit names one.
 *
 * @param dir - The clone.
 * @param branch - The session's branch.
 * @param head - Its new remote-tracking head.
 * @param baseline - Previous head and base commit.
 * @param signal - Aborts the git commands.
 * @returns The event payload.
 * @throws GitCommandError when git fails.
 */
export async function describePush(
  dir: string,
  branch: string,
  head: string,
  baseline: PushBaseline,
  signal?: AbortSignal,
): Promise<EventPayload<'branch.pushed'>> {
  const run = (args: string[], okCodes?: number[], input?: string): ReturnType<typeof runGit> =>
    runGit(args, {
      cwd: dir,
      signal,
      ...(okCodes ? { okCodes } : {}),
      ...(input === undefined ? {} : { input }),
    });
  const { previousCommit } = baseline;
  const previousKnown =
    previousCommit !== null && (await commitOf(dir, previousCommit, signal)) !== null;
  let forced = false;
  if (previousCommit !== null) {
    // Exit 1: not an ancestor. A previous head the clone lost counts as rewritten.
    forced =
      !previousKnown ||
      (await run(['merge-base', '--is-ancestor', previousCommit, head], [0, 1])).code === 1;
  }
  const baseKnown =
    baseline.baseCommit !== null && (await commitOf(dir, baseline.baseCommit, signal)) !== null;
  const exclude = previousKnown ? previousCommit : baseKnown ? baseline.baseCommit : null;
  const range = exclude === null ? [head] : [head, `^${exclude}`];

  const commitCount = Number((await run(['rev-list', '--count', ...range, '--'])).stdout.trim());
  const log = await run([
    'log',
    '-z',
    `--max-count=${String(MAX_PUSHED_COMMITS)}`,
    '--format=%H%x1f%aI%x1f%B',
    ...range,
    '--',
  ]);
  const listed = parseCommitLog(log.stdout);

  let replaces = new Map<string, string>();
  if (forced && previousKnown && listed.length > 0) {
    const removed = (
      await run([
        'rev-list',
        `--max-count=${String(MAX_REPLACED_CANDIDATES)}`,
        previousCommit,
        `^${head}`,
        '--',
      ])
    ).stdout
      .split('\n')
      .filter((sha) => sha !== '');
    if (removed.length > 0) {
      replaces = await pairRewrittenCommits(
        dir,
        listed.map((commit) => commit.sha),
        removed,
        signal,
      );
    }
  }
  return {
    branch,
    headCommit: head,
    previousCommit,
    forced,
    commitCount: Math.max(commitCount, listed.length),
    commits: listed.map((commit) => ({ ...commit, replaces: replaces.get(commit.sha) ?? null })),
  };
}

/**
 * Parses `git log -z --format=%H%x1f%aI%x1f%B`.
 *
 * @param output - The log's standard output.
 * @returns The commits, in log order, without `replaces`.
 */
function parseCommitLog(output: string): Omit<PushedCommit, 'replaces'>[] {
  return output
    .split('\0')
    .filter((record) => record.trim() !== '')
    .map((record) => {
      const [sha = '', date = '', ...body] = record.replace(/^\n/, '').split('\x1f');
      const time = Date.parse(date);
      return {
        sha: sha.trim(),
        subject: commitSubject(body.join('\x1f')),
        authoredAt: Number.isNaN(time) ? null : new Date(time).toISOString(),
      };
    });
}

/**
 * Pairs each added commit with a removed commit that carries the same
 * change, by `git patch-id --verbatim` ({@link PUSHED_COMMIT_PATCH_ID_ARGS}).
 *
 * @param dir - The clone.
 * @param added - Added commits, newest first.
 * @param removed - Removed commits, newest first.
 * @param signal - Aborts the git commands.
 * @returns For each paired added commit, the removed commit it replaces;
 *   empty when git cannot compute verbatim patch ids.
 */
async function pairRewrittenCommits(
  dir: string,
  added: string[],
  removed: string[],
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  let ids: Map<string, string>;
  try {
    ids = await patchIds(dir, [...added, ...removed], signal);
  } catch {
    // No --verbatim (git before 2.39), or diffs too large to read: no evidence.
    return new Map();
  }
  const removedByPatch = new Map<string, string[]>();
  for (const sha of removed) {
    const id = ids.get(sha);
    if (id === undefined) continue;
    removedByPatch.set(id, [...(removedByPatch.get(id) ?? []), sha]);
  }
  const pairs = new Map<string, string>();
  for (const sha of added) {
    const id = ids.get(sha);
    const candidates = id === undefined ? undefined : removedByPatch.get(id);
    const match = candidates?.shift();
    if (match !== undefined) pairs.set(sha, match);
  }
  return pairs;
}

/**
 * Computes the verbatim patch id of each commit.
 *
 * @param dir - The clone.
 * @param shas - Commits.
 * @param signal - Aborts the git commands.
 * @returns Patch id by commit; a commit without a diff (a merge) has none.
 * @throws GitCommandError when git fails or does not know `--verbatim`.
 */
async function patchIds(
  dir: string,
  shas: string[],
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const diffs = await runGit(
    [
      'log',
      '--stdin',
      '--no-walk=unsorted',
      '--patch',
      '--no-color',
      '--no-ext-diff',
      '--no-renames',
      '--format=commit %H',
    ],
    { cwd: dir, signal, input: `${shas.join('\n')}\n` },
  );
  const output = await runGit([...PUSHED_COMMIT_PATCH_ID_ARGS], {
    cwd: dir,
    signal,
    input: diffs.stdout,
  });
  const ids = new Map<string, string>();
  for (const line of output.stdout.split('\n')) {
    const [patchId, commit] = line.trim().split(/\s+/);
    if (patchId && commit) ids.set(commit, patchId);
  }
  return ids;
}
