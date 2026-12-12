import { type Kysely, sql } from 'kysely';

/**
 * Scopes model catalogs to users and retains legacy rows with a single matching reporter.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table driver_model_catalogs
      add column user_id uuid references users (id) on delete cascade;

    -- Legacy rows have neither a session id nor an ingestion timestamp. A
    -- retained event must match the driver and the full catalog, and all
    -- matching reports must belong to the same owner.
    with reporters as (
      select c.driver, (array_agg(distinct s.owner_id))[1] as user_id
      from driver_model_catalogs c
      join sessions s on s.driver = c.driver
      join session_events e on e.session_id = s.id
      where e.type = 'agent.models'
        and e.payload->>'driver' = c.driver
        and e.payload->'models' = c.models
        and c.models <> '[]'::jsonb
      group by c.driver
      having count(distinct s.owner_id) = 1
    )
    update driver_model_catalogs c set user_id = r.user_id
      from reporters r where r.driver = c.driver;

    delete from driver_model_catalogs where user_id is null;
    alter table driver_model_catalogs
      drop constraint driver_model_catalogs_pkey,
      alter column user_id set not null,
      add primary key (user_id, driver);
  `.execute(db);
}

/**
 * Restores the legacy schema without copying private catalogs into the global table.
 * @param db - Database to migrate.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    truncate driver_model_catalogs;
    alter table driver_model_catalogs
      drop constraint driver_model_catalogs_pkey,
      drop column user_id,
      add primary key (driver);
  `.execute(db);
}
