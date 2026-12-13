import { type Kysely, sql } from 'kysely';

/**
 * Adds shared organization variables, external references and inherited redaction snapshots.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table organization_secrets (
      organization_id uuid not null references organizations (id) on delete cascade,
      name text not null,
      value_encrypted bytea,
      key_id text,
      value_length integer not null check (value_length >= 0),
      updated_at timestamptz not null default now(),
      reference jsonb,
      primary key (organization_id, name),
      check ((value_length = 0) = (value_encrypted is null)),
      check ((value_encrypted is null) = (key_id is null)),
      check (reference is null or value_encrypted is null)
    );

    alter table project_environment add column reference jsonb,
      add constraint project_environment_reference_exclusive
      check (reference is null or value_encrypted is null);

    alter table sandbox_environment_redactions add column seal_scope text;
  `.execute(db);
}

/**
 * Removes the organization store, inherited snapshots and project references.
 *
 * @param db - Database to migrate.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    delete from sandbox_environment_redactions where seal_scope is not null;
    alter table sandbox_environment_redactions drop column seal_scope;
    delete from project_environment where reference is not null;
    alter table project_environment drop column reference;
    drop table organization_secrets;
  `.execute(db);
}
