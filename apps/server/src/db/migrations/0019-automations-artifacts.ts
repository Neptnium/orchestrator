import { type Kysely, sql } from 'kysely';

/**
 * Stores project automations, their run history, and session artifacts.
 * @param db - Migration database.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table automations (
      id uuid primary key,
      project_id uuid not null references projects(id) on delete cascade,
      name text not null,
      cron text not null,
      time_zone text not null,
      prompt text not null,
      agent jsonb not null,
      enabled boolean not null,
      last_admitted_start_at timestamptz,
      last_admitted_trigger text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create index automations_project on automations (project_id);

    create table automation_runs (
      id uuid primary key,
      automation_id uuid not null references automations(id) on delete cascade,
      position bigint generated always as identity,
      trigger text not null,
      scheduled_for timestamptz not null,
      started_at timestamptz not null,
      session_id uuid references sessions(id) on delete set null,
      prompt_command_id uuid,
      status text not null,
      reason text,
      message text,
      finished_at timestamptz
    );
    create table automation_firings (
      automation_id uuid not null references automations(id) on delete cascade,
      scheduled_for timestamptz not null,
      primary key (automation_id, scheduled_for)
    );
    create unique index automation_runs_active
      on automation_runs (automation_id) where status in ('starting', 'running');
    create index automation_runs_session
      on automation_runs (session_id) where session_id is not null;
    create index automation_runs_history
      on automation_runs (automation_id, position desc);

    create table artifacts (
      id uuid primary key,
      session_id uuid not null references sessions(id) on delete cascade,
      request_id uuid not null,
      name text not null,
      media_type text not null,
      size integer not null,
      sha256 text not null,
      created_at timestamptz not null default now(),
      deleted_at timestamptz,
      unique (session_id, request_id)
    );
    create index artifacts_session_history
      on artifacts (session_id, created_at desc, id desc) where deleted_at is null;
  `.execute(db);
}

/**
 * Removes artifact metadata and automation definitions and history.
 * @param db - Migration database.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table artifacts, automation_runs, automation_firings, automations`.execute(db);
}
