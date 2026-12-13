import { type Kysely, sql } from 'kysely';

/**
 * Stores shared setup, egress, redaction and environment GitHub App state.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table setup_tokens add column issued_by uuid
      references server_instances (id) on delete set null;

    create table egress_denial_notices (
      sandbox_id uuid not null references sandboxes (id) on delete cascade,
      host text not null,
      port integer not null,
      expires_at timestamptz not null,
      primary key (sandbox_id, host, port)
    );
    create index egress_denial_notices_expiry on egress_denial_notices (expires_at);

    create table github_environment_checks (
      app_id text not null,
      api_url text not null,
      checked_at timestamptz not null,
      observation jsonb not null,
      primary key (app_id, api_url)
    );

    create table sandbox_environment_redactions (
      sandbox_id uuid not null references sandboxes (id) on delete cascade,
      project_id uuid not null,
      name text not null,
      fingerprint text not null,
      value_encrypted bytea not null,
      key_id text not null,
      primary key (sandbox_id, project_id, name, fingerprint)
    );

    insert into sandbox_environment_redactions
      (sandbox_id, project_id, name, fingerprint, value_encrypted, key_id)
    select s.sandbox_id, e.project_id, e.name, encode(sha256(e.value_encrypted), 'hex'),
      e.value_encrypted, e.key_id
    from sessions s join project_environment e on e.project_id = s.project_id
    where s.sandbox_id is not null and s.status not in ('stopped', 'crashed', 'failed')
      and e.value_encrypted is not null and e.key_id is not null
    on conflict do nothing;
  `.execute(db);
}

/**
 * Removes the shared background service state.
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table sandbox_environment_redactions;
    drop table github_environment_checks;
    drop table egress_denial_notices;
    alter table setup_tokens drop column issued_by;
  `.execute(db);
}
