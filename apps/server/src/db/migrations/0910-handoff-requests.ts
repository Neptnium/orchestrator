import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Stores teammate invitations and their pause and credential confirmation barriers.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    create table session_handoff_requests (
      id uuid primary key,
      session_id uuid not null references sessions on delete cascade,
      requested_by uuid not null,
      from_user_id uuid not null,
      to_user_id uuid not null,
      note text,
      state text not null check (state in ('pending', 'accepted', 'declined', 'cancelled', 'expired')),
      pause_command_id uuid not null,
      resolution_command_id uuid,
      rotation_generation integer,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null,
      resolved_at timestamptz,
      paused_at timestamptz,
      ready_at timestamptz,
      closed_at timestamptz,
      check (from_user_id <> to_user_id)
    );
    create unique index session_handoff_requests_open on session_handoff_requests (session_id)
      where ready_at is null and closed_at is null;
  `.execute(db);
}

/**
 * Removes teammate handoff requests.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await db.schema.dropTable('session_handoff_requests').execute();
}
