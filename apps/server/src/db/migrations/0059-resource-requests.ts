import { type Kysely, sql } from 'kysely';

/**
 * Stores granted limits and resize requests, including their timeline anchor.
 * @param db - Migration database.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table sandboxes
      add column resource_cpus double precision,
      add column resource_memory_bytes bigint,
      add column resources_resized boolean not null default false;
    create table resource_requests (
      id uuid primary key,
      session_id uuid not null references sessions(id) on delete cascade,
      sandbox_id uuid not null references sandboxes(id) on delete cascade,
      generation integer not null,
      cpus double precision not null,
      memory_bytes bigint not null,
      reason text,
      state text not null check (state in ('pending','applying','approved','denied','expired','failed')),
      message text,
      after_seq integer not null,
      created_at timestamptz not null default clock_timestamp(),
      expires_at timestamptz not null
    );
    create unique index resource_requests_in_flight
      on resource_requests (sandbox_id) where state in ('pending','applying');
    create index resource_requests_timeline
      on resource_requests (session_id, created_at desc, id desc);
  `.execute(db);
}

/**
 * Removes request history and persisted compute limits.
 * @param db - Migration database.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table resource_requests;
    alter table sandboxes drop column resources_resized,
      drop column resource_memory_bytes, drop column resource_cpus;
  `.execute(db);
}
