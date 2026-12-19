import { BOARD_STATE_INFO } from './board.js';
import type { SessionEvent } from './events.js';
import type { SessionActivity } from './session-meta.js';

/*
 * The Activity section of the Info panel: a short timeline of what a
 * session did ("Committed …", "Opened PR #95", "Created workspace"), with
 * its current state first. Nothing is stored for it: every row is derived
 * from the session's events and from the session itself, by
 * {@link sessionActivityEntries}. The web app already holds the events (it
 * folds them into the chat), so the section needs no route and no frame.
 */

/** Labels of the activity states, as the Activity section and the sidebar show them. */
export const SESSION_ACTIVITY_LABELS: Readonly<Record<SessionActivity, string>> = {
  starting: 'Starting',
  working: 'Working',
  needs_input: 'Needs your input',
  blocked: 'Permission needed',
  disconnected: 'Sandbox offline',
  idle: 'Idle',
  failed: 'Failed',
  stopping: 'Stopping',
  stopped: 'Stopped',
};

/**
 * Kinds of activity row.
 *
 * @remarks
 * - `state`: the session's current state ("Idle"), always first.
 * - `workspace_created`: the first `workspace.ready`.
 * - `branch_created`: `branch.created`.
 * - `committed`: one row per commit listed by a `branch.pushed`.
 * - `pull_request_opened`, `pull_request_linked`: `pull_request.linked`,
 *   opened through the product or found on the git host.
 * - `auto_fix`: a prompt the server sent by itself (`user.message` whose
 *   source is `ci_failure`, `merge_conflict` or `review_comments`).
 * - `review_started`, `review_submitted`: in a reviewer session, the review
 *   prompt and its `review.submitted`.
 */
export const ACTIVITY_KINDS = [
  'state',
  'workspace_created',
  'branch_created',
  'committed',
  'pull_request_opened',
  'pull_request_linked',
  'auto_fix',
  'review_started',
  'review_submitted',
] as const;

/** Kind of an activity row, see {@link ACTIVITY_KINDS}. */
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

/** One row of the Activity section. */
export interface ActivityEntry {
  /** What the row is about. */
  kind: ActivityKind;
  /** The row's label ("Committed", "Opened PR #95", "Idle"). */
  verb: string;
  /** What follows the label, muted and clipped (a commit subject); null when nothing. */
  detail: string | null;
  /** When it happened: the row shows it as "8m ago". */
  at: string;
  /** Seq of the event behind the row; null for the current state. */
  seq: number | null;
  /** True for the current state, which gets the coloured dot. */
  current: boolean;
}

/** Most rows {@link sessionActivityEntries} returns by default. */
export const MAX_ACTIVITY_ENTRIES = 50;

/** The fields of a session the Activity section reads for its first row. */
export interface ActivitySessionInput {
  /** Current activity state. */
  activity: SessionActivity;
  /** Time of the session's last event or status change; null from older servers. */
  lastActivityAt: string | null;
  /** Last update of the session, used when `lastActivityAt` is null. */
  updatedAt: string;
}

/**
 * Formats a count with its noun.
 *
 * @param count - How many.
 * @param noun - Singular noun.
 * @returns For example `1 comment`, `2 comments`.
 */
