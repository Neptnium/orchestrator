import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Persists the note turn and successor of a session continuation.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    create table session_continuations (
      source_id uuid primary key references sessions on delete cascade,
      id uuid not null unique,
      command_id uuid not null,
      start_seq integer not null,
      note text,
      ready_seq integer,
      successor_id uuid unique,
      status text not null check (status in ('writing', 'draft', 'starting', 'continued', 'failed')),
      error text
    )
  `.execute(db);
}

/**
 * Removes continuation drafts without deleting their sessions or event history.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await db.schema.dropTable('session_continuations').execute();
}
