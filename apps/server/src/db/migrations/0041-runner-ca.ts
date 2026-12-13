import { type Kysely, sql } from 'kysely';

/**
 * Stores the installation's runner CA certificate and sealed signing key.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table runner_ca (
      singleton boolean primary key default true check (singleton),
      certificate text not null,
      sealed bytea not null,
      key_id text not null
    )
  `.execute(db);
}

/**
 * Removes the stored CA. Runners pinned to it must be replaced if TLS is enabled again.
 *
 * @param db - Database to migrate.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table runner_ca`.execute(db);
}
