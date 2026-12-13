import { type Kysely, sql } from 'kysely';

/**
 * Persists SAML providers, flow bindings, assertion replay claims, and organization provisioning.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table users add column disabled_at timestamptz;
    create table saml_providers (
      id uuid primary key,
      slug text not null unique,
      display_name text not null,
      organization_id uuid references organizations(id) on delete cascade,
      issuer text not null,
      entry_point text not null,
      certificates text[] not null,
      allowed_domains text[] not null,
      email_attribute text not null,
      revision uuid not null
    );
    create table saml_identities (
      provider_id uuid not null references saml_providers(id) on delete cascade,
      subject text not null,
      user_id uuid not null references users(id) on delete cascade,
      email text,
      last_login_at timestamptz not null default now(),
      primary key (provider_id, subject),
      unique (user_id, provider_id)
    );
    create table saml_flows (
      state_hash text primary key,
      provider_id uuid not null references saml_providers(id) on delete cascade,
      provider_revision uuid not null,
      browser_hash text not null,
      request_id text not null,
      issued_at timestamptz not null default now(),
      expires_at timestamptz not null,
      callback_url text not null,
      redirect_path text not null
    );
    create index saml_flows_expiry on saml_flows(expires_at);
    create table saml_assertions (
      provider_id uuid not null references saml_providers(id) on delete cascade,
      assertion_hash text not null,
      expires_at timestamptz not null,
      primary key (provider_id, assertion_hash)
    );
    create index saml_assertions_expiry on saml_assertions(expires_at);

    create table scim_settings (
      organization_id uuid primary key references organizations(id) on delete cascade,
      credential_hash text,
      allowed_domains text[] not null default '{}',
      role_mappings jsonb not null default '[]'
    );
    create table scim_users (
      organization_id uuid not null references organizations(id) on delete cascade,
      user_id uuid not null unique references users(id) on delete cascade,
      external_id text,
      user_name text not null,
      display_name text,
      name jsonb,
      deleted boolean not null default false,
      primary key (organization_id, user_id)
    );
    create unique index scim_users_user_name on scim_users(organization_id, lower(user_name))
      where not deleted;
    create unique index scim_users_external_id on scim_users(organization_id, external_id)
      where not deleted;
    create table scim_groups (
      organization_id uuid not null references organizations(id) on delete cascade,
      id uuid not null,
      external_id text,
      display_name text not null,
      primary key (organization_id, id),
      unique (organization_id, display_name),
      unique (organization_id, external_id)
    );
    create table scim_group_members (
      organization_id uuid not null,
      group_id uuid not null,
      user_id uuid not null,
      primary key (organization_id, group_id, user_id),
      foreign key (organization_id, group_id) references scim_groups(organization_id, id) on delete cascade,
      foreign key (organization_id, user_id) references scim_users(organization_id, user_id) on delete cascade
    );
    create index scim_group_members_user on scim_group_members(organization_id, user_id);
  `.execute(db);
}

/**
 * Removes the integrations and their directory records. Refuses to remove active deprovisioning controls.
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    do $$
    begin
      if exists (select 1 from users where disabled_at is not null) then
        raise exception 'Disabled directory accounts must be resolved before rolling back provisioning';
      end if;
    end $$;
    drop table scim_group_members, scim_groups, scim_users, scim_settings;
    drop table saml_assertions, saml_flows, saml_identities, saml_providers;
    alter table users drop column disabled_at;
  `.execute(db);
}
