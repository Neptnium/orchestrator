import { type Kysely, sql } from 'kysely';

/**
 * Stores project memory entries, each project's memory setting and each
 * organization's memory ceiling (docs/memory.md).
 *
 * @remarks
 * Settings live in their own tables, not in `projects.settings`: a project
 * or organization without a row uses the defaults (`off`, ceiling `auto`).
 * An entry's author and source session survive as null when the account or
 * session is deleted; the entries go with their project.
 *
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table project_memory_entries (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references projects(id) on delete cascade,
      text text not null check (char_length(text) between 1 and 2000),
      kind text not null check (kind in ('convention', 'command', 'pitfall', 'decision', 'other')),
      status text not null check (status in ('active', 'proposed', 'archived')),
      pinned boolean not null default false,
      author_kind text not null check (author_kind in ('agent', 'person')),
      author_user_id uuid references users(id) on delete set null,
      source_session_id uuid references sessions(id) on delete set null,
      request_id uuid,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      last_used_at timestamptz,
      check (not (pinned and status = 'archived')),
      check (author_kind = 'person' or request_id is not null)
    );
    create unique index project_memory_entries_request
      on project_memory_entries (source_session_id, request_id)
      where request_id is not null;
    create index project_memory_entries_project
      on project_memory_entries (project_id, status, last_used_at desc nulls last);
    create index project_memory_entries_session_writes
      on project_memory_entries (source_session_id, created_at)
      where author_kind = 'agent';

    create table project_memory_settings (
      project_id uuid primary key references projects(id) on delete cascade,
      mode text not null check (mode in ('off', 'review', 'auto')),
      updated_at timestamptz not null default now()
    );

    create table organization_memory_policies (
      organization_id uuid primary key references organizations(id) on delete cascade,
      ceiling text not null check (ceiling in ('off', 'review', 'auto')),
      updated_at timestamptz not null default now()
    );
  `.execute(db);
}

/**
 * Drops project memory storage.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('organization_memory_policies').execute();
  await db.schema.dropTable('project_memory_settings').execute();
  await db.schema.dropTable('project_memory_entries').execute();
}
