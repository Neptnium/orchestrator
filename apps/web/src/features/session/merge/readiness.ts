import type { MergeApprovals, MergeOptions, PullRequestDetail } from '@app/protocol';

/**
 * Why the merge button cannot merge a pull request now, by the server's
 * rules for a person's merge (`mergeRefusal` of the server): open, not a
 * draft, no conflict, checks passed or none, and the git host reports it
 * `clean`. A review counts only through the host's own rules (a required
 * review makes it `blocked`), unlike the board's merge row, which always
 * asks for one.
 *
 * @param pr - The pull request, as the server last read it.
 * @returns The reason, or null when the button can merge.
 */
export function manualMergeBlock(pr: PullRequestDetail): string | null {
  if (pr.state === 'merged') return 'This pull request was merged.';
  if (pr.state === 'closed') return 'This pull request was closed without merging.';
  const { state, hostState } = pr.mergeability;
  if (pr.state === 'draft' || hostState === 'draft') {
    return 'Mark this pull request as ready for review to merge it.';
  }
  if (state === 'conflicting' || hostState === 'conflicting') {
    return 'This branch has conflicts with its base branch.';
  }
  if (pr.checks.state === 'failing') return 'A check failed.';
  if (pr.checks.state === 'pending') return 'Checks are still running.';
  switch (hostState) {
    case 'clean':
      return state === 'mergeable'
        ? null
        : 'The git host is still working out whether this pull request can merge.';
    case 'behind':
      return 'The branch must be updated with its base branch first.';
    case 'blocked':
      return 'A rule of the repository blocks the merge, such as a required review.';
    case 'unstable':
      return 'A check failed or is still running.';
    case 'unknown':
      return 'The git host is still working out whether this pull request can merge.';
  }
}

/**
 * Why the "approvals to merge" policy holds the merge button, and what to
 * show under it.
 *
 * @param approvals - What the policy needs and the head has, from the merge
 *   options; undefined from an older server.
 * @param headSha - The head shown: a count of another head is not shown as
 *   the current one.
 * @returns `line`: "1 of 2 approvals" (null when the policy asks for none);
 *   `block`: why the button is disabled, or null. When the count could not
 *   be read, the button stays enabled: the server checks again.
 */
export function approvalsState(
  approvals: MergeApprovals | undefined,
  headSha: string,
): {
  line: string | null;
  block: string | null;
} {
  if (approvals === undefined || approvals.required === 0) return { line: null, block: null };
  const { required, sources } = approvals;
  const current = approvals.headSha === headSha ? approvals.current : null;
  const strictest = sources.find((source) => source.approvals === required);
  const by =
    strictest === undefined
      ? ''
      : strictest.scope === 'team'
        ? strictest.name === null
          ? ' · set by a team policy'
          : ` · set by the team ${strictest.name}`
        : ` · set by the ${strictest.scope}`;
  const noun = required === 1 ? 'approval' : 'approvals';
  if (current === null) return { line: `${String(required)} ${noun} needed${by}`, block: null };
  const line = `${String(current)} of ${String(required)} ${noun}${by}`;
  if (approvals.changesRequested) {
    return { line, block: 'A review requested changes. Address them before merging.' };
  }
  if (current >= required) return { line, block: null };
  const unproven =
    (approvals.unproven > 0
      ? ' The git host does not say which commit some approvals were for, so they do not count.'
      : '') +
    (approvals.authorUnknown
      ? ' The author of the latest commit is unknown, so approvals on the git host cannot be shown to come from someone else and do not count; built-in reviews do.'
      : '');
  return {
    line,
    block: `This merge needs ${String(required)} ${noun} of the latest commit; it has ${String(current)}.${unproven}`,
  };
}

/**
 * How often the merge options are asked again while the approvals hold the
 * merge, in milliseconds: a policy or team grant change lowers the
 * requirement without a new head or review to refresh them.
 */
export const APPROVALS_REFRESH_MS = 30_000;

/**
 * The refresh interval of the merge options.
 *
 * @param options - The last answer, or undefined before the first.
 * @returns {@link APPROVALS_REFRESH_MS} while the approvals hold the merge
 *   (fewer than needed, a count not read, or changes requested); false
 *   otherwise.
 */
export function approvalsRefreshMs(options: MergeOptions | undefined): number | false {
  const approvals = options?.approvals;
  if (approvals === undefined || approvals.required === 0) return false;
  const holds =
    approvals.changesRequested ||
    approvals.current === null ||
    approvals.current < approvals.required;
  return holds ? APPROVALS_REFRESH_MS : false;
}
