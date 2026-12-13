import { type Kysely, sql } from 'kysely';

/**
 * Gives existing account IDs organization scope and adds account grants,
 * member defaults, session selection and usage attribution.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table organizations add column allow_sandbox_account_sharing boolean not null default false;
    alter table agent_accounts
      add column organization_id uuid references organizations(id) on delete cascade,
      add column available_to_all boolean not null default false,
      alter column user_id drop not null;
    update agent_accounts a set organization_id = (
      select m.organization_id
      from organization_members m join users u on u.id = m.user_id
      where m.user_id = a.user_id
      order by (m.organization_id = u.current_organization_id) desc nulls last, m.created_at, m.organization_id
      limit 1
    );
    alter table agent_accounts
      add constraint agent_account_has_owner check (user_id is not null or organization_id is not null),
      add constraint agent_account_everyone check (not available_to_all or user_id is null);
    drop index agent_accounts_one_cli_login;
    create index agent_accounts_organization on agent_accounts (organization_id, agent) where not removing;
    create table agent_account_grants (
      account_id uuid not null references agent_accounts(id) on delete cascade,
      organization_id uuid not null,
      user_id uuid not null,
      foreign key (organization_id, user_id)
        references organization_members(organization_id, user_id) on delete cascade,
      primary key (account_id, user_id)
    );
    create table agent_account_defaults (
      user_id uuid not null references users(id) on delete cascade,
      agent text not null,
      account_id uuid not null references agent_accounts(id) on delete cascade,
      primary key (user_id, agent)
    );
    insert into agent_account_defaults (user_id, agent, account_id)
      select distinct on (user_id, agent) user_id, agent, id
      from agent_accounts where not removing
      order by user_id, agent, is_default desc, (kind <> 'cli_login' or signed_in) desc, created_at, id;
    drop index agent_accounts_one_default;
    alter table agent_accounts drop column is_default;
    alter table sessions
      add column agent_account_organization_id uuid references organizations(id) on delete set null,
      add column agent_account_id uuid,
      add column agent_account_selected_by uuid,
      add column agent_account_selection_seq integer not null default 0;
    update sessions s set agent_account_organization_id =
      coalesce((select p.organization_id from projects p where p.id = s.project_id), u.current_organization_id)
      from users u where s.owner_id = u.id;
    update sessions s
      set agent_account_selected_by = s.owner_id, agent_account_id = coalesce(
        (select b.agent_home_account_id from sandboxes b where b.id = s.sandbox_id),
        (select d.account_id from agent_account_defaults d where d.user_id = s.owner_id and d.agent = s.driver)
      );
    create index sessions_agent_account on sessions (agent_account_id) where agent_account_id is not null;
    create table agent_account_deliveries (
      sandbox_id uuid not null references sandboxes(id) on delete cascade,
      session_id uuid not null references sessions(id) on delete cascade,
      account_id uuid not null,
      generation integer not null,
      revoked boolean not null default false,
      primary key (session_id, sandbox_id, account_id, generation)
    );
    insert into agent_account_deliveries (sandbox_id, session_id, account_id, generation)
      select b.id, s.id, a.id, b.generation
      from sandboxes b join sessions s on s.sandbox_id = b.id
      join agent_accounts a on a.id = coalesce(b.agent_home_account_id, s.agent_account_id)
      where a.kind <> 'api_key' and b.status in ('starting', 'running', 'stopping');
    create index agent_account_deliveries_account on agent_account_deliveries (account_id);
    alter table usage_reports
      add column account_id uuid,
      drop constraint usage_reports_user_id_driver_account_label_key,
      add unique nulls not distinct (user_id, driver, account_id, account_label);
    update usage_reports r set account_id = s.agent_account_id from sessions s where s.id = r.session_id;
    create index usage_reports_account on usage_reports (account_id, user_id) where account_id is not null;
    create table agent_account_turn_usage (
      session_id uuid not null,
      seq bigint not null,
      account_id uuid not null,
      user_id uuid not null,
      input_tokens bigint,
      output_tokens bigint,
      primary key (session_id, seq)
    );
    create index agent_account_turn_usage_account on agent_account_turn_usage (account_id, user_id);
    create table agent_account_model_catalogs (
      account_id uuid primary key references agent_accounts(id) on delete cascade,
      models jsonb not null
    );
    insert into agent_account_model_catalogs (account_id, models)
      select d.account_id, c.models
      from driver_model_catalogs c join agent_account_defaults d
        on d.user_id = c.user_id and d.agent = c.driver;
  `.execute(db);
}

/**
 * Restores the personal account schema and removes account-sharing metadata.
 *
 * @remarks
 * The former owner and CLI sign-in constraints reject a rollback that would
 * require deleting organization accounts or additional CLI login accounts.
 *
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table agent_accounts alter column user_id set not null;
    create unique index agent_accounts_one_cli_login
      on agent_accounts (user_id, agent) where kind = 'cli_login' and not removing;
    alter table agent_accounts add column is_default boolean not null default false;
    update agent_accounts a set is_default = true
      from agent_account_defaults d
      where a.id = d.account_id and a.user_id = d.user_id and a.agent = d.agent and not a.removing;
    create unique index agent_accounts_one_default
      on agent_accounts (user_id, agent) where is_default;
    alter table agent_accounts add constraint agent_accounts_default_active check (not (is_default and removing));

    drop table agent_account_model_catalogs;
    drop table agent_account_turn_usage;
    drop table agent_account_deliveries;
    drop table agent_account_defaults;
    drop table agent_account_grants;
    alter table sessions
      drop column agent_account_organization_id,
      drop column agent_account_id,
      drop column agent_account_selected_by,
      drop column agent_account_selection_seq;
    alter table agent_accounts
      drop constraint agent_account_has_owner,
      drop constraint agent_account_everyone,
      drop column organization_id,
      drop column available_to_all;
    alter table organizations drop column allow_sandbox_account_sharing;

    -- The previous schema keeps one latest reading per member, driver and label.
    delete from usage_reports r using (
      select ctid, row_number() over (
        partition by user_id, driver, account_label
        order by reported_at desc, seq desc, session_id desc, account_id desc nulls last
      ) as position
      from usage_reports
    ) older
    where r.ctid = older.ctid and older.position > 1;
    alter table usage_reports
      drop column account_id,
      add unique nulls not distinct (user_id, driver, account_label);
  `.execute(db);
}
