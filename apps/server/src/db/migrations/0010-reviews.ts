import { SESSION_AUTOMATION_OFF } from '@app/protocol';
import { type Kysely, sql } from 'kysely';

/**
 * Creates review history and persists session automation toggles.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('sessions')
    .addColumn('automation', 'jsonb', (column) =>
      column.notNull().defaultTo(JSON.stringify(SESSION_AUTOMATION_OFF)),
    )
    .execute();
  await sql`
    create table review_runs (
      id uuid primary key,
      session_id uuid not null references sessions (id) on delete cascade,
      reviewer_session_id uuid unique references sessions (id) on delete set null,
      pull_request_number integer not null check (pull_request_number > 0),
      pull_request_title text not null,
      head_commit text not null,
      agent jsonb not null,
      trigger text not null check (trigger in ('manual', 'rerun', 'auto')),
      status text not null check (status in ('requested', 'running', 'completed', 'cancelled', 'failed')),
      verdict text check (verdict in ('approved', 'changes_requested')),
      summary text,
      comments jsonb not null default '[]'::jsonb,
      delivery_command_id uuid,
      delivered_at timestamptz,
      reason text,
      requested_at timestamptz not null default clock_timestamp(),
      started_at timestamptz,
      ended_at timestamptz,
      archived_at timestamptz,
      prompt_command_id uuid,
      turn_id text,
      effects_at timestamptz,
      check ((status = 'completed' and verdict is not null and summary is not null)
        or (status <> 'completed' and verdict is null and summary is null and comments = '[]'::jsonb)),
      check ((delivery_command_id is null) = (delivered_at is null))
    );
    create unique index review_runs_one_active_worker_idx
      on review_runs (session_id) where status in ('requested', 'running');
    create index review_runs_worker_history_idx
      on review_runs (session_id, requested_at desc, id desc);
    create index review_runs_pending_effects_idx
      on review_runs (requested_at, id) where effects_at is null;
  `.execute(db);
}

/**
 * Removes review history and the session automation toggles.
 * @param db - Database to migrate.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table review_runs;
    alter table sessions drop column automation;
  `.execute(db);
}
