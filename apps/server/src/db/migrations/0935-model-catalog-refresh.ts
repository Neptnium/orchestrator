import { type Kysely, sql } from 'kysely';

/**
 * Adds account refresh state, model arrival dates and probe sandbox reservations.
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table agent_account_model_catalogs
      add column added_models jsonb not null default '{}',
      add column probed_at timestamptz;
    alter table agent_logins
      add column model_probe boolean not null default false,
      add column probe_organization_id uuid references organizations(id) on delete set null;
    create table agent_account_catalog_refreshes (
      account_id uuid primary key references agent_accounts(id) on delete cascade,
      request_id uuid not null unique,
      user_id uuid not null references users(id) on delete cascade,
      organization_id uuid references organizations(id) on delete cascade,
      requested_at timestamptz not null default now(),
      finished_at timestamptz,
      failure text
    );
  `.execute(db);
}

/**
 * Removes refresh state, model arrival dates and probe reservations.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table agent_account_catalog_refreshes;
    alter table agent_logins drop column probe_organization_id, drop column model_probe;
    alter table agent_account_model_catalogs drop column added_models, drop column probed_at;
  `.execute(db);
}
