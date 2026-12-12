import { type Kysely, sql } from 'kysely';

/**
 * Pull requests of sessions: the pull request linked to a session with the
 * copy of what the git host says, and the actions the server took by itself.
 *
 * @remarks
 * - `pull_requests` adopts the link table from migration 0011. Its row per
 *   session holds the repository on the git host, the linked pull request
 *   (`number` null until one is found), the copy of its data, the board's
 *   inputs derived from the same reading, the ETags of the answers the copy
 *   was built from, the session's toggles as the last sync saw them, and the
 *   sync's bookkeeping (`next_sync_at` null: not scheduled).
 * - `pull_request_actions` records each automatic action before it is sent,
 *   once per `(session_id, kind, key)`: the unique index is what makes an
 *   action fire once, across restarts and concurrent jobs.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table runner_commands add column first_dispatched_at timestamptz;

    alter table session_pull_request_links rename to pull_requests;
    alter table pull_requests rename column git_host to host;
    alter table pull_requests rename column repository_owner to repo_owner;
    alter table pull_requests rename column repository_name to repo_name;
    alter table pull_requests rename column origin to link_origin;
    alter table pull_requests
      alter column base_ref drop not null,
      alter column head_ref drop not null,
      alter column link_origin drop not null,
      alter column linked_at drop not null,
      alter column number drop not null,
      alter column repo_name drop not null,
      alter column repo_owner drop not null,
      alter column url drop not null,
      alter column linked_at drop default,
      add column repository_checked_at timestamptz,
      add column title text,
      add column host_state text,
      add column draft boolean,
      add column author text,
      add column head_sha text,
      add column base_sha text,
      add column changed_files integer,
      add column additions integer,
      add column deletions integer,
      add column commit_count integer,
      add column mergeable boolean,
      add column merge_state text,
      add column commits jsonb not null default '[]'::jsonb,
      add column checks jsonb not null default '[]'::jsonb,
      add column reviews jsonb not null default '[]'::jsonb,
      add column state text,
      add column checks_state text,
      add column review_state text,
      add column review_change_pending boolean not null default false,
      add column mergeability text,
      add column auto_fix_in_progress boolean not null default false,
      add column host_created_at timestamptz,
      add column host_updated_at timestamptz,
      add column closed_at timestamptz,
      add column merged_at timestamptz,
      add column etags jsonb not null default '{}'::jsonb,
      add column automation_seen jsonb,
      add column synced_at timestamptz,
      add column changed_at timestamptz,
      add column next_sync_at timestamptz,
      add column not_before timestamptz,
      add column sync_requested_at timestamptz,
      add column sync_failures integer not null default 0,
      add column sync_error text,
      add column sync_error_kind text,
      add column sync_error_at timestamptz,
      add column ci_fix_attempts integer not null default 0,
      add column conflict_fix_attempts integer not null default 0,
      add column conflict_episode integer not null default 0,
      add column was_mergeable boolean not null default true,
      add column auto_fix_command_id uuid,
      add column auto_fix_since_seq integer,
      add column created_at timestamptz not null default now(),
      add column updated_at timestamptz not null default now();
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

    update pull_requests set next_sync_at = now(), review_change_pending = true;
  `.execute(db);
}

/**
 * Restores the pre-sync link table, retaining linked pull requests.
 *
 * @param db - Database to migrate.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table pull_request_actions;
    drop index pull_requests_due_idx, pull_requests_repository_idx, pull_requests_auto_fix_idx;
    delete from pull_requests where number is null;
    alter table pull_requests
      drop column repository_checked_at,
      drop column title,
      drop column host_state,
      drop column draft,
      drop column author,
      drop column head_sha,
      drop column base_sha,
      drop column changed_files,
      drop column additions,
      drop column deletions,
      drop column commit_count,
      drop column mergeable,
      drop column merge_state,
      drop column commits,
      drop column checks,
      drop column reviews,
      drop column state,
      drop column checks_state,
      drop column review_state,
      drop column review_change_pending,
      drop column mergeability,
      drop column auto_fix_in_progress,
      drop column host_created_at,
      drop column host_updated_at,
      drop column closed_at,
      drop column merged_at,
      drop column etags,
      drop column automation_seen,
      drop column synced_at,
      drop column changed_at,
      drop column next_sync_at,
      drop column not_before,
      drop column sync_requested_at,
      drop column sync_failures,
      drop column sync_error,
      drop column sync_error_kind,
      drop column sync_error_at,
      drop column ci_fix_attempts,
      drop column conflict_fix_attempts,
      drop column conflict_episode,
      drop column was_mergeable,
      drop column auto_fix_command_id,
      drop column auto_fix_since_seq,
      drop column created_at,
      drop column updated_at,
      alter column base_ref set not null,
      alter column head_ref set not null,
      alter column link_origin set not null,
      alter column linked_at set not null,
      alter column number set not null,
      alter column repo_name set not null,
      alter column repo_owner set not null,
      alter column url set not null,
      alter column linked_at set default now();
    alter table pull_requests rename column host to git_host;
    alter table pull_requests rename column repo_owner to repository_owner;
    alter table pull_requests rename column repo_name to repository_name;
    alter table pull_requests rename column link_origin to origin;
    alter table pull_requests rename to session_pull_request_links;
    alter table runner_commands drop column first_dispatched_at;
  `.execute(db);
}
