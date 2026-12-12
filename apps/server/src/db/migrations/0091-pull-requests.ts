import { SESSION_AUTOMATION_OFF } from '@app/protocol';
import { type Kysely, sql } from 'kysely';

/**
 * Pull requests of sessions: the pull request linked to a session with the
 * copy of what the git host says, and the actions the server took by itself.
 *
 * @remarks
 * - `pull_requests` has one row per session the sync follows, keyed by the
 *   session: the repository on the git host, the linked pull request
 *   (`number` null until one is found), the copy of its data, the board's
 *   inputs derived from the same reading, the ETags of the answers the copy
 *   was built from, the session's toggles as the last sync saw them, and the
 *   sync's bookkeeping (`next_sync_at` null: not scheduled).
 * - `pull_request_actions` records each automatic action before it is sent,
 *   once per `(session_id, kind, key)`: the unique index is what makes an
 *   action fire once, across restarts and concurrent jobs.
 *
 * TEMPORARY, TO DELETE AT THE FINAL REBASE: the first statement adds
 * `sessions.automation`, the column of the session toggles. It belongs to
 * the migration of the review backend (`reviews`), which is not on `main`
 * yet and creates it with this very definition. It is here only so this
 * change and its tests run alone; once that migration is on `main`, remove
 * the statement here and the matching one in {@link down}.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  // TEMPORARY (see above): owned by the review backend's migration.
  await sql`
    alter table sessions
      add column if not exists automation jsonb not null
        default ${sql.lit(JSON.stringify(SESSION_AUTOMATION_OFF))}::jsonb
  `.execute(db);
  await sql`
    alter table runner_commands add column first_dispatched_at timestamptz;

    create table pull_requests (
      session_id uuid primary key references sessions (id) on delete cascade,
      host text not null,
      repo_owner text,
      repo_name text,
      repository_checked_at timestamptz,
      number integer check (number > 0),
      link_origin text,
      linked_at timestamptz,
      url text,
      title text,
      host_state text,
      draft boolean,
      author text,
      head_ref text,
      head_sha text,
      base_ref text,
      base_sha text,
      changed_files integer,
      additions integer,
      deletions integer,
      commit_count integer,
      mergeable boolean,
      merge_state text,
      commits jsonb not null default '[]'::jsonb,
      checks jsonb not null default '[]'::jsonb,
      reviews jsonb not null default '[]'::jsonb,
      state text,
      checks_state text,
      review_state text,
      mergeability text,
      auto_fix_in_progress boolean not null default false,
      host_created_at timestamptz,
      host_updated_at timestamptz,
      closed_at timestamptz,
      merged_at timestamptz,
      etags jsonb not null default '{}'::jsonb,
      automation_seen jsonb,
      synced_at timestamptz,
      changed_at timestamptz,
      next_sync_at timestamptz,
      not_before timestamptz,
      sync_requested_at timestamptz,
      sync_failures integer not null default 0,
      sync_error text,
      sync_error_kind text,
      sync_error_at timestamptz,
      ci_fix_attempts integer not null default 0,
      conflict_fix_attempts integer not null default 0,
      conflict_episode integer not null default 0,
      was_mergeable boolean not null default true,
      auto_fix_command_id uuid,
      auto_fix_since_seq integer,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create index pull_requests_due_idx
      on pull_requests (next_sync_at) where next_sync_at is not null;
    create index pull_requests_repository_idx
      on pull_requests (lower(repo_owner), lower(repo_name));
    create index pull_requests_auto_fix_idx
      on pull_requests (session_id) where auto_fix_command_id is not null;

    create table pull_request_actions (
      id uuid primary key,
      session_id uuid not null references sessions (id) on delete cascade,
      kind text not null,
      key text not null,
      command_id uuid,
      created_at timestamptz not null default now()
    );
    create unique index pull_request_actions_once_idx
      on pull_request_actions (session_id, kind, key);
  `.execute(db);
}

/**
 * Removes the pull request tables.
 *
 * @param db - Database to migrate.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table pull_request_actions;
    drop table pull_requests;
    alter table runner_commands drop column first_dispatched_at;
  `.execute(db);
  // TEMPORARY (see `up`): owned by the review backend's migration.
  await sql`alter table sessions drop column if exists automation`.execute(db);
}
