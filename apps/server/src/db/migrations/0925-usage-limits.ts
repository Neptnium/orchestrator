import { sql, type Kysely } from 'kysely';

/**
 * Adds the usage facts behind the organization usage insights and the
 * `agent_account` budget scope.
 *
 * @remarks
 * - `usage_facts`: organization usage summed per 15-minute bucket, session,
 *   payer, project, agent account, driver and model. Fifteen minutes divide
 *   every real time zone offset, so reports group by local hour and day in
 *   the organization's time zone exactly. `source` keeps turn rows (written
 *   under the session's lock) apart from gateway request rows, so the two
 *   writers never lock the same row. Written in the same transactions as
 *   `budget_usage_daily` (completed turns and gateway requests), and like it
 *   keeps the identities after a session, project or member is deleted. The
 *   unique index leads with `(organization_id, bucket)`: report ranges are
 *   index scans, never a scan of `session_events`.
 * - `budget_limits` accepts `agent_account` rows (token and USD limits of one
 *   agent account, removed with the account).
 * - The backfill replays the retained sources the same way the usage
 *   breakdown reads them (migration 0049's gateway rule for turns).
 *
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table usage_facts (
      bucket timestamptz not null,
      source text not null check (source in ('turn', 'request')),
      organization_id uuid not null,
      project_id uuid,
      user_id uuid not null,
      session_id uuid,
      account_id uuid,
      driver text,
      model text,
      input_tokens numeric not null default 0,
      output_tokens numeric not null default 0,
      cache_read_tokens numeric not null default 0,
      cache_write_tokens numeric not null default 0,
      turns bigint not null default 0,
      requests bigint not null default 0,
      last_at timestamptz not null,
      constraint usage_facts_key unique nulls not distinct
        (organization_id, bucket, source, session_id, user_id, project_id, account_id, driver, model)
    );
    create index usage_facts_account on usage_facts (organization_id, account_id, bucket)
      where account_id is not null;

    alter table budget_limits drop constraint budget_limits_scope_check;
    alter table budget_limits drop constraint budget_limits_check;
    alter table budget_limits
      add column account_id uuid references agent_accounts(id) on delete cascade;
    alter table budget_limits add constraint budget_limits_scope_check
      check (scope in ('organization', 'project', 'member', 'agent_account'));
    alter table budget_limits add constraint budget_limits_check check (
      (scope = 'organization' and scope_id = organization_id and project_id is null
        and member_id is null and account_id is null)
      or (scope = 'project' and project_id is not distinct from scope_id
        and member_id is null and account_id is null)
      or (scope = 'member' and member_id is not distinct from scope_id
        and project_id is null and account_id is null)
      or (scope = 'agent_account' and account_id is not distinct from scope_id
        and project_id is null and member_id is null)
    );

  `.execute(db);
  await backfillUsageFacts(db);
}

/**
 * Fills `usage_facts` from the retained turns and gateway requests.
 *
 * @remarks
 * One `INSERT ... SELECT`: it only reads `session_events` (append-only),
 * sessions, projects and `usage_model_requests`, so it takes no lock that
 * blocks their writers. Exported for the volume test.
 *
 * @param db - Migration connection.
 */
export async function backfillUsageFacts(db: Kysely<unknown>): Promise<void> {
  await sql`
    insert into usage_facts (bucket, source, organization_id, project_id, user_id, session_id, account_id,
      driver, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      turns, requests, last_at)
    select to_timestamp(floor(extract(epoch from f.at) / 900) * 900), f.source, f.organization_id,
      f.project_id, f.user_id, f.session_id, f.account_id, f.driver, f.model,
      sum(f.input_tokens), sum(f.output_tokens), sum(f.cache_read), sum(f.cache_write),
      sum(f.turns), sum(f.requests), max(f.at)
    from (
      select e.created_at as at, 'turn' as source,
        coalesce(p.organization_id::uuid, key.organization_id::uuid) as organization_id,
        s.project_id::uuid,
        -- A handoff changes the owner in place: keep the turn's recorded payer.
        coalesce(t.user_id::uuid, s.owner_id::uuid) as user_id,
        s.id::uuid as session_id,
        t.account_id::uuid, s.driver::text, s.model::text,
        case when gateway.metered then 0
          else coalesce((e.payload #>> '{usage,inputTokens}')::numeric, 0) end as input_tokens,
        case when gateway.metered then 0
          else coalesce((e.payload #>> '{usage,outputTokens}')::numeric, 0) end as output_tokens,
        0 as cache_read, 0 as cache_write, 1 as turns, 0 as requests
      from session_events e
      join sessions s on s.id = e.session_id
      left join projects p on p.id::text = s.project_id::text
      left join agent_account_turn_usage t on t.session_id = e.session_id and t.seq = e.seq
      -- Sessions without a project organization count under the organization
      -- key they billed.
      left join agent_accounts key on key.id::text = t.account_id::text and key.user_id is null
      -- Migration 0049's rule, with the request looked up first: sessions
      -- without a metered gateway request never scan their earlier events.
      cross join lateral (
        select coalesce(e.payload->>'usageSource' = 'gateway', exists (
          select 1 from usage_model_requests r
          where r.session_id = e.session_id and r.started_at <= e.created_at
            and coalesce(r.input_tokens, r.output_tokens, r.cache_read_input_tokens,
                         r.cache_creation_input_tokens) is not null
            and exists (
              select 1 from session_events started
              where started.session_id = e.session_id and started.type = 'turn.started'
                and started.seq < e.seq and started.payload->>'turnId' = e.payload->>'turnId'
                and r.started_at >= started.created_at
            )
        )) as metered
      ) gateway
      where e.type = 'turn.completed'
        and coalesce(p.organization_id::uuid, key.organization_id::uuid) is not null
      union all
      select r.finished_at, 'request',
        coalesce(r.organization_id::uuid, key.organization_id::uuid), s.project_id::uuid,
        r.user_id::uuid, r.session_id::uuid, r.account_id::uuid, s.driver::text,
        left(r.model, 200)::text,
        coalesce(r.input_tokens, 0)::numeric + case when r.api = 'anthropic'
          then coalesce(r.cache_read_input_tokens, 0)::numeric
            + coalesce(r.cache_creation_input_tokens, 0)::numeric else 0 end,
        coalesce(r.output_tokens, 0)::numeric,
        coalesce(r.cache_read_input_tokens, 0)::numeric,
        coalesce(r.cache_creation_input_tokens, 0)::numeric, 0, 1
      from usage_model_requests r
      left join sessions s on s.id = r.session_id
      left join agent_accounts key on key.id::text = r.account_id::text and key.user_id is null
      where coalesce(r.organization_id::uuid, key.organization_id::uuid) is not null
    ) f
    group by 1, f.source, f.organization_id, f.project_id, f.user_id, f.session_id, f.account_id,
      f.driver, f.model;
  `.execute(db);
}

/**
 * Drops the usage facts and the `agent_account` budget rows.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table usage_facts;
    delete from budget_limits where scope = 'agent_account';
    alter table budget_limits drop constraint budget_limits_check;
    alter table budget_limits drop constraint budget_limits_scope_check;
    alter table budget_limits drop column account_id;
    alter table budget_limits add constraint budget_limits_scope_check
      check (scope in ('organization', 'project', 'member'));
    alter table budget_limits add constraint budget_limits_check check (
      (scope = 'organization' and scope_id = organization_id and project_id is null and member_id is null)
      or (scope = 'project' and project_id is not distinct from scope_id and member_id is null)
      or (scope = 'member' and member_id is not distinct from scope_id and project_id is null)
    );
  `.execute(db);
}
