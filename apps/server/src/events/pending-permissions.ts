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
  const { rows } = await sql<{ turn_id: string; request_id: string }>`
    select turn_id, request_id from (
      select distinct on (payload->>'turnId', payload->>'requestId')
        payload->>'turnId' as turn_id, payload->>'requestId' as request_id, type
      from session_events
      where session_id = ${sessionId} and seq <= ${through}
        and type in ('permission.requested', 'permission.resolved')
        and seq > coalesce((
          select seq from session_events
          where session_id = ${sessionId} and seq <= ${through}
            and type in ('session.created', 'session.ready', 'turn.started', 'turn.completed',
                         'session.detached', 'session.stopped', 'session.crashed', 'session.failed')
          order by seq desc limit 1
        ), 0)
      order by payload->>'turnId', payload->>'requestId', seq desc
    ) latest where type = 'permission.requested'
  `.execute(db);
  return new Set(rows.map(({ turn_id, request_id }) => JSON.stringify([turn_id, request_id])));
}
