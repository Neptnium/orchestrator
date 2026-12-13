import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Adds project visibility and backfills grants for creators still in their organization.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    alter table projects
      add column visibility text not null default 'public' check (visibility in ('public', 'private')),
      add constraint projects_id_organization_key unique (id, organization_id);
    create table project_members (
      project_id uuid not null,
      organization_id uuid not null,
      user_id uuid not null,
      added_by uuid references users on delete set null,
      added_at timestamptz not null default now(),
      primary key (project_id, user_id),
      foreign key (project_id, organization_id)
        references projects (id, organization_id) on delete cascade,
      foreign key (organization_id, user_id)
        references organization_members (organization_id, user_id) on delete cascade
    );
    create index project_members_organization_user_idx on project_members (organization_id, user_id);
    insert into project_members (project_id, organization_id, user_id, added_by, added_at)
    select p.id, p.organization_id, p.owner_id, p.owner_id, p.created_at
    from projects p
    join organization_members m on m.organization_id = p.organization_id and m.user_id = p.owner_id;
    create function restore_creator_project_grants() returns trigger language plpgsql as $$
    begin
      insert into project_members (project_id, organization_id, user_id, added_by)
      select id, new.organization_id, new.user_id, null
      from projects where organization_id = new.organization_id and owner_id = new.user_id
      on conflict do nothing;
      return new;
    end;
    $$;
    create trigger restore_creator_project_grants after insert on organization_members
      for each row execute function restore_creator_project_grants();
    alter table usage_reports
      add column project_id uuid references projects on delete cascade,
      add column source_known boolean not null default true;
    update usage_reports as usage set project_id = sessions.project_id
    from sessions where sessions.id = usage.session_id;
    update usage_reports as usage set source_known = false
    where not exists (select 1 from sessions where sessions.id = usage.session_id);
    create index usage_reports_project_idx on usage_reports (project_id);
    alter table data_exports add column account_project_ids uuid[];
    alter table notifications drop constraint notifications_project_id_fkey,
      add constraint notifications_project_id_fkey
        foreign key (project_id) references projects on delete cascade;
  `.execute(db);
}

/**
 * Removes project visibility and selected members.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await sql`
    alter table notifications drop constraint notifications_project_id_fkey,
      add constraint notifications_project_id_fkey
        foreign key (project_id) references projects on delete set null;
    alter table usage_reports drop column source_known, drop column project_id;
    alter table data_exports drop column account_project_ids;
    drop trigger restore_creator_project_grants on organization_members;
    drop function restore_creator_project_grants();
    drop table project_members;
    alter table projects drop constraint projects_id_organization_key, drop column visibility;
  `.execute(db);
}
