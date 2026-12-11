import { type Kysely, sql } from 'kysely';

/**
 * Adds the shared login rate-limit buckets.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table login_attempts (
      bucket text primary key,
      attempts integer not null,
      expires_at timestamptz not null
    )
  `.execute(db);
  await sql`create index login_attempts_expires_at_idx on login_attempts (expires_at)`.execute(db);
}

/**
 * Removes the login rate-limit buckets.
 * @param db - Database to migrate.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table login_attempts`.execute(db);
}
