import { type Kysely, sql } from 'kysely';

/**
 * Several servers behind a load balancer (ARCHITECTURE.md, "Several servers").
 *
 * @remarks
 * - `server_instances`: one row per running server process (a random id per
 *   start), the URL the other servers reach it at, and its heartbeat. A
 *   server whose heartbeat is old is gone.
 * - `sandboxes.runner_server_id` and `runner_connection_id`: the server that
 *   holds the sandbox's runner WebSocket and the connection's own id, written
 *   at each hello. Requests that need the runner are forwarded to that
 *   server, a connection another one replaced is refused, and only the
 *   recorded connection (or its server, before its hello) clears the flag.
 * - `blob_objects` and `blob_reservations`: what the S3 blob store holds and
 *   is writing, per key, so that its byte limits hold across servers. The
 *   local store keeps deriving its usage from the disk.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table server_instances (
      id uuid primary key,
      url text,
      started_at timestamptz not null default now(),
      heartbeat_at timestamptz not null default now()
    );

    alter table sandboxes
      add column runner_server_id uuid,
      add column runner_connection_id uuid;

    create table blob_objects (
      key text primary key,
      session_id text,
      bytes bigint not null check (bytes >= 0),
      updated_at timestamptz not null default now()
    );
    create index blob_objects_session_idx on blob_objects (session_id)
      where session_id is not null;

    create table blob_reservations (
      id uuid primary key,
      key text not null,
      session_id text,
      bytes bigint not null check (bytes >= 0),
      expires_at timestamptz not null
    );
    create index blob_reservations_session_idx on blob_reservations (session_id)
      where session_id is not null;
  `.execute(db);
}

/**
 * Removes the tables and columns.
 *
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table blob_reservations;
    drop table blob_objects;
    alter table sandboxes drop column runner_connection_id, drop column runner_server_id;
    drop table server_instances;
  `.execute(db);
}
