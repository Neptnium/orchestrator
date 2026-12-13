import { type Kysely, sql } from 'kysely';

/** Stores discovered ports for the current runner connection and private preview grants.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table sandboxes
      add column preview_ports integer[] not null default '{}',
      add column preview_ports_connection_id uuid;
    alter table server_instances add column preview_url text;

    create table preview_signing_key (
      singleton boolean primary key check (singleton),
      secret text not null
    );

    create table preview_grants (
      id text primary key,
      login_hash text not null references auth_sessions(token_hash) on delete cascade,
      session_id uuid not null references sessions(id) on delete cascade,
      sandbox_id uuid not null references sandboxes(id) on delete cascade,
      generation integer not null,
      port integer not null check (port between 1 and 65535),
      origin text not null,
      app_origin text not null,
      expires_at timestamptz not null,
      cookie_hash text unique
    );
    create index preview_grants_login_idx on preview_grants(login_hash);
    create index preview_grants_session_idx on preview_grants(session_id);
    create index preview_grants_sandbox_idx on preview_grants(sandbox_id);
    create index preview_grants_expiry_idx on preview_grants(expires_at);
  `.execute(db);
}

/** Removes preview records and the runner projections.
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table preview_grants;
    drop table preview_signing_key;
    alter table server_instances drop column preview_url;
    alter table sandboxes drop column preview_ports, drop column preview_ports_connection_id;
  `.execute(db);
}
