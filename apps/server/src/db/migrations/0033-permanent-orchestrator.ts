import { type Kysely, sql } from 'kysely';

/**
 * Keeps one current conversation per project and person, regardless of sandbox
 * status. Keep the existing live conversation if there is one, otherwise the
 * newest unarchived conversation. Older conversations keep their event logs.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    update sessions set archived_at = now(), updated_at = now()
    where id in (
      select id from (
        select id, row_number() over (
          partition by project_id, owner_id
          order by (status in ('stopped', 'crashed', 'failed')), created_at desc, id desc
        ) as position
        from sessions
        where role = 'orchestrator' and project_id is not null and archived_at is null
      ) conversations
      where position > 1
    );
    drop index sessions_project_orchestrator_idx;
    create unique index sessions_project_orchestrator_idx
      on sessions (project_id, owner_id)
      where role = 'orchestrator' and project_id is not null and archived_at is null;
    alter table sandboxes add column workspace_retirement_requested boolean not null default false;
    create index sandboxes_workspace_retirement_idx on sandboxes (id)
      where workspace_retirement_requested;
  `.execute(db);
}

/**
 * Restores the live-only uniqueness rule. Archived conversations stay archived.
 *
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table sandboxes drop column workspace_retirement_requested;
    drop index sessions_project_orchestrator_idx;
    create unique index sessions_project_orchestrator_idx
      on sessions (project_id, owner_id)
      where role = 'orchestrator' and archived_at is null
        and status not in ('stopped', 'crashed', 'failed');
  `.execute(db);
}
