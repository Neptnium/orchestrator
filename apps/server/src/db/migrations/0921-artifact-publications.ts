import { sql, type Kysely } from 'kysely';

/**
 * Stores revocable snapshot links. Artifact retention removes their credentials.
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table artifact_publications (
      id uuid primary key default gen_random_uuid(),
      artifact_id uuid not null references artifacts(id) on delete cascade,
      session_id uuid not null references sessions(id) on delete cascade,
      publisher_user_id uuid references users(id) on delete set null,
      audience text not null check (audience in ('organization', 'anyone')),
      expires_at timestamptz,
      revoked_at timestamptz,
      revoked_by uuid references users(id) on delete set null,
      created_at timestamptz not null default now(),
      published_at timestamptz not null default now(),
      version integer not null default 1 check (version > 0),
      token_hash text not null unique,
      views integer not null default 0 check (views >= 0),
      last_viewed_at timestamptz
    );
    create index artifact_publications_artifact on artifact_publications (artifact_id);
    create index artifact_publications_session on artifact_publications (session_id, created_at, id);
    create index artifact_publications_publisher on artifact_publications (publisher_user_id, id);
    create function clear_deleted_artifact_publications() returns trigger language plpgsql as $$
    begin
      delete from artifact_publications where artifact_id = new.id;
      return new;
    end;
    $$;
    create trigger clear_deleted_artifact_publications
      after update of deleted_at on artifacts
      for each row when (old.deleted_at is null and new.deleted_at is not null)
      execute function clear_deleted_artifact_publications();
  `.execute(db);
}

/**
 * Removes artifact publication links and the retention trigger.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop trigger clear_deleted_artifact_publications on artifacts;
    drop function clear_deleted_artifact_publications();
    drop table artifact_publications;
  `.execute(db);
}
