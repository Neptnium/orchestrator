import type { Kysely } from 'kysely';

/**
 * Adds the fetch time for newly reported account model catalogs.
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('agent_account_model_catalogs')
    .addColumn('fetched_at', 'timestamptz')
    .execute();
}

/**
 * Drops the fetch time column.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('agent_account_model_catalogs').dropColumn('fetched_at').execute();
}
