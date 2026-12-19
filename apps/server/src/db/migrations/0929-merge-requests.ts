import { type Kysely, sql } from 'kysely';

/**
 * Stores merge requests: a person with read access, or the agent when the
 * project asks for a human, asks the people who can merge to merge a
 * session's pull request at one head commit.
 * @param db - Migration database.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table pull_request_merge_requests (
      id uuid primary key default gen_random_uuid(),
      session_id uuid not null references sessions(id) on delete cascade,
      origin text not null check (origin in ('person', 'agent')),
      requester_id uuid references users(id) on delete set null,
      pull_request_number integer not null check (pull_request_number > 0),
      head_sha text not null,
      method text not null check (method in ('squash', 'merge', 'rebase')),
      note text,
      state text not null default 'pending'
        check (state in ('pending', 'merged', 'declined', 'expired', 'failed')),
      decider_id uuid references users(id) on delete set null,
      message text,
      after_seq integer not null,
      created_at timestamptz not null default clock_timestamp(),
      decided_at timestamptz,
      -- An approval merging now: decline and expiry wait for it (or for its staleness).
      claim_id uuid,
      claimed_at timestamptz
    );
    create unique index pull_request_merge_requests_pending
      on pull_request_merge_requests (session_id) where state = 'pending';
    create index pull_request_merge_requests_timeline
      on pull_request_merge_requests (session_id, created_at desc, id desc);
    -- Each idempotency key of the agent's merge command and what it got: a
    -- request (its own, or one already pending for the same pull request and
    -- head) under ask, or an auto merge (running, then merged) under auto.
    create table pull_request_merge_request_keys (
      session_id uuid not null references sessions(id) on delete cascade,
      runner_request_id uuid not null,
      request_id uuid references pull_request_merge_requests(id) on delete cascade,
      merged boolean not null default false,
      merge_sha text,
      created_at timestamptz not null default clock_timestamp(),
      primary key (session_id, runner_request_id)
    );
  `.execute(db);
}

/**
 * Removes merge requests.
 * @param db - Migration database.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table pull_request_merge_request_keys; drop table pull_request_merge_requests`.execute(
    db,
  );
}
