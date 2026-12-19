import { type Kysely, sql } from 'kysely';

/**
 * Stores organization context documents (docs/context.md): the current
 * document, the projects of a selected scope, the last versions, and agent
 * reads (for the weekly usage count).
 *
 * @remarks
 * A version keeps its scope as a plain id array: a project deleted later
 * is dropped when the version is restored. Reads lose their session when
 * it is deleted and are pruned after eight days.
 *
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table context_documents (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations(id) on delete cascade,
      title text not null check (char_length(title) between 1 and 120),
      body text not null check (octet_length(body) between 1 and 51200),
      tags text[] not null default '{}' check (cardinality(tags) <= 10),
      scope_kind text not null check (scope_kind in ('all', 'projects')),
      always_include boolean not null default false,
      version integer not null default 1 check (version > 0),
      created_by uuid references users(id) on delete set null,
      updated_by uuid references users(id) on delete set null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      check (not always_include or octet_length(body) <= 4096)
    );
    create index context_documents_organization on context_documents (organization_id, updated_at desc);

    create table context_document_projects (
      document_id uuid not null references context_documents(id) on delete cascade,
      project_id uuid not null references projects(id) on delete cascade,
      primary key (document_id, project_id)
    );
    create index context_document_projects_project on context_document_projects (project_id);

    create table context_document_versions (
      document_id uuid not null references context_documents(id) on delete cascade,
      version integer not null check (version > 0),
      change text not null check (change in ('created', 'edited', 'restored')),
      restored_from integer,
      title text not null,
      body text not null,
      tags text[] not null,
      scope_kind text not null check (scope_kind in ('all', 'projects')),
      project_ids uuid[] not null default '{}',
      always_include boolean not null,
      changed_by uuid references users(id) on delete set null,
      changed_at timestamptz not null default now(),
      primary key (document_id, version)
    );

    create table context_document_reads (
      document_id uuid not null references context_documents(id) on delete cascade,
      session_id uuid references sessions(id) on delete set null,
      read_at timestamptz not null default now()
    );
    create index context_document_reads_document on context_document_reads (document_id, read_at);
    create index context_document_reads_session on context_document_reads (session_id)
      where session_id is not null;
  `.execute(db);
}

/**
 * Drops organization context storage.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('context_document_reads').execute();
  await db.schema.dropTable('context_document_versions').execute();
  await db.schema.dropTable('context_document_projects').execute();
  await db.schema.dropTable('context_documents').execute();
}
