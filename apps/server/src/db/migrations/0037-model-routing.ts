import { type Kysely, sql } from 'kysely';

/**
 * Stores instance settings and future organization overrides in Postgres.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table model_routing_settings (
      organization_id uuid,
      settings jsonb not null,
      unique nulls not distinct (organization_id)
    )
  `.execute(db);
}

/**
 * Removes model routing settings.
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table model_routing_settings`.execute(db);
}
