import { type Kysely, sql } from 'kysely';

/**
 * Adds the persistent composer settings, runner capabilities, model catalog and attachments.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table sessions
      add column model text,
      add column effort text,
      add column approval_mode text not null default 'approve_for_me';
    alter table sandboxes
      add column runner_capabilities text[] not null default '{}';
    create table driver_model_catalogs (
      driver text primary key,
      models jsonb not null
    );
    create table attachments (
      id uuid primary key,
      owner_id uuid not null references users (id) on delete cascade,
      name text not null,
      media_type text not null,
      size integer not null check (size >= 0 and size <= 26214400),
      sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$')
    );
  `.execute(db);
}

/**
 * Removes the composer projections and attachment metadata.
 * @param db - Database to migrate.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table attachments;
    drop table driver_model_catalogs;
    alter table sandboxes drop column runner_capabilities;
    alter table sessions drop column model, drop column effort, drop column approval_mode;
  `.execute(db);
}
