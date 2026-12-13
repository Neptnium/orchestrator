import { type Kysely, sql } from 'kysely';

/**
 * Adds organization caps, durable daily usage, reporting rollups and their refresh queue.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table sandboxes add column organization_id uuid references organizations(id) on delete set null;
    update sandboxes b set organization_id = p.organization_id
      from sessions s join projects p on p.id = s.project_id
      where s.sandbox_id = b.id;
    create index sandboxes_organization_budget_idx on sandboxes (organization_id, owner_id, status)
      where organization_id is not null;

    create table budget_limits (
      organization_id uuid not null references organizations(id) on delete cascade,
      scope text not null check (scope in ('organization', 'project', 'member')),
      scope_id uuid not null,
      project_id uuid references projects(id) on delete cascade,
      member_id uuid,
      settings jsonb not null,
      primary key (organization_id, scope, scope_id),
      foreign key (organization_id, member_id)
        references organization_members(organization_id, user_id) on delete cascade,
      check (
        (scope = 'organization' and scope_id = organization_id and project_id is null and member_id is null)
        or (scope = 'project' and project_id is not distinct from scope_id and member_id is null)
        or (scope = 'member' and member_id is not distinct from scope_id and project_id is null)
      )
    );

    -- Dimension identities survive deletion of a session, project or member.
    create table budget_usage_daily (
      day date not null,
      organization_id uuid,
      project_id uuid,
      user_id uuid not null,
      input_tokens numeric not null,
      output_tokens numeric not null,
      turns bigint not null,
      requests bigint not null,
      unique nulls not distinct (organization_id, day, project_id, user_id)
    );
    create table budget_usage_pending (
      month date not null,
      organization_id uuid,
      unique nulls not distinct (month, organization_id)
    );
    create table budget_usage_rollups (
      period text not null check (period in ('day', 'month')),
      start_date date not null,
      organization_id uuid,
      scope text not null check (scope in ('organization', 'project', 'member')),
      scope_id uuid not null,
      input_tokens numeric not null,
      output_tokens numeric not null,
      turns bigint not null,
      requests bigint not null,
      unique nulls not distinct (organization_id, period, start_date, scope, scope_id)
    );

    -- Old records have no gateway marker. A gateway request during the turn
    -- supplies its tokens in place of the runner's cumulative turn reading.
    insert into budget_usage_daily
    with turn_usage as (
      select (e.created_at at time zone 'UTC')::date as day, p.organization_id, s.project_id,
        s.owner_id as user_id, 1 as turns, 0 as requests,
        case when coalesce(gateway.used, false) then 0
          else coalesce((e.payload #>> '{usage,inputTokens}')::numeric, 0) end as input_tokens,
        case when coalesce(gateway.used, false) then 0
          else coalesce((e.payload #>> '{usage,outputTokens}')::numeric, 0) end as output_tokens
      from session_events e join sessions s on s.id = e.session_id
      left join projects p on p.id = s.project_id
      left join lateral (
        select true as used from session_events started
        join usage_model_requests r on r.session_id = started.session_id
          and r.started_at >= started.created_at and r.started_at <= e.created_at
          and coalesce(r.input_tokens, r.output_tokens, r.cache_read_input_tokens,
                       r.cache_creation_input_tokens) is not null
        where started.session_id = e.session_id and started.type = 'turn.started'
          and started.seq < e.seq and started.payload->>'turnId' = e.payload->>'turnId'
        limit 1
      ) gateway on true
      where e.type = 'turn.completed'
    ), gateway_usage as (
      select (r.finished_at at time zone 'UTC')::date as day, p.organization_id, s.project_id,
        r.user_id, 0 as turns, 1 as requests,
        coalesce(r.input_tokens, 0)::numeric + case when r.api = 'anthropic'
          then coalesce(r.cache_read_input_tokens, 0)::numeric
             + coalesce(r.cache_creation_input_tokens, 0)::numeric else 0 end as input_tokens,
        coalesce(r.output_tokens, 0)::numeric as output_tokens
      from usage_model_requests r left join sessions s on s.id = r.session_id
      left join projects p on p.id = s.project_id
    )
    select day, organization_id, project_id, user_id, sum(input_tokens), sum(output_tokens),
      sum(turns), sum(requests)
    from (select * from turn_usage union all select * from gateway_usage) usage
    group by day, organization_id, project_id, user_id;

    insert into budget_usage_pending
      select distinct date_trunc('month', day::timestamp)::date, organization_id
      from budget_usage_daily;
  `.execute(db);
}

/**
 * Removes the organization usage and budget tables and sandbox attribution.
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table budget_usage_rollups, budget_usage_pending, budget_usage_daily, budget_limits;
    alter table sandboxes drop column organization_id;
  `.execute(db);
}
