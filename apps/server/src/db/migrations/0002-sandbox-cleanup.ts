import { type Kysely, sql } from 'kysely';

/**
 * Persists failed sandbox cleanup and indexes detach command lookups by session.
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table sandboxes add column cleanup_pending boolean not null default false`.execute(
    db,
  );
  await sql`update sandboxes set cleanup_pending = true where status = 'failed'`.execute(db);
  await sql`create index sandboxes_cleanup_pending_idx on sandboxes (id) where cleanup_pending`.execute(
    db,
  );
  await sql`create index runner_commands_session_id_idx on runner_commands (session_id)`.execute(
    db,
  );
}

/**
 * Removes the cleanup marker and both indexes.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index runner_commands_session_id_idx`.execute(db);
  await sql`alter table sandboxes drop column cleanup_pending`.execute(db);
}
