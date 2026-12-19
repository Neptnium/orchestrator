import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Stores expiring presence per page and one composer lease per session.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    create table session_viewers (
      session_id uuid not null references sessions on delete cascade,
      user_id uuid not null references users on delete cascade,
      page_id uuid not null,
      expires_at timestamptz not null,
      primary key (session_id, user_id, page_id)
    );
    create index session_viewers_expiry on session_viewers (session_id, expires_at);
    create table session_composer_leases (
      session_id uuid primary key references sessions on delete cascade,
      user_id uuid not null references users on delete cascade,
      page_id uuid not null,
      expires_at timestamptz not null
    );
  `.execute(db);
}

/**
 * Removes presence and composer leases.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await sql`
    drop table session_composer_leases;
    drop table session_viewers;
  `.execute(db);
}
