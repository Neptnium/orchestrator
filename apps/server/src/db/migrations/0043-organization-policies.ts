import { type Kysely, sql } from 'kysely';

/**
 * Persists organization policies and the singleton instance-wide defaults.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table organizations add column policy jsonb not null default '{}'::jsonb`.execute(
    db,
  );
  await sql`
    create table instance_policy_defaults (
      singleton boolean primary key default true check (singleton),
      policy jsonb not null default '{}'::jsonb
    )
  `.execute(db);
  await sql`insert into instance_policy_defaults default values`.execute(db);
}

/**
 * Removes stored policy settings.
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table instance_policy_defaults`.execute(db);
  await sql`alter table organizations drop column policy`.execute(db);
}
