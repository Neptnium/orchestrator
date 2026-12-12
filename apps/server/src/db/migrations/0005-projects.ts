import {
  type EventBody,
  foldSessionActivity,
  nextSessionActivity,
  type SessionStatus,
} from '@app/protocol';
import { type Kysely, sql } from 'kysely';

/**
 * Projects and session metadata: the `projects` table, and the session
 * columns for the project, role, title, branch, parent, pin, archive,
 * activity and last activity (the agent settings come from `0004-composer`).
 *
 * @remarks
 * Existing sessions stay valid: they belong to no project, are workers, and
 * get their activity from their own history (`foldSessionActivity`, then the
 * row's status, which may have been set without an event) and their last
 * activity from `updated_at` (what the API reported until now).
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table projects (
      id uuid primary key,
      owner_id uuid not null references users (id),
      name text not null,
      repo_url text not null,
      default_branch text not null,
      branch_prefix text not null,
      color text not null,
      initial text not null,
      settings jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      archived_at timestamptz
    );
    create index projects_owner_idx on projects (owner_id);

    alter table sessions
      add column project_id uuid references projects (id),
      add column role text not null default 'worker',
      add column title text,
      add column branch text,
      add column parent_session_id uuid references sessions (id) on delete set null,
      add column pinned_at timestamptz,
      add column archived_at timestamptz,
      add column activity text not null default 'starting',
      add column last_activity_at timestamptz;
    update sessions set last_activity_at = updated_at;
    alter table sessions
      alter column last_activity_at set default now(),
      alter column last_activity_at set not null;

    create index sessions_owner_project_created_idx
      on sessions (owner_id, project_id, created_at desc);
    create unique index sessions_project_branch_idx
      on sessions (project_id, branch) where branch is not null;
    create index sessions_parent_idx
      on sessions (parent_session_id) where parent_session_id is not null;
  `.execute(db);

  const sessions = await sql<{
    id: string;
    status: SessionStatus;
  }>`select id, status from sessions`.execute(db);
  for (const session of sessions.rows) {
    // Keep the payload fields read by the history fold.
    const events = await sql<EventBody>`
      select type,
        case when type in ('agent.error', 'turn.completed', 'permission.requested', 'permission.resolved')
          then payload else '{}'::jsonb end
          as payload
      from session_events
      where session_id = ${session.id}
      order by seq
    `.execute(db);
    const folded = foldSessionActivity(events.rows);
    const activity = nextSessionActivity(folded.activity, session.status, null);
    await sql`update sessions set activity = ${activity} where id = ${session.id}`.execute(db);
  }
}

/**
 * Removes the session metadata columns and the `projects` table.
 *
 * @param db - Database to migrate.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop index sessions_parent_idx;
    drop index sessions_project_branch_idx;
    drop index sessions_owner_project_created_idx;
    alter table sessions
      drop column project_id,
      drop column role,
      drop column title,
      drop column branch,
      drop column parent_session_id,
      drop column pinned_at,
      drop column archived_at,
      drop column activity,
      drop column last_activity_at;
    drop table projects;
  `.execute(db);
}
