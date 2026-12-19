import type { PullRequestDetail } from '@app/protocol';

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
