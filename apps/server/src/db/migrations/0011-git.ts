import { type Kysely, sql } from 'kysely';

/**
 * Git in sandboxes: the record of every repository credential asked for a
 * sandbox, what runners report about their session's branch, the pull
 * request linked to a session, the requests for one that were let through,
 * and one answer per request.
 *
 * @remarks
 * - `git_credential_issuances` is the audit record: who (sandbox, session,
 *   owner), when, which repository, which operation and access, and how it
 *   ended. A row is written before the git host is asked, so no token
 *   leaves the server without one, and the rows of the last minutes are
 *   what the per-session rate limit counts. There is no column for the
 *   token or anything derived from it. No foreign key: the record outlives
 *   the session and the sandbox it names.
 * - `session_branches` holds what the session's runner reported about its
 *   branch (`branch.created`, `branch.pushed`). A sandbox writes those
 *   events, so the table is a hint (when to look at the git host), never a
 *   fact the server acts on.
 * - `session_pull_request_links` says which pull request belongs to a
 *   session: one per session. It holds the link only; the state of the
 *   pull request (checks, reviews, mergeability) is the pull request sync's
 *   to store, in tables of its own that can adopt these rows.
 * - `session_pull_request_admissions` holds one row per request of a
 *   session's agent that the server let through to the git host, written
 *   before the host is asked. The rows of the last minutes are the quota of
 *   the session: only retries of the admitted event keep its place, and
 *   a request that was refused has none.
 * - The unique index on `runner_commands` allows one answer
 *   (`session.link_pull_request` or `session.fail_pull_request`) per
 *   session and `requestId`: an agent's request is answered once, whatever
 *   retries the job that handles it.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table git_credential_issuances (
      id uuid primary key,
      request_id uuid not null,
      session_id uuid not null,
      sandbox_id uuid not null,
      owner_id uuid not null,
      project_id uuid,
      git_host text not null,
      repository text not null,
      operation text not null check (operation in ('fetch', 'push')),
      access text not null check (access in ('read', 'write')),
      fresh boolean not null,
      outcome text not null default 'pending'
        check (outcome in ('pending', 'issued', 'failed')),
      error_code text,
      token_expires_at timestamptz,
      created_at timestamptz not null default now(),
      completed_at timestamptz
    );
    create index git_credential_issuances_session_idx
      on git_credential_issuances (session_id, created_at);

    create table session_branches (
      session_id uuid primary key references sessions (id) on delete cascade,
      branch text not null,
      base_branch text,
      base_commit text,
      created_at timestamptz,
      head_commit text,
      pushed_at timestamptz,
      push_count integer not null default 0
    );

    create table session_pull_request_links (
      session_id uuid primary key references sessions (id) on delete cascade,
      git_host text not null,
      repository_owner text not null,
      repository_name text not null,
      number integer not null check (number >= 1),
      url text not null,
      head_ref text not null,
      base_ref text not null,
      origin text not null check (origin in ('agent', 'user', 'detected')),
      linked_at timestamptz not null default now()
    );

    create table session_pull_request_admissions (
      session_id uuid not null references sessions (id) on delete cascade,
      request_id text not null,
      event_seq integer not null check (event_seq >= 1),
      admitted_at timestamptz not null default now(),
      primary key (session_id, request_id)
    );
    create index session_pull_request_admissions_recent_idx
      on session_pull_request_admissions (session_id, admitted_at);

    create unique index runner_commands_pull_request_answer_idx
      on runner_commands (session_id, (command->>'requestId'))
      where kind in ('session.link_pull_request', 'session.fail_pull_request')
        and command->>'requestId' is not null;
  `.execute(db);
}

/**
 * Removes the credential record, the branch reports, the pull request links,
 * the admissions and the answer index.
 *
 * @param db - Database to migrate.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop index runner_commands_pull_request_answer_idx;
    drop table session_pull_request_admissions;
    drop table session_pull_request_links;
    drop table session_branches;
    drop table git_credential_issuances;
  `.execute(db);
}
