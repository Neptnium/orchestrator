import { randomUUID } from 'node:crypto';
import {
  DEFAULT_ORGANIZATION_NAME,
  DEFAULT_ORGANIZATION_SLUG,
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
} from '@app/protocol';
import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Adds organizations and moves the existing instance into its default organization.
 *
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    create table organizations (
      id uuid primary key,
      name text not null,
      slug text not null unique,
      is_default boolean not null default false,
      created_at timestamptz not null default now()
    );
    create unique index organizations_default_idx on organizations (is_default) where is_default;
    create table organization_members (
      organization_id uuid not null references organizations on delete cascade,
      user_id uuid not null references users on delete cascade,
      role text not null check (role in ('owner', 'admin', 'member', 'viewer')),
      created_at timestamptz not null default now(),
      primary key (organization_id, user_id)
    );
    create index organization_members_user_idx on organization_members (user_id, created_at, organization_id);
    create table organization_invitations (
      id uuid primary key,
      organization_id uuid not null references organizations on delete cascade,
      email text not null,
      role text not null check (role in ('owner', 'admin', 'member', 'viewer')),
      token_hash text not null unique,
      invited_by uuid references users on delete set null,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null,
      accepted_at timestamptz,
      accepted_by uuid references users on delete set null,
      revoked_at timestamptz
    );
    create index organization_invitations_org_idx on organization_invitations (organization_id, created_at desc);
    alter table users
      add column instance_admin boolean not null default false,
      add column current_organization_id uuid references organizations on delete set null;
    alter table projects add column organization_id uuid references organizations on delete restrict;

    alter table source_control_connections add column authorization_revision uuid;
    create table repository_grants (
      id uuid primary key,
      organization_id uuid not null references organizations on delete cascade,
      connection_id uuid not null,
      stored_connection_id uuid generated always as (
        nullif(connection_id, ${sql.lit(ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID)}::uuid)
      ) stored references source_control_connections on delete cascade,
      connection_identity text not null,
      pattern text not null,
      created_by uuid references users on delete set null,
      created_at timestamptz not null default now(),
      unique (organization_id, connection_id, pattern)
    );
    create index repository_grants_connection_idx on repository_grants (connection_id);
    alter table git_credential_issuances
      add column organization_id uuid,
      add column canonical_repository text;
    create index git_credential_issuances_grant_scope_idx
      on git_credential_issuances (organization_id, connection_id);
    create table repository_grant_migration (
      project_id uuid primary key references projects on delete cascade,
      candidates jsonb
    );

    update users set instance_admin = true
    where id = (select id from users order by created_at, id limit 1);
  `.execute(db);

  const id = randomUUID();
  await sql`
    insert into organizations (id, name, slug, is_default)
    select ${id}, ${DEFAULT_ORGANIZATION_NAME}, ${DEFAULT_ORGANIZATION_SLUG}, true
    where exists (select 1 from users);
  `.execute(db);
  await sql`
    insert into organization_members (organization_id, user_id, role)
    select ${id}, id, case when instance_admin then 'owner' else 'member' end from users
  `.execute(db);
  await sql`update users set current_organization_id = ${id}`.execute(db);
  await sql`update projects set organization_id = ${id}`.execute(db);
  await sql`
    alter table projects alter column organization_id set not null;
    alter table automations add column created_by uuid references users on delete restrict;
    update automations set created_by = projects.owner_id from projects where automations.project_id = projects.id;
    alter table automations alter column created_by set not null;
    alter table automation_runs add column run_as uuid references users on delete set null;
    create index projects_organization_idx on projects (organization_id);
    insert into repository_grant_migration (project_id) select id from projects;
    update git_credential_issuances as issuance
      set organization_id = project.organization_id
      from projects as project where issuance.project_id = project.id;
  `.execute(db);
}

/**
 * Removes organization data while retaining the original project and session creators.
 *
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await sql`
    alter table automation_runs drop column run_as;
    alter table automations drop column created_by;
    drop table repository_grant_migration;
    alter table git_credential_issuances drop column canonical_repository, drop column organization_id;
    drop table repository_grants;
    alter table source_control_connections drop column authorization_revision;
    alter table projects drop column organization_id;
    alter table users drop column current_organization_id, drop column instance_admin;
    drop table organization_invitations;
    drop table organization_members;
    drop table organizations;
  `.execute(db);
}
