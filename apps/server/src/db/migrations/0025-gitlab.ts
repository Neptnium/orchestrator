import { type Kysely, sql } from 'kysely';

/**
 * GitLab connections (docs/gitlab.md): at most one connection in use per
 * GitLab base URL.
 *
 * @remarks
 * The registration checks it in its transaction, and this index makes it a
 * rule of Postgres, so two registrations at once cannot both pass. A removed
 * connection (`removed_at` set) no longer counts: its row stays only until
 * its sandbox tokens are settled ("Removing a connection").
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create unique index source_control_connections_gitlab_base_url_idx
      on source_control_connections (base_url)
      where provider = 'gitlab' and removed_at is null;
  `.execute(db);
}

/**
 * Removes the index.
 *
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index source_control_connections_gitlab_base_url_idx;`.execute(db);
}
