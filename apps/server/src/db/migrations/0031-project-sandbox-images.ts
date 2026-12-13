import { type Kysely, sql } from 'kysely';

/**
 * Stores the image selection of each sandbox, its build result, and project registry logins.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table sandboxes
    add column image_source jsonb,
    add column image_build_log jsonb`.execute(db);
  await sql`create table project_sandbox_registry_credentials (
    project_id uuid not null references projects(id) on delete cascade,
    registry text not null,
    value_encrypted bytea not null,
    key_id text not null,
    primary key (project_id, registry)
  )`.execute(db);
}

/**
 * Removes custom image snapshots, build results and registry logins.
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table project_sandbox_registry_credentials`.execute(db);
  await sql`alter table sandboxes
    drop column image_build_log,
    drop column image_source`.execute(db);
}
