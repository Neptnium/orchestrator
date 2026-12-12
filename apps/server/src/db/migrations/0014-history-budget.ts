import { type Kysely, sql } from 'kysely';

/**
 * Records the byte cost of each event and backfills the per-session totals.
 * The fixed allowance covers the event envelope, stream framing and row overhead.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create function session_event_bytes(payload jsonb) returns integer
      language sql immutable strict parallel safe
      return octet_length(payload::text) + 192
  `.execute(db);
  await sql`
    alter table session_events add column event_bytes integer
      generated always as (session_event_bytes(payload)) stored not null
  `.execute(db);
  await sql`alter table sessions add column history_bytes bigint not null default 0`.execute(db);
  await sql`
    update sessions set history_bytes = totals.bytes
    from (select session_id, sum(event_bytes) as bytes from session_events group by session_id) totals
    where sessions.id = totals.session_id
  `.execute(db);
}

/**
 * Removes the byte totals and size metadata.
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table sessions drop column history_bytes`.execute(db);
  await sql`alter table session_events drop column event_bytes`.execute(db);
  await sql`drop function session_event_bytes(jsonb)`.execute(db);
}
