import { type Kysely, sql } from 'kysely';

/**
 * Adds project repositories and backfills each project's primary checkout.
 * @param db - Migration database.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table project_repositories (
      id uuid primary key,
      project_id uuid not null references projects(id) on delete cascade,
      connection_id uuid,
      repo_url text not null,
      full_name text not null,
      default_branch text not null,
      default_branch_auto boolean not null,
      folder_name text not null check (length(folder_name) <= 80 and
        folder_name ~ '^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9_-])?$'),
      is_primary boolean not null,
      created_at timestamptz not null default now()
    )
  `.execute(db);
  await sql`
    create unique index project_repositories_folder on project_repositories (project_id, lower(folder_name))
  `.execute(db);
  await sql`
    create unique index project_repositories_primary on project_repositories (project_id) where is_primary
  `.execute(db);
  await sql`
    with named as (
      select *, nullif(regexp_replace(regexp_replace(split_part(split_part(repo_url, '?', 1), '#', 1),
        '^https://[^/]+/?', '', 'i'), '/+$|[.]git/?$', ''), '') as repository_name
      from projects
    ), folders as (
      select *, regexp_replace(regexp_replace(regexp_replace(repository_name, '^.*/', ''),
        '[^A-Za-z0-9._-]+', '-', 'g'), '^[^A-Za-z0-9]+', '') as folder
      from named
    )
    insert into project_repositories (
      id, project_id, repo_url, full_name, default_branch, default_branch_auto, folder_name, is_primary
    )
    select gen_random_uuid(), id, repo_url, coalesce(repository_name, 'repository'),
      default_branch, default_branch_auto,
      coalesce(nullif(rtrim(left(folder, 80), '.'), ''), 'repository'), true
    from folders
  `.execute(db);
  await db.schema.alterTable('sessions').addColumn('repository_snapshot', 'jsonb').execute();
}

/**
 * Removes additional repositories and snapshots. The project's current primary remains.
 * @param db - Migration database.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('sessions').dropColumn('repository_snapshot').execute();
  await db.schema.dropTable('project_repositories').execute();
}
