import { sql } from 'kysely';
import type { DbOrTx } from '../db/database.js';

/**
 * Reads the open permission identities at a committed or transaction-local log prefix.
 * Only the current turn can have open requests.
 *
 * @param db - Connection or event append transaction.
 * @param sessionId - Session whose permissions are projected.
 * @param through - Inclusive upper seq of the prefix.
 * @returns Open permission identities, in the same encoding as the replay fold.
 */
export async function pendingSessionPermissions(
  db: DbOrTx,
  sessionId: string,
  through: number,
): Promise<Set<string>> {
  return new Set((await openSessionPermissions(db, sessionId, through)).keys());
}

/**
 * Reads the open permission requests at a log prefix, with the seq of the
 * `permission.requested` that opened each one.
 *
 * @remarks
 * The seqs let the notification projection tell which open requests an
 * unread alert stands for without reading the history again (SEC-09).
 *
 * @param db - Connection or event append transaction.
 * @param sessionId - Session whose permissions are projected.
 * @param through - Inclusive upper seq of the prefix.
 * @returns Open permission identities (the replay fold's encoding) and their request seqs.
 */
export async function openSessionPermissions(
  db: DbOrTx,
  sessionId: string,
  through: number,
): Promise<Map<string, number>> {
  const { rows } = await sql<{ turn_id: string; request_id: string; seq: number }>`
    select turn_id, request_id, seq from (
      select distinct on (payload->>'turnId', payload->>'requestId')
        payload->>'turnId' as turn_id, payload->>'requestId' as request_id, type, seq
      from session_events
      where session_id = ${sessionId} and seq <= ${through}
        and type in ('permission.requested', 'permission.resolved')
        and seq > coalesce((
          select seq from session_events
          where session_id = ${sessionId} and seq <= ${through}
            and type in ('session.created', 'session.ready', 'turn.started', 'turn.completed',
                         'session.recovering', 'session.detached', 'session.stopped', 'session.crashed', 'session.failed')
          order by seq desc limit 1
        ), 0)
      order by payload->>'turnId', payload->>'requestId', seq desc
    ) latest where type = 'permission.requested'
  `.execute(db);
  return new Map(
    rows.map(({ turn_id, request_id, seq }) => [JSON.stringify([turn_id, request_id]), seq]),
  );
}
