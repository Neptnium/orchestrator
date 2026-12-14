import { type Kysely, sql } from 'kysely';

/**
 * Stores the owner avatar preference and lookup result for new and existing projects.
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('projects')
    .addColumn('repository_avatar', 'jsonb', (column) =>
      column.notNull().defaultTo(sql`'{"enabled":true}'::jsonb`),
    )
    .execute();
}

/**
 * Drops the repository avatar preference and cache.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('projects').dropColumn('repository_avatar').execute();
}
