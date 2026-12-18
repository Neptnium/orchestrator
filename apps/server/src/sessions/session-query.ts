import { sql } from 'kysely';
import { sessionWriteAccess } from '../organizations/resource-membership.js';
import type { DbOrTx } from '../db/database.js';
import type { SessionRow } from '../db/schema.js';
import type { PullRequestSummaryColumns } from '../pull-requests/pull-request-mapping.js';
import { handoffBarrier } from './handoff/fence.js';

/**
 * A row read by {@link selectSessions}: everything `toSessionSummary` needs.
 *
 * @remarks
 * The `sessions` columns, and the columns of the session's pull request
 * that the summary and the board read (`pr_*`, null when it has none).
 */
export type SessionSummaryRow = SessionRow &
  PullRequestSummaryColumns & { can_write?: boolean | null; handoff_pending?: boolean };

/**
 * Starts a read of sessions that become `SessionSummary` or `SessionDetail`
 * values: lists, details, the board and the project stream.
 *
 * @remarks
 * The one place where those reads are built, so the inputs that live in
 * other tables are joined here once, as a left join, and every reader gets
 * them: today the session's pull request (`pull_requests`, one row per
 * session at most). Callers filter with qualified column names
 * (`sessions.owner_id`), which stay unambiguous after the join.
 *
 * @param db - Connection or transaction.
 * @param viewerId - Account to project write access for, when known.
 * @returns A select query over `sessions` with its pull request columns,
 *   without conditions; each row is a {@link SessionSummaryRow}.
 */
export function selectSessions(db: DbOrTx, viewerId?: string) {
  return db
    .selectFrom('sessions')
    .leftJoin('pull_requests as pr', 'pr.session_id', 'sessions.id')
    .selectAll('sessions')
    .select([
      'pr.number as pr_number',
      'pr.url as pr_url',
      'pr.state as pr_state',
      'pr.checks_state as pr_checks_state',
      'pr.review_state as pr_review_state',
      'pr.mergeability as pr_mergeability',
      'pr.auto_fix_in_progress as pr_auto_fix_in_progress',
    ])
    .select((eb) => [
      (viewerId === undefined ? sql<boolean | null>`null` : sessionWriteAccess(viewerId)).as(
        'can_write',
      ),
      eb
        .exists(handoffBarrier(db, eb.ref('sessions.id')).select('id'))
        .$castTo<boolean>()
        .as('handoff_pending'),
    ]);
}
