import { type Kysely, sql } from 'kysely';

/**
 * The orchestrator agent of a project: one live orchestrator session per
 * project and owner, the stored answers of its tool requests, and how far
 * the waiting-worker link has read each worker's log.
 *
 * @remarks
 * - `sessions_project_orchestrator_idx` is what "one per project" means: a
 *   unique index over the sessions with the `orchestrator` role that have
 *   not ended and are not archived. Until now nothing refused a second one,
 *   so the newest of each project and owner is kept and the older ones are
 *   archived first. Archiving does not stop them: they stay ordinary
 *   sessions of the project.
 * - `orchestrator_requests` holds the answer of each tool request that
 *   changed something, by asking session and request id, so a repeated
 *   request gets the same answer and acts once.
 * - `orchestrator_worker_cursors` holds, per worker that has a parent, the
 *   seq up to which its log was folded and the status and activity there.
 * - Existing sessions have unknown redaction provenance and keep a false
 *   guarantee. New sessions start with null until their first runner hello.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    update sessions set archived_at = now(), updated_at = now()
    where id in (
      select id from (
        select id, row_number() over (
          partition by project_id, owner_id order by created_at desc, id desc
        ) as position
        from sessions
        where role = 'orchestrator' and project_id is not null and archived_at is null
          and status not in ('stopped', 'crashed', 'failed')
      ) live
      where position > 1
    );
    create unique index sessions_project_orchestrator_idx
      on sessions (project_id, owner_id)
      where role = 'orchestrator' and archived_at is null
        and status not in ('stopped', 'crashed', 'failed');

    alter table sessions
      add column orchestrator_initial_prompt_id uuid,
      add column runner_stream_redacted boolean default false;
    alter table sessions alter column runner_stream_redacted drop default;

    create table orchestrator_requests (
      session_id uuid not null references sessions (id) on delete cascade,
      request_id uuid not null,
      op text not null,
      request_digest text not null,
      result jsonb not null,
      created_at timestamptz not null default now(),
      primary key (session_id, request_id)
    );

    create table orchestrator_worker_cursors (
      worker_session_id uuid primary key references sessions (id) on delete cascade,
      checked_seq integer not null,
      status text not null,
      activity text not null
    );
  `.execute(db);
}

/**
 * Removes the orchestrator tables, columns and unique index. Sessions archived by
 * {@link up} stay archived.
 *
 * @param db - Database to migrate.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table orchestrator_worker_cursors;
    drop table orchestrator_requests;
    drop index sessions_project_orchestrator_idx;
    alter table sessions drop column orchestrator_initial_prompt_id, drop column runner_stream_redacted;
  `.execute(db);
}
