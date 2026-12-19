import { type Kysely, sql } from 'kysely';

/**
 * Adds personal sidebar pins after the worker-report and team migrations.
 *
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table user_pins (
      user_id uuid not null references users on delete cascade,
      organization_id uuid not null references organizations on delete cascade,
      project_id uuid references projects on delete cascade,
      session_id uuid references sessions on delete cascade,
      kind text generated always as (
        case when project_id is not null then 'project' else 'session' end
      ) stored,
      resource_id uuid generated always as (coalesce(project_id, session_id)) stored,
      pinned_at timestamptz not null default now(),
      position integer check (position >= 0),
      check (num_nonnulls(project_id, session_id) = 1),
      primary key (user_id, kind, resource_id)
    );
    create index user_pins_owner_idx on user_pins (user_id, organization_id);
    create index user_pins_project_idx on user_pins (project_id) where project_id is not null;
    create index user_pins_session_idx on user_pins (session_id) where session_id is not null;

    insert into user_pins (user_id, organization_id, session_id, pinned_at)
    select sessions.owner_id, coalesce(projects.organization_id, users.current_organization_id),
      sessions.id, sessions.pinned_at
    from sessions
    join users on users.id = sessions.owner_id
    left join projects on projects.id = sessions.project_id
    where sessions.pinned_at is not null;
  `.execute(db);
}

/**
 * Drops personal sidebar pins.
 *
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table user_pins`.execute(db);
}
