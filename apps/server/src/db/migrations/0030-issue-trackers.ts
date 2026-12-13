import { sql, type Kysely } from 'kysely';

/**
 * Creates project tracker links and durable PR comment delivery state.
 *
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('project_issue_trackers')
    .addColumn('id', 'uuid', (column) => column.primaryKey())
    .addColumn('project_id', 'uuid', (column) =>
      column.notNull().unique().references('projects.id').onDelete('cascade'),
    )
    .addColumn('provider', 'text', (column) =>
      column.notNull().check(sql`provider in ('github', 'jira', 'linear')`),
    )
    .addColumn('scope', 'jsonb', (column) => column.notNull())
    .addColumn('sealed', 'bytea')
    .addColumn('key_id', 'text')
    .addCheckConstraint(
      'project_issue_trackers_credentials',
      sql`
      (provider = 'github' and sealed is null and key_id is null)
      or (provider <> 'github' and sealed is not null and key_id is not null)
    `,
    )
    .execute();
  await db.schema
    .createTable('session_issues')
    .addColumn('session_id', 'uuid', (column) =>
      column.primaryKey().references('sessions.id').onDelete('cascade'),
    )
    .addColumn('tracker_id', 'uuid', (column) =>
      column.notNull().references('project_issue_trackers.id').onDelete('cascade'),
    )
    .addColumn('issue_id', 'text', (column) => column.notNull())
    .addColumn('comment_id', 'text')
    .addColumn('delivered_status', 'text')
    .addColumn('next_delivery_at', 'timestamptz', (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .execute();
  await db.schema
    .createIndex('session_issues_tracker')
    .on('session_issues')
    .column('tracker_id')
    .execute();
}

/**
 * Removes tracker links and their delivery state.
 *
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('session_issues').execute();
  await db.schema.dropTable('project_issue_trackers').execute();
}
