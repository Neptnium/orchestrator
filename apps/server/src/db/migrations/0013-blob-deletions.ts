import { type Kysely, sql } from 'kysely';

/**
 * Adds durable intents to delete blob prefixes, independent of session lifetime.
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('blob_deletions')
    .addColumn('prefix', 'text', (column) => column.primaryKey())
    .addColumn('retry_at', 'timestamptz', (column) => column.notNull().defaultTo(sql`now()`))
    .execute();
  await db.schema
    .createIndex('blob_deletions_retry')
    .on('blob_deletions')
    .column('retry_at')
    .execute();
}

/**
 * Removes the blob cleanup queue.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('blob_deletions').execute();
}
