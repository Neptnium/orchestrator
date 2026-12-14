import { type Kysely, sql } from 'kysely';

/**
 * Persists the project charged for a sandbox, even if its session is replaced.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table sandboxes add column project_id uuid references projects(id) on delete set null`.execute(
    db,
  );
  await sql`
    update sandboxes b set project_id = attribution.project_id
    from (
      select distinct on (sandbox_id) sandbox_id, project_id
      from sessions
      where sandbox_id is not null and project_id is not null
      order by sandbox_id, created_at, id
    ) attribution
    where attribution.sandbox_id = b.id
  `.execute(db);
  await sql`create index sandboxes_project_idx on sandboxes (project_id)`.execute(db);
}

/**
 * Removes the sandbox's project attribution.
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table sandboxes drop column project_id`.execute(db);
}
