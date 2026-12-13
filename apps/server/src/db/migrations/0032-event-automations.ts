import { type Kysely, sql } from 'kysely';

/**
 * Event-triggered automations (docs/protocol.md, "Automations", "Event
 * triggers").
 *
 * @remarks
 * - `automations`: a definition has a schedule (`cron` and `time_zone`) or
 *   an event trigger (`event_trigger`), never both; `recent_event_starts`
 *   keeps the starts of its event runs in the last hour, for the rate limit,
 *   whatever the history keeps.
 * - `automation_runs`: an event run keeps the event that started it, and the
 *   chain of automations whose runs led to it (loop prevention). Event runs
 *   may overlap, so the one-active-run index leaves them out.
 * - `automation_events`: the events the server observed, one row per
 *   project and event id: inserting one twice does nothing, so a
 *   redelivered webhook or a resync never offers it again. Two projects on
 *   one repository each get the events of a pull request both follow.
 *   `listeners` are the automations that listened when it was recorded:
 *   only they get it, not one created while its delivery was queued.
 * - `automation_event_deliveries`: one receipt per automation and event, so
 *   an event never starts an automation twice.
 * - `automation_sessions`: the chain of each session an automation run
 *   created, kept as long as the session; existing sessions get theirs from
 *   the run history.
 * - `pull_requests.checks_pending` and `ci_occurrence`: whether a check ran
 *   at the last reading (from every check, not the 200 stored) and the last
 *   completed CI result, so a rerun that finished between two readings is
 *   an event and a resync is not.
 * - `automation_review_states`: each review's last state per project and
 *   pull request, and how many times it requested changes: a request is
 *   named by that episode, so a session replacing a deleted one does not
 *   see it as new (GitLab gives no submission time for it).
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table automations
      alter column cron drop not null,
      alter column time_zone drop not null,
      add column event_trigger jsonb,
      add column recent_event_starts jsonb not null default '[]',
      add constraint automations_one_trigger check (
        (cron is null) = (time_zone is null) and (cron is null) <> (event_trigger is null)
      );
    create index automations_event_listeners
      on automations (project_id) where event_trigger is not null and enabled;

    alter table automation_runs
      add column event_id text,
      add column event jsonb,
      add column chain jsonb not null default '[]',
      add constraint automation_runs_event check ((trigger = 'event') = (event is not null));
    drop index automation_runs_active;
    create unique index automation_runs_active
      on automation_runs (automation_id)
      where status in ('starting', 'running') and trigger <> 'event';

    create table automation_events (
      project_id uuid not null references projects(id) on delete cascade,
      id text not null,
      kind text not null,
      chain jsonb not null default '[]',
      listeners jsonb not null,
      detail jsonb not null,
      created_at timestamptz not null default now(),
      primary key (project_id, id)
    );
    create index automation_events_created on automation_events (created_at);

    create table automation_event_deliveries (
      automation_id uuid not null references automations(id) on delete cascade,
      event_id text not null,
      created_at timestamptz not null default now(),
      primary key (automation_id, event_id)
    );
    create index automation_event_deliveries_created
      on automation_event_deliveries (created_at);

    alter table pull_requests
      add column checks_pending boolean,
      add column ci_occurrence text;

    create table automation_review_states (
      project_id uuid not null references projects(id) on delete cascade,
      scope text not null,
      review_id text not null,
      state text not null,
      episode integer not null,
      updated_at timestamptz not null default now(),
      primary key (project_id, scope, review_id)
    );
    create index automation_review_states_updated on automation_review_states (updated_at);

    create table automation_sessions (
      session_id uuid primary key references sessions(id) on delete cascade,
      automation_id uuid not null,
      run_id uuid not null,
      chain jsonb not null
    );
    insert into automation_sessions (session_id, automation_id, run_id, chain)
      select distinct on (session_id)
        session_id, automation_id, id, jsonb_build_array(automation_id)
      from automation_runs
      where session_id is not null
      order by session_id, position;
  `.execute(db);
}

/**
 * Removes event triggers: event automations and their runs are deleted.
 *
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table automation_review_states, automation_sessions, automation_event_deliveries,
      automation_events;
    alter table pull_requests drop column ci_occurrence, drop column checks_pending;
    delete from automations where event_trigger is not null;
    delete from automation_runs where trigger = 'event';
    drop index automation_runs_active;
    create unique index automation_runs_active
      on automation_runs (automation_id) where status in ('starting', 'running');
    alter table automation_runs
      drop constraint automation_runs_event,
      drop column chain,
      drop column event,
      drop column event_id;
    drop index automations_event_listeners;
    alter table automations
      drop constraint automations_one_trigger,
      drop column recent_event_starts,
      drop column event_trigger,
      alter column time_zone set not null,
      alter column cron set not null;
  `.execute(db);
}
