import { type Kysely, sql } from 'kysely';

/**
 * Source control connections (docs/protocol.md, "Source control"): the
 * provider accounts an admin connects at the instance level, their sealed
 * secrets, the states of the flows that create them, and the provider's
 * refusals of push credentials per repository.
 *
 * @remarks
 * Generic on purpose: every provider stores its connections here.
 * - `source_control_connections`: one row per connection made from the
 *   settings (the App of the `ORCH_GITHUB_*` variables has none). `details`
 *   is the provider-specific part without any secret, as
 *   `SourceControlConnection.details` minus its `provider`. `reach` is what
 *   the connection is known to reach (`SourceControlAccountReach[]`), null
 *   when it reaches whatever its user can. `updated_at` changes when the
 *   configuration or the secrets change, `checked_at` at each check.
 *   `removed_at` takes a row out of use at once; the row and its secrets go
 *   once its sandbox tokens are settled ("Removing a connection").
 * - `source_control_secrets`: one sealed value per connection and name
 *   (`environment-cipher.ts`, purpose `source_control`, additional data
 *   `<connection id>\0<name>`), with the id of the key that sealed it.
 * - `source_control_states`: the SHA-256 of each flow's `state`, single use
 *   (`used_at`), bound to the admin who started it. `connection_id` is the
 *   id the flow is about, reserved before its row exists for a GitHub App.
 * - `source_control_push_refusals`: the last refusal of a push credential
 *   for a repository by a connection (`isPushRefusalActive`). No foreign
 *   key: the environment's connection has no row.
 * - `git_credential_issuances` gains the connection that issued each token
 *   and what the provider said about it, so a removal knows which tokens
 *   are still outstanding (`provider_*`: the provider's own id, kind,
 *   project and expiry of a token it can revoke; `revocation_settled_at`
 *   once it can no longer be used).
 * - The pull requests an earlier release left `unsupported` because no git
 *   host of the server served their repository (`next_sync_at` null, never
 *   read again) are made due once: the sync reads them through a connection
 *   that serves them, or gives them its backed-off look when none does yet.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table source_control_connections (
      id uuid primary key,
      provider text not null check (provider ~ '^[a-z][a-z0-9_-]{0,49}$'),
      vcs text not null check (vcs ~ '^[a-z][a-z0-9_-]{0,49}$'),
      base_url text not null,
      display_name text not null,
      status text not null check (status in ('connected', 'action_required', 'error')),
      status_reason text,
      status_message text,
      details jsonb not null default '{}'::jsonb,
      capabilities jsonb not null default '[]'::jsonb,
      limitations jsonb not null default '[]'::jsonb,
      reach jsonb,
      created_by uuid references users (id) on delete set null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      checked_at timestamptz,
      removed_at timestamptz,
      check ((status = 'connected') = (status_reason is null))
    );
    create index source_control_connections_active_idx
      on source_control_connections (created_at, id) where removed_at is null;
    create index source_control_connections_removed_idx
      on source_control_connections (removed_at) where removed_at is not null;

    create table source_control_secrets (
      connection_id uuid not null references source_control_connections (id) on delete cascade,
      name text not null,
      sealed bytea not null,
      key_id text not null,
      updated_at timestamptz not null default now(),
      primary key (connection_id, name)
    );

    create table source_control_states (
      state_hash bytea primary key,
      user_id uuid not null references users (id) on delete cascade,
      provider text not null,
      connection_id uuid not null,
      base_url text not null,
      organization text,
      verifier_sealed bytea,
      verifier_key_id text,
      expires_at timestamptz not null,
      used_at timestamptz,
      created_at timestamptz not null default now(),
      check ((verifier_sealed is null) = (verifier_key_id is null))
    );
    create index source_control_states_pending_idx
      on source_control_states (user_id, expires_at) where used_at is null;
    create index source_control_states_connection_idx
      on source_control_states (connection_id);

    create table source_control_push_refusals (
      connection_id uuid not null,
      repository text not null,
      refused_at timestamptz not null default now(),
      reason text not null,
      message text,
      primary key (connection_id, repository)
    );

    alter table git_credential_issuances
      add column connection_id uuid,
      add column provider_token_id text,
      add column provider_token_kind text,
      add column provider_project_id text,
      add column provider_expires_at timestamptz,
      add column revocation_settled_at timestamptz;
    create index git_credential_issuances_outstanding_idx
      on git_credential_issuances (connection_id)
      where connection_id is not null and revocation_settled_at is null;

    update pull_requests
    set next_sync_at = now()
    where sync_error_kind = 'unsupported'
      and sync_error = 'The repository is not on the configured git host'
      and next_sync_at is null
      and repo_owner is not null;
  `.execute(db);
}

/**
 * Removes the tables and columns. The pull requests made due stay due: the
 * earlier release reads them as it did.
 *
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop index git_credential_issuances_outstanding_idx;
    alter table git_credential_issuances
      drop column connection_id,
      drop column provider_token_id,
      drop column provider_token_kind,
      drop column provider_project_id,
      drop column provider_expires_at,
      drop column revocation_settled_at;
    drop table source_control_push_refusals;
    drop table source_control_states;
    drop table source_control_secrets;
    drop table source_control_connections;
  `.execute(db);
}
