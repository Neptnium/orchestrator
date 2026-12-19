import { type Kysely, sql } from 'kysely';

/**
 * Creates organization teams and team grant tables beside the user grant tables.
 * Separate tables preserve existing user-grant keys, uniqueness and delete behavior.
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table teams (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations(id) on delete cascade,
      name text not null check (char_length(name) between 1 and 120),
      created_by uuid references users(id) on delete set null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (id, organization_id)
    )
  `.execute(db);
  await sql`create unique index teams_organization_name on teams (organization_id, lower(name))`.execute(
    db,
  );
  await sql`
    create table team_members (
      team_id uuid not null,
      organization_id uuid not null,
      user_id uuid not null,
      added_by uuid references users(id) on delete set null,
      added_at timestamptz not null default now(),
      primary key (team_id, user_id),
      foreign key (team_id, organization_id) references teams(id, organization_id) on delete cascade,
      foreign key (organization_id, user_id)
        references organization_members(organization_id, user_id) on delete cascade
    )
  `.execute(db);
  await sql`create index team_members_organization_user on team_members (organization_id, user_id)`.execute(
    db,
  );
  await sql`
    create table project_team_grants (
      project_id uuid not null,
      team_id uuid not null,
      organization_id uuid not null,
      added_by uuid references users(id) on delete set null,
      added_at timestamptz not null default now(),
      primary key (project_id, team_id),
      foreign key (project_id, organization_id) references projects(id, organization_id) on delete cascade,
      foreign key (team_id, organization_id) references teams(id, organization_id) on delete cascade
    )
  `.execute(db);
  await sql`create index project_team_grants_team on project_team_grants (team_id)`.execute(db);
  await sql`
    create table session_team_grants (
      session_id uuid not null references sessions(id) on delete cascade,
      team_id uuid not null references teams(id) on delete cascade,
      access text not null check (access in ('watch', 'write')),
      added_by uuid references users(id) on delete set null,
      added_at timestamptz not null default now(),
      primary key (session_id, team_id)
    )
  `.execute(db);
  await sql`create index session_team_grants_team on session_team_grants (team_id)`.execute(db);
}

/**
 * Removes team access and the team directory.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('session_team_grants').execute();
  await db.schema.dropTable('project_team_grants').execute();
  await db.schema.dropTable('team_members').execute();
  await db.schema.dropTable('teams').execute();
}
