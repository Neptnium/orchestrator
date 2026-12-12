import { type Kysely, sql } from 'kysely';

/**
 * Adds durable blob cleanup intents and digests for outputs retained only as previews.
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
  await db.schema
    .alterTable('session_events')
    .addColumn('discarded_output_digest', 'text')
    .execute();
}

/**
 * Removes the blob cleanup queue and digests for discarded output.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('session_events').dropColumn('discarded_output_digest').execute();
  await db.schema.dropTable('blob_deletions').execute();
}
