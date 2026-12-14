import type { Kysely } from 'kysely';

/**
 * Stores the optional email reported by a successful CLI sign-in.
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('agent_accounts').addColumn('email', 'varchar(320)').execute();
}

/**
 * Drops the optional sign-in email.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('agent_accounts').dropColumn('email').execute();
}
