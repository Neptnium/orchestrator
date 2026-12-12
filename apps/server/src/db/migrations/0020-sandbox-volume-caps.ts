import { type Kysely, sql } from 'kysely';

/**
 * SEC-09: removes what a runner clock ahead of the server's planted before
 * ingest refused such events. A usage reading stamped in the future would
 * never be replaced by an honest one, so it is deleted (the next reading
 * recreates the row); a `last_activity_at` in the future becomes now. Uses
 * the default allowed skew of `ORCH_RUNNER_CLOCK_SKEW_SECONDS` (5 minutes).
 * The events themselves stay as stored: `session_events` is append-only.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    delete from usage_reports where reported_at > now() + interval '5 minutes'
  `.execute(db);
  await sql`
    update sessions set last_activity_at = now()
    where last_activity_at > now() + interval '5 minutes'
  `.execute(db);
}

/**
 * Nothing to undo: the deleted readings and the replaced times are not restored.
 * @param _db - Database to migrate back.
 */
export async function down(_db: Kysely<unknown>): Promise<void> {
  // Intentionally empty.
}
