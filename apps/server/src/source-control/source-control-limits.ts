import { ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID } from '@app/protocol';
import { sql } from 'kysely';
import type { DbOrTx, Tx } from '../db/database.js';

/**
 * Key of the advisory lock every provider takes before it counts the
 * connections and stores a new one, so `MAX_SOURCE_CONTROL_CONNECTIONS`
 * (and one GitLab connection per base URL) holds across providers and
 * server instances.
 */
export const SOURCE_CONTROL_CONNECTIONS_LOCK = 'orch.source_control.connections';

/**
 * Takes the lock of {@link SOURCE_CONTROL_CONNECTIONS_LOCK} until the end of
 * the transaction.
 *
 * @param tx - Open transaction.
 */
export async function lockSourceControlConnections(tx: Tx): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${SOURCE_CONTROL_CONNECTIONS_LOCK}, 0))`.execute(
    tx,
  );
}

/**
 * Counts the stored connections in use (not removed). The environment's App
 * is not counted, whether it is served from the variables or was imported
 * as a stored connection (its row keeps the fixed id): an installation at
 * the limit beside it keeps the room it had.
 *
 * @param db - Connection or transaction; take the lock first to act on it.
 * @returns How many there are.
 */
export async function countActiveConnections(db: DbOrTx): Promise<number> {
  const row = await db
    .selectFrom('source_control_connections')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('removed_at', 'is', null)
    .where('id', '!=', ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID)
    .executeTakeFirstOrThrow();
  return Number(row.count);
}
