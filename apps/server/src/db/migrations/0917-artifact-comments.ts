import { sql, type Kysely } from 'kysely';

/**
 * Persists version-specific feedback and removes it when an artifact is hidden or deleted.
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table artifact_comment_threads (
      id uuid primary key default gen_random_uuid(),
      artifact_id uuid not null references artifacts(id) on delete cascade,
      anchor jsonb not null,
      created_at timestamptz not null default now(),
      resolved_at timestamptz,
      sent_at timestamptz,
      sent_by uuid references users(id) on delete set null
    );
    create index artifact_comment_threads_artifact on artifact_comment_threads (artifact_id, created_at, id);
    create table artifact_comments (
      id uuid primary key default gen_random_uuid(),
      thread_id uuid not null references artifact_comment_threads(id) on delete cascade,
      author_id uuid references users(id) on delete set null,
      body text,
      created_at timestamptz not null default now(),
      edited_at timestamptz
    );
    create index artifact_comments_thread on artifact_comments (thread_id, created_at, id);
    create index artifact_comments_author on artifact_comments (author_id, id);
    create function clear_deleted_artifact_comments() returns trigger language plpgsql as $$
    begin
      delete from artifact_comment_threads where artifact_id = new.id;
      return new;
    end;
    $$;
    create trigger clear_deleted_artifact_comments
      after update of deleted_at on artifacts
      for each row when (old.deleted_at is null and new.deleted_at is not null)
      execute function clear_deleted_artifact_comments();
  `.execute(db);
}

/**
 * Removes artifact feedback and the soft-deletion trigger.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop trigger clear_deleted_artifact_comments on artifacts;
    drop function clear_deleted_artifact_comments();
    drop table artifact_comments;
    drop table artifact_comment_threads;
  `.execute(db);
}
