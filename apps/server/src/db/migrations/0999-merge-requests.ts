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
      runner_request_id uuid,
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
      check ((origin = 'agent') = (runner_request_id is not null))
    );
    create unique index pull_request_merge_requests_pending
      on pull_request_merge_requests (session_id) where state = 'pending';
    create unique index pull_request_merge_requests_runner
      on pull_request_merge_requests (session_id, runner_request_id)
      where runner_request_id is not null;
    create index pull_request_merge_requests_timeline
      on pull_request_merge_requests (session_id, created_at desc, id desc);
  `.execute(db);
}

/**
 * Removes merge requests.
 * @param db - Migration database.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table pull_request_merge_requests`.execute(db);
}
