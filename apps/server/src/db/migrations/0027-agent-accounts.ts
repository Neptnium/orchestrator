import { type Kysely, sql } from 'kysely';

/**
 * Q2: agent accounts and their CLI sign-ins (docs/protocol.md, "Agent
 * accounts").
 *
 * @remarks
 * `agent_accounts`: one row per account of a user. A pasted key or token is
 * stored sealed (`sealed`, `key_id`: the settings encryption under its own
 * derived key, the account id as additional data) with a masked `hint`; a
 * `cli_login` account stores no secret at all: its CLI keeps its own
 * credentials on the account's volume (`orch-home-<id>`). At most one
 * default per user and agent, and one `cli_login` account per user and agent
 * that is not being removed (`removing`: its volume is deleted, then the row).
 *
 * `agent_logins`: one row per CLI sign-in, which is also the id of its
 * short-lived sandbox container. It keeps the address the CLI printed, the
 * sealed code on its way to the CLI (cleared once handed out), the hash of
 * the container's runner token, and when the container was removed. At most
 * one sign-in runs per account.
 *
 * `sandboxes.agent_home_account_id`: the account whose volume a session's
 * container mounts, so the credential route can tell whether the agent can
 * use it.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table agent_accounts (
      id uuid primary key,
      user_id uuid not null references users(id) on delete cascade,
      agent text not null check (agent in ('claude-code', 'codex')),
      kind text not null check (kind in ('api_key', 'oauth_token', 'cli_login')),
      label text not null check (char_length(label) between 1 and 60),
      sealed bytea,
      key_id text,
      hint text,
      signed_in boolean not null default false,
      is_default boolean not null default false,
      removing boolean not null default false,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      last_sign_in_at timestamptz,
      check ((kind = 'cli_login') = (sealed is null)),
      check ((sealed is null) = (key_id is null)),
      check (kind <> 'oauth_token' or agent = 'claude-code'),
      check (not (is_default and removing))
    )`.execute(db);
  await sql`
    create unique index agent_accounts_one_default
      on agent_accounts (user_id, agent) where is_default`.execute(db);
  await sql`
    create unique index agent_accounts_one_cli_login
      on agent_accounts (user_id, agent) where kind = 'cli_login' and not removing`.execute(db);
  await sql`create index agent_accounts_user on agent_accounts (user_id, created_at)`.execute(db);

  await sql`
    create table agent_logins (
      id uuid primary key,
      user_id uuid not null references users(id) on delete cascade,
      account_id uuid references agent_accounts(id) on delete set null,
      agent text not null check (agent in ('claude-code', 'codex')),
      status text not null check (
        status in ('starting', 'waiting', 'verifying', 'succeeded', 'failed', 'cancelled', 'expired')
      ),
      url text,
      user_code text,
      code_sealed bytea,
      code_key_id text,
      code_sent boolean not null default false,
      token_hash text unique,
      failure text,
      provisioned_at timestamptz,
      expires_at timestamptz not null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      finished_at timestamptz,
      cleaned_at timestamptz,
      check ((code_sealed is null) = (code_key_id is null))
    )`.execute(db);
  await sql`
    create unique index agent_logins_one_active
      on agent_logins (account_id) where status in ('starting', 'waiting', 'verifying')`.execute(
    db,
  );
  await sql`
    create index agent_logins_uncleaned on agent_logins (created_at) where cleaned_at is null`.execute(
    db,
  );
  await sql`create index agent_logins_user on agent_logins (user_id, created_at)`.execute(db);

  await sql`
    alter table sandboxes
      add column agent_home_account_id uuid references agent_accounts(id) on delete set null`.execute(
    db,
  );
}

/**
 * Removes the tables and the column.
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table sandboxes drop column agent_home_account_id`.execute(db);
  await sql`drop table agent_logins`.execute(db);
  await sql`drop table agent_accounts`.execute(db);
}
