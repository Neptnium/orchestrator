import { sql } from 'kysely';
import type { Db } from '../db/database.js';

/**
 * Minimum time between two prunes of expired `login_attempts` rows by one
 * server process.
 *
 * @remarks
 * The prune is housekeeping only: `consumeAuthAttempt` restarts an
 * expired window itself, so a stale row never blocks or admits a request.
 * Pruning at most once per interval keeps unauthenticated hot paths (public
 * artifact publication reads) from issuing a `DELETE` on this shared table
 * for every request.
 */
export const AUTH_ATTEMPT_PRUNE_INTERVAL_MS = 60_000;

// Per database handle, so separate servers in one test process keep separate
// schedules. Losing it on restart only delays the next prune by one interval.
const nextPrune = new WeakMap<Db, number>();

/**
 * Deletes every expired quota row now and schedules the next periodic prune
 * one interval later.
 *
 * @param db - Database.
 * @param now - Current time in milliseconds (injectable for tests).
 * @returns The number of deleted rows.
 */
export async function pruneExpiredAuthAttempts(db: Db, now = Date.now()): Promise<number> {
  nextPrune.set(db, now + AUTH_ATTEMPT_PRUNE_INTERVAL_MS);
  const result = await db
    .deleteFrom('login_attempts')
    .where('expires_at', '<=', sql<Date>`statement_timestamp()`)
    .executeTakeFirst();
  return Number(result.numDeletedRows);
}

/**
 * Prunes expired quota rows when this process has not pruned them for
 * {@link AUTH_ATTEMPT_PRUNE_INTERVAL_MS}; otherwise does nothing.
 *
 * @remarks
 * The first call for a database handle only starts the schedule, so a
 * restarted fleet does not prune in a burst. The schedule moves before the
 * `DELETE` runs: concurrent callers in the same process prune once.
 *
 * @param db - Database.
 * @param now - Current time in milliseconds (injectable for tests).
 * @returns A promise that resolves once a due prune has finished.
 */
export async function pruneExpiredAuthAttemptsWhenDue(db: Db, now = Date.now()): Promise<void> {
  const due = nextPrune.get(db);
  if (due === undefined) {
    nextPrune.set(db, now + AUTH_ATTEMPT_PRUNE_INTERVAL_MS);
    return;
  }
  if (now < due) return;
  await pruneExpiredAuthAttempts(db, now);
}
