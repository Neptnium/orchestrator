import { sql, type Kysely } from 'kysely';

/**
 * Adds per-organization Markdown and the snapshot used by each started session.
 * @param db - Migration database.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  for (const table of ['organizations', 'sessions']) {
    await db.schema
      .alterTable(table)
      .addColumn('agent_instructions', 'text', (column) => column.notNull().defaultTo(''))
      .execute();
    await db.schema
      .alterTable(table)
      .addCheckConstraint(
        `${table}_agent_instructions_size`,
        sql`octet_length(agent_instructions) <= 65536`,
      )
      .execute();
  }
}

/**
 * Removes the stored agent instructions and session snapshots.
 * @param db - Migration database.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  for (const table of ['sessions', 'organizations']) {
    await db.schema.alterTable(table).dropColumn('agent_instructions').execute();
  }
}
