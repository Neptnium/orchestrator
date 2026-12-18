import { type Kysely, sql } from 'kysely';

/**
 * Stores worker reports beside the event log and records each durable delivery.
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table worker_reports (
      session_id uuid not null references sessions(id) on delete cascade,
      id uuid not null,
      seq integer not null check (seq > 0),
      state text not null check (state in ('checkpoint', 'needs_input', 'stuck', 'done', 'waiting', 'blocked')),
      note text check (char_length(note) <= 1000),
      pr_url text check (char_length(pr_url) <= 500),
      waiting_for_ms integer check (
        waiting_for_ms is null or (state = 'waiting' and waiting_for_ms between 60000 and 86400000)
      ),
      created_at timestamptz not null default clock_timestamp(),
      delivery_target_id uuid,
      delivered_at timestamptz,
      delivery_id uuid,
      primary key (session_id, id),
      unique (session_id, seq),
      check ((delivered_at is null) = (delivery_id is null))
    );
    create index worker_reports_pending
      on worker_reports (delivery_target_id, created_at)
      where delivery_target_id is not null and delivered_at is null;
  `.execute(db);
}

/**
 * Drops worker report storage.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('worker_reports').execute();
}
