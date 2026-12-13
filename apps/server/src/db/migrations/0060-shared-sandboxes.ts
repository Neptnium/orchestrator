import type { Kysely } from 'kysely';

/**
 * Keeps a durable record that a sandbox has hosted more than one session.
 * @param db - Migration database.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('sandboxes')
    .addColumn('has_shared_sessions', 'boolean', (column) => column.notNull().defaultTo(false))
    .addColumn('idle_access_session_id', 'uuid')
    .addColumn('wake_session_id', 'uuid')
    .execute();
  await db.schema
    .createTable('sandbox_workspace_branches')
    .addColumn('sandbox_id', 'uuid', (column) =>
      column.notNull().references('sandboxes.id').onDelete('cascade'),
    )
    .addColumn('branch', 'text', (column) => column.notNull())
    .addPrimaryKeyConstraint('sandbox_workspace_branches_pkey', ['sandbox_id', 'branch'])
    .execute();
}

/**
 * Removes the shared membership history marker.
 * @param db - Migration database.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('sandbox_workspace_branches').execute();
  await db.schema
    .alterTable('sandboxes')
    .dropColumn('has_shared_sessions')
    .dropColumn('idle_access_session_id')
    .dropColumn('wake_session_id')
    .execute();
}
