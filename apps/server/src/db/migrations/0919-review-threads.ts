import { type Kysely, sql } from 'kysely';

/**
 * Stores workspace review discussion and its original diff anchor.
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table review_threads (
      id uuid primary key default gen_random_uuid(),
      session_id uuid not null references sessions(id) on delete cascade,
      anchor jsonb not null,
      created_at timestamptz not null default clock_timestamp(),
      resolved_at timestamptz,
      sent_at timestamptz,
      sent_by uuid references users(id) on delete set null
    );
    create index review_threads_session on review_threads (session_id, created_at, id);
    create index review_threads_sender on review_threads (sent_by);

    create table review_thread_comments (
      id uuid primary key default gen_random_uuid(),
      thread_id uuid not null references review_threads(id) on delete cascade,
      author_id uuid references users(id) on delete set null,
      body text check (body is null or char_length(body) between 1 and 2000),
      created_at timestamptz not null default clock_timestamp(),
      edited_at timestamptz
    );
    create index review_thread_comments_thread on review_thread_comments (thread_id, created_at, id);
    create index review_thread_comments_author on review_thread_comments (author_id, id);
  `.execute(db);
}

/**
 * Drops workspace review discussion.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('review_thread_comments').execute();
  await db.schema.dropTable('review_threads').execute();
}
