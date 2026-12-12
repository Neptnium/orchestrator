import { type Kysely, sql } from 'kysely';

/**
 * Adds the first-run setup token: at most one row, holding only the SHA-256
 * of the token printed in the server logs and its expiry.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table setup_tokens (
      id smallint primary key default 1 check (id = 1),
      token_hash text not null,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null
    )
  `.execute(db);
}

/**
 * Removes the first-run setup token.
 * @param db - Database to migrate.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table setup_tokens`.execute(db);
}
