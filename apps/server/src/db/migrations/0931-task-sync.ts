import { sql, type Kysely } from 'kysely';

/**
 * Stores Task Sync rules (labelled issues of a project's tracker become
 * worker sessions) and the issues they matched, one row per rule and issue.
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table task_sync_rules (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references projects(id) on delete cascade,
      name text not null,
      enabled boolean not null default true,
      label text not null,
      assignee text,
      agent jsonb not null default '{}'::jsonb,
      instructions text not null default '',
      comment_on_start boolean not null default true,
      comment_on_pull_request boolean not null default true,
      close_on_merge boolean not null default false,
      done_status text,
      poll_minutes integer not null default 15 check (poll_minutes between 5 and 1440),
      created_by uuid references users(id) on delete set null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      next_poll_at timestamptz not null default now(),
      last_polled_at timestamptz,
      last_error_code text,
      last_error_message text,
      last_error_at timestamptz
    );
    create index task_sync_rules_project on task_sync_rules (project_id, created_at, id);
    create index task_sync_rules_due on task_sync_rules (next_poll_at) where enabled;

    create table task_sync_items (
      id uuid primary key default gen_random_uuid(),
      rule_id uuid not null references task_sync_rules(id) on delete cascade,
      project_id uuid not null references projects(id) on delete cascade,
      tracker_id uuid not null references project_issue_trackers(id) on delete cascade,
      issue_id text not null,
      issue_key text not null,
      issue_title text not null,
      issue_url text not null,
      status text not null default 'queued'
        check (status in ('queued', 'started', 'pull_request', 'merged', 'closed', 'failed')),
      session_id uuid references sessions(id) on delete set null,
      pull_request_url text,
      read_only boolean not null default false,
      start_comment_id text,
      pr_comment_id text,
      pr_comment_status text,
      error_code text,
      error_message text,
      error_at timestamptz,
      attempts integer not null default 0 check (attempts >= 0),
      next_attempt_at timestamptz not null default now(),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (rule_id, issue_id)
    );
    create index task_sync_items_project on task_sync_items (project_id, created_at desc, id);
    create index task_sync_items_due on task_sync_items (next_attempt_at)
      where status <> 'failed';
    create index task_sync_items_session on task_sync_items (session_id);
  `.execute(db);
}

/**
 * Removes Task Sync rules and synced issues.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table task_sync_items;
    drop table task_sync_rules;
  `.execute(db);
}