function counted(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * Builds the rows of the Activity section, newest first, with the session's
 * current state on top.
 *
 * @remarks
 * A commit is listed once, by its id, and commits are told apart by their id
 * only: two that share a subject and an author date are two rows. A commit
 * of a forced push gets no row of its own when the event says it rewrites a
 * commit already listed (`replaces`, the runner's evidence that it is the
 * same change under a new id): that row stays and takes the commit's
 * subject, so a rebase does not list its commits again and a reworded
 * commit shows its message of now. A commit's time is its author date, or
 * the push's time when the date is unknown or later than the push. What happens on the git host without an event of the session
 * (a merge, a review by a person) is not in this list: the pull request
 * card shows it.
 *
 * @param events - The session's events, in seq order.
 * @param session - The session, for its current state; null leaves that row out.
 * @param limit - Most rows to return.
 * @returns The rows, the current state first, then newest first.
 */
export function sessionActivityEntries(
  events: readonly SessionEvent[],
  session: ActivitySessionInput | null = null,
  limit = MAX_ACTIVITY_ENTRIES,
): ActivityEntry[] {
  const entries: ActivityEntry[] = [];
  // The row of each commit listed, also under the ids of the commits that rewrote it.
  const commitRows = new Map<string, ActivityEntry>();
  let workspaceCreated = false;
  for (const event of events) {
    const row = (kind: ActivityKind, verb: string, detail: string | null = null): void => {
      entries.push({ kind, verb, detail, at: event.ts, seq: event.seq, current: false });
    };
    switch (event.type) {
      case 'workspace.ready':
        if (!workspaceCreated) row('workspace_created', 'Created workspace');
        workspaceCreated = true;
        break;
      case 'branch.created':
        row('branch_created', 'Created branch', event.payload.branch);
        break;
      case 'branch.pushed':
        for (const commit of event.payload.commits) {
          if (commitRows.has(commit.sha)) continue;
          const detail = commit.subject === '' ? commit.sha.slice(0, 7) : commit.subject;
          const rewritten = commit.replaces === null ? undefined : commitRows.get(commit.replaces);
          if (rewritten !== undefined) {
            // The same change under a new id: its row stays, with the message it has now.
            rewritten.detail = detail;
            commitRows.set(commit.sha, rewritten);
            continue;
          }
          const authored = commit.authoredAt === null ? Number.NaN : Date.parse(commit.authoredAt);
          const entry: ActivityEntry = {
            kind: 'committed',
            verb: 'Committed',
            detail,
            at:
              commit.authoredAt !== null && authored <= Date.parse(event.ts)
                ? commit.authoredAt
                : event.ts,
            seq: event.seq,
            current: false,
          };
          commitRows.set(commit.sha, entry);
          entries.push(entry);
        }
        break;
      case 'pull_request.linked': {
        const pr = `PR #${String(event.payload.number)}`;
        if (event.payload.origin === 'detected') row('pull_request_linked', `Linked ${pr}`);
        else row('pull_request_opened', `Opened ${pr}`);
        break;
      }
      case 'user.message': {
        const { source } = event.payload;
        switch (source?.kind) {
          case 'ci_failure':
            row('auto_fix', BOARD_STATE_INFO.fixing_ci.label, source.checks.join(', ') || null);
            break;
          case 'merge_conflict':
            row('auto_fix', BOARD_STATE_INFO.fixing_conflicts.label, source.baseRef);
            break;
          case 'review_comments':
            row(
              'auto_fix',
              BOARD_STATE_INFO.fixing_review.label,
              counted(source.commentCount, 'comment'),
            );
            break;
          case 'review_request':
            row('review_started', `Reviewing PR #${String(source.pullRequestNumber)}`);
            break;
          // The chat shows these prompts separately from the session's own work.
          case 'orchestrator':
          case 'worker_waiting':
          case 'worker_report':
          case undefined:
            break;
        }
        break;
      }
      case 'review.submitted':
        row(
          'review_submitted',
          event.payload.verdict === 'approved' ? 'Approved' : 'Requested changes',
          event.payload.comments.length === 0
            ? null
            : counted(event.payload.comments.length, 'comment'),
        );
        break;
      default:
        break;
    }
  }
  entries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || (b.seq ?? 0) - (a.seq ?? 0));
  const current: ActivityEntry[] =
    session === null
      ? []
      : [
          {
            kind: 'state',
            verb: SESSION_ACTIVITY_LABELS[session.activity],
            detail: null,
            at: session.lastActivityAt ?? session.updatedAt,
            seq: null,
            current: true,
          },
        ];
  return [...current, ...entries].slice(0, Math.max(0, limit));
}
