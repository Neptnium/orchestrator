import type { SelectQueryBuilder } from 'kysely';
import type { DbOrTx } from '../db/database.js';
import type { Database, SessionRow } from '../db/schema.js';

/**
 * A row read by {@link selectSessions}: everything `toSessionSummary` needs.
 *
 * @remarks
 * Today the `sessions` columns. The pull request sync adds the columns of
 * the session's pull request here (null when it has none).
 */
export type SessionSummaryRow = SessionRow;

/**
 * Starts a read of sessions that become `SessionSummary` or `SessionDetail`
 * values: lists, details, the board and the project stream.
 *
 * @remarks
 * The one place where those reads are built, so the inputs that live in
 * other tables (a session's pull request, added by a later change) are
 * joined here once, as a left join, and every reader gets them. Callers
 * filter with qualified column names (`sessions.owner_id`), which stay
 * unambiguous after such a join.
 *
 * @param db - Connection or transaction.
 * @returns A select query over `sessions`, without conditions.
 */
export function selectSessions(
  db: DbOrTx,
): SelectQueryBuilder<Database, 'sessions', SessionSummaryRow> {
  return db.selectFrom('sessions').selectAll('sessions');
}
