import type { Expression } from 'kysely';
import type { DbOrTx } from '../../db/database.js';

/**
 * Selects handoffs still fencing a session, including unresolved credential changes.
 * @param db - Connection or transaction.
 * @param sessionId - Session identifier or outer query reference.
 * @returns A query over the active handoff barrier.
 */
export function handoffBarrier(db: DbOrTx, sessionId: string | Expression<string>) {
  return db
    .selectFrom('session_handoff_requests')
    .where('session_id', '=', sessionId)
    .where('ready_at', 'is', null)
    .where('closed_at', 'is', null);
}

/**
 * Reads the invitation or unresolved runner barrier under the caller's session lock.
 * @param db - Connection or transaction.
 * @param sessionId - Session that might be paused.
 * @returns The open request, if any.
 */
export function openHandoff(db: DbOrTx, sessionId: string) {
  return handoffBarrier(db, sessionId).selectAll().executeTakeFirst();
}

/**
 * Checks whether a session now uses the recipient's personal credential scope.
 * @param db - Connection or transaction.
 * @param sessionId - Session that might have changed owner.
 * @returns True after the first accepted handoff.
 */
export async function hasAcceptedHandoff(db: DbOrTx, sessionId: string): Promise<boolean> {
  return (
    (await db
      .selectFrom('session_handoff_requests')
      .select('id')
      .where('session_id', '=', sessionId)
      .where('state', '=', 'accepted')
      .limit(1)
      .executeTakeFirst()) !== undefined
  );
}
