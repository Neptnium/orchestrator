import { type Kysely, sql } from 'kysely';

/**
 * Stores idle activity, tracks sleep and wake attempts, and indexes the sweep's history checks.
 * @param db - Migration database.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('sandboxes')
    .addColumn('idle_activity_at', 'timestamptz')
    .addColumn('idle_browser_until', 'timestamptz')
    .addColumn('idle_command_id', 'uuid')
    .addColumn('wake_attempt_id', 'uuid')
    .execute();
  await sql`
    create index runner_commands_idle_history_idx on runner_commands (sandbox_id, created_at);
    create index runner_commands_idle_detach_idx on runner_commands (sandbox_id)
      where kind = 'session.detach';
    create index session_events_idle_scripts_idx on session_events (session_id, seq)
      where type in (
        'script.started', 'script.finished', 'session.recovering', 'session.detached',
        'session.stopped', 'session.crashed', 'session.failed'
      );
  `.execute(db);
}

/**
 * Removes the sweep indexes and idle state columns.
 * @param db - Migration database.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop index session_events_idle_scripts_idx;
    drop index runner_commands_idle_detach_idx;
    drop index runner_commands_idle_history_idx;
  `.execute(db);
  await db.schema
    .alterTable('sandboxes')
    .dropColumn('idle_activity_at')
    .dropColumn('idle_browser_until')
    .dropColumn('idle_command_id')
    .dropColumn('wake_attempt_id')
    .execute();
}
