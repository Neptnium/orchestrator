import type { Kysely } from 'kysely';

/**
 * Stores idle activity and the durable identity of sleep and wake attempts.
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
}

/**
 * Removes idle state columns.
 * @param db - Migration database.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('sandboxes')
    .dropColumn('idle_activity_at')
    .dropColumn('idle_browser_until')
    .dropColumn('idle_command_id')
    .dropColumn('wake_attempt_id')
    .execute();
}
