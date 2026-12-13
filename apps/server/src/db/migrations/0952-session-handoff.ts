import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Persists continuation drafts and the Codex credential history used for handoff.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    -- Existing sessions may have used device login. For new sessions, null
    -- means the runner has yet to ask for its credential.
    alter table sessions add column codex_gateway_only boolean default false;
    alter table sessions alter column codex_gateway_only drop default;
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
 * Removes handoff metadata while preserving sessions and their event history.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await db.schema.dropTable('session_continuations').execute();
  await db.schema.alterTable('sessions').dropColumn('codex_gateway_only').execute();
}
