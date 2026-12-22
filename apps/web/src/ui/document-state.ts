import type { PullRequestState } from '@app/protocol';
import type { IconName } from './Icon';
import type { StatusTone } from './tone';

/** How a state is drawn: its icon, its colour (a status tone) and its words. */
export interface DocumentStateLook {
  /** Icon of SPEC.md "Icons": the shape differs per state, never the colour alone. */
  icon: IconName;
  /** Status tone, a design token in both themes. */
  tone: StatusTone;
  /** State in words, for labels and accessible names ("Merged"). */
  label: string;
}

/**
 * Pull and merge requests, with the git hosts' conventions: open green, draft
 * grey, merged purple (the violet token), closed without merge red.
 */
export const PULL_REQUEST_STATE_LOOK: Readonly<Record<PullRequestState, DocumentStateLook>> = {
  open: { icon: 'pull-request', tone: 'green', label: 'Open' },
  draft: { icon: 'pull-request-draft', tone: 'idle', label: 'Draft' },
  merged: { icon: 'merge', tone: 'violet', label: 'Merged' },
  closed: { icon: 'pull-request-closed', tone: 'red', label: 'Closed' },
};

/** The states of an issue the app draws, from {@link issueStateOf}. */
export type IssueState = 'open' | 'completed' | 'not_planned';

/**
 * Issues, with the git hosts' conventions: open green, closed as completed
 * purple, closed as not planned grey.
 */
export const ISSUE_STATE_LOOK: Readonly<Record<IssueState, DocumentStateLook>> = {
  open: { icon: 'issue-open', tone: 'green', label: 'Open' },
  completed: { icon: 'issue-closed', tone: 'violet', label: 'Completed' },
  not_planned: { icon: 'issue-skipped', tone: 'idle', label: 'Not planned' },
};

/**
 * The drawn state of a GitHub or GitLab issue document.
 *
 * @param issue - Its provider, status and how it was closed.
 * @returns The state; null for a tracker whose statuses the app does not
 *   know (Jira, Linear: their own workflow) or an unknown status.
 */
export function issueStateOf(issue: {
  provider: string;
  status: string | null;
  closedAs?: 'completed' | 'not_planned' | undefined;
}): IssueState | null {
  if (issue.provider !== 'github' && issue.provider !== 'gitlab') return null;
  const status = issue.status?.toLowerCase() ?? null;
  if (status === 'open' || status === 'opened') return 'open';
  if (status !== 'closed') return null;
  return issue.closedAs === 'not_planned' ? 'not_planned' : 'completed';
}
