import { type Kysely, sql } from 'kysely';

/**
 * Single sign-on with OpenID Connect (docs/sso.md, docs/protocol.md "Single
 * sign-on"): the identity providers an admin configures, the links between
 * accounts and provider identities, and the sign-ins in progress.
 *
 * @remarks
 * - `users.password_hash` becomes nullable: an account created by a sign-in
 *   (just in time) has no password. Password login treats it like an
 *   unknown email.
 * - `sso_providers`: one row per provider. `slug` names its routes (its
 *   callback URL); `slug`, `issuer` and `client_id` never change (account
 *   links only mean something for one issuer and client). The client secret
 *   is sealed (`environment-cipher.ts`, purpose `sso`, additional data
 *   `<provider id>\0client_secret`) with the id of the key that sealed it.
 *   `allowed_domains`: email domains whose new users are created on their
 *   first sign-in. `password_login` false: the provider's accounts may no
 *   longer log in with a password (the first account always may).
 *   `email_authority`: when the provider's verified email may link an
 *   existing account or create one, set from the issuer when the provider
 *   is added (`emailAuthorityOf`): `provider`, whenever it is verified;
 *   `google`, only for the addresses Google is authoritative for (Gmail,
 *   and Google Workspace accounts, which carry `hd`).
 * - `sso_identities`: the link from a provider's subject (`sub`) to an
 *   account, so an email changed at the provider does not break it; at most
 *   one identity per account and provider. `email` is the last verified
 *   address the provider gave, for the record. Removing a provider removes
 *   its links; removing an account removes its links.
 * - `sso_flows`: one row per sign-in started. Only hashes of the `state`,
 *   of the `nonce` and of the value of the browser's binding cookie are
 *   stored; the PKCE verifier is sealed (purpose `sso`, additional data
 *   `flow:<state hash>\0verifier`). Single use (`used_at`); the redirect URI
 *   and the path to open after the sign-in are kept as they were at start.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table users alter column password_hash drop not null;

    create table sso_providers (
      id uuid primary key,
      slug text not null unique check (slug ~ '^[a-z][a-z0-9-]{0,31}$'),
      display_name text not null,
      issuer text not null,
      client_id text not null,
      client_secret_sealed bytea not null,
      client_secret_key_id text not null,
      allowed_domains text[] not null default '{}',
      password_login boolean not null default true,
      email_authority text not null default 'provider'
        check (email_authority in ('provider', 'google')),
      created_by uuid references users (id) on delete set null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (issuer, client_id)
    );

    create table sso_identities (
      provider_id uuid not null references sso_providers (id) on delete cascade,
      subject text not null,
      user_id uuid not null references users (id) on delete cascade,
      email text,
      created_at timestamptz not null default now(),
      last_login_at timestamptz not null default now(),
      primary key (provider_id, subject),
      unique (user_id, provider_id)
    );
    create index sso_identities_user_idx on sso_identities (user_id);

    create table sso_flows (
      state_hash bytea primary key,
      provider_id uuid not null references sso_providers (id) on delete cascade,
      browser_hash bytea not null,
      nonce_hash bytea not null,
      verifier_sealed bytea not null,
      verifier_key_id text not null,
      redirect_uri text not null,
      redirect_path text not null,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null,
      used_at timestamptz
    );
    create index sso_flows_expires_idx on sso_flows (expires_at);
  `.execute(db);
}

/**
 * Removes the tables. Fails while an account has no password: give it one
 * (`reset-admin-password`) or delete it first.
 *
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table sso_flows;
    drop table sso_identities;
    drop table sso_providers;
    alter table users alter column password_hash set not null;
  `.execute(db);
}
