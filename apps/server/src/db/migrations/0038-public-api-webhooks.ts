import { type Kysely, sql } from 'kysely';

/**
 * Creates personal tokens and the webhook outbox. Triggers enqueue only on
 * committed event inserts and PR transitions, in the producer's transaction.
 * @param db - Migration database.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table personal_access_tokens (
      id uuid primary key,
      user_id uuid not null references users(id) on delete cascade,
      token_hash text not null unique,
      name text not null,
      scopes text[] not null,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null,
      last_used_at timestamptz
    );
    create index personal_access_tokens_user_idx on personal_access_tokens(user_id, created_at);

    create table project_webhooks (
      id uuid primary key,
      project_id uuid not null references projects(id) on delete cascade,
      origin text not null,
      events text[] not null,
      allow_private boolean not null,
      sealed_config bytea not null,
      key_id text not null,
      created_at timestamptz not null default now()
    );
    create index project_webhooks_project_idx on project_webhooks(project_id);

    create table webhook_deliveries (
      id uuid primary key default gen_random_uuid(),
      webhook_id uuid not null references project_webhooks(id) on delete cascade,
      event text not null,
      occurred_at timestamptz not null,
      data jsonb not null,
      next_attempt_at timestamptz default now(),
      attempt_count integer not null default 0,
      claim_id uuid,
      finished_at timestamptz
    );
    create index webhook_deliveries_due_idx on webhook_deliveries(next_attempt_at)
      where next_attempt_at is not null;
    create index webhook_deliveries_hook_idx on webhook_deliveries(webhook_id, occurred_at desc);
    create index webhook_deliveries_finished_idx on webhook_deliveries(finished_at)
      where finished_at is not null;

    create table webhook_attempts (
      delivery_id uuid not null references webhook_deliveries(id) on delete cascade,
      attempt integer not null,
      started_at timestamptz not null default now(),
      finished_at timestamptz,
      status_code integer,
      failure text,
      next_attempt_at timestamptz,
      primary key(delivery_id, attempt)
    );

    create function enqueue_project_webhooks(
      source_session uuid, event_name text, happened_at timestamptz, details jsonb
    ) returns void language sql as $$
      insert into webhook_deliveries(webhook_id, event, occurred_at, data)
      select hook.id, event_name, happened_at, details
      from sessions s join project_webhooks hook on hook.project_id = s.project_id
      where s.id = source_session and event_name = any(hook.events)
      for key share of hook
    $$;

    create function enqueue_session_webhooks() returns trigger language plpgsql as $$
    declare
      event_name text;
      details jsonb := jsonb_build_object('sessionId', new.session_id);
    begin
      event_name := case new.type
        when 'session.created' then 'session.started'
        when 'session.stopped' then 'session.finished'
        when 'session.failed' then 'session.failed'
        when 'session.crashed' then 'session.failed'
        when 'permission.requested' then 'permission.requested'
      end;
      if new.type = 'permission.requested' then
        details := details || jsonb_build_object('requestId', new.payload->>'requestId');
      end if;
      perform enqueue_project_webhooks(new.session_id, event_name, new.created_at, details);
      return new;
    end
    $$;

    create trigger enqueue_session_webhooks after insert on session_events
      for each row when (new.type in (
        'session.created', 'session.stopped', 'session.failed', 'session.crashed', 'permission.requested'
      )) execute function enqueue_session_webhooks();

    create function enqueue_pull_request_webhooks() returns trigger language plpgsql as $$
    declare
      details jsonb := jsonb_build_object(
        'sessionId', new.session_id, 'pullRequestNumber', new.number, 'headSha', new.head_sha
      );
      prior_number integer;
      prior_state text;
      prior_head text;
      prior_checks text;
      happened_at timestamptz := statement_timestamp();
    begin
      if tg_op = 'UPDATE' then
        prior_number := old.number;
        prior_state := old.state;
        prior_head := old.head_sha;
        prior_checks := old.checks_state;
      end if;
      if prior_number is distinct from new.number then
        perform enqueue_project_webhooks(new.session_id, 'pull_request.opened', happened_at, details);
      end if;
      if new.state = 'merged' and (prior_state is distinct from new.state or prior_number is distinct from new.number) then
        perform enqueue_project_webhooks(new.session_id, 'pull_request.merged', happened_at, details);
      end if;
      if new.checks_state in ('passing', 'failing') and (
        prior_checks is distinct from new.checks_state or prior_head is distinct from new.head_sha
        or prior_number is distinct from new.number
      ) then
        perform enqueue_project_webhooks(new.session_id,
          case new.checks_state when 'passing' then 'ci.passed' else 'ci.failed' end,
          happened_at, details);
      end if;
      return new;
    end
    $$;

    create trigger enqueue_pull_request_webhooks after insert or update of number, state, head_sha, checks_state
      on pull_requests for each row when (new.number is not null)
      execute function enqueue_pull_request_webhooks();
  `.execute(db);
}

/**
 * Removes the webhook triggers, outbox, configuration and personal tokens.
 * @param db - Migration database.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop trigger enqueue_pull_request_webhooks on pull_requests;
    drop trigger enqueue_session_webhooks on session_events;
    drop function enqueue_pull_request_webhooks();
    drop function enqueue_session_webhooks();
    drop function enqueue_project_webhooks(uuid, text, timestamptz, jsonb);
    drop table webhook_attempts, webhook_deliveries, project_webhooks, personal_access_tokens;
  `.execute(db);
}
