import { type Kysely, sql } from 'kysely';

/**
 * Migration 0916 stores the version each user marked viewed for a changed file.
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table file_review_state (
      session_id uuid not null references sessions(id) on delete cascade,
      user_id uuid not null references users(id) on delete cascade,
      repository text not null,
      path text not null,
      path_digest bytea not null,
      identity text not null,
      primary key (session_id, user_id, repository, path_digest),
      check (identity ~ '^[0-9a-f]{64}$')
    );
    create index file_review_state_user on file_review_state (user_id);
  `.execute(db);
}

/**
 * Drops workspace viewed marks.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('file_review_state').execute();
}
