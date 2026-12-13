import { type Kysely, sql } from 'kysely';

/**
 * Persists user stream admission across replicas, with expiry after loss of a replica.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table stream_leases (
      id uuid primary key,
      server_id uuid not null references server_instances(id) on delete cascade,
      user_id uuid not null references users(id) on delete cascade,
      token_id uuid references personal_access_tokens(id) on delete cascade,
      expires_at timestamptz not null
    )
  `.execute(db);
  await sql`create index stream_leases_by_user on stream_leases (user_id, expires_at)`.execute(db);
  await sql`create index stream_leases_by_expiry on stream_leases (expires_at)`.execute(db);
  await sql`create index stream_leases_by_server on stream_leases (server_id)`.execute(db);
  await sql`create index stream_leases_by_token on stream_leases (token_id)`.execute(db);
}

/**
 * Drops live stream reservations.
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table stream_leases`.execute(db);
}
