import {
  AgentDriverIdSchema,
  BUDGET_USAGE_NO_ACCOUNT,
  type BudgetAccountPlan,
  BudgetAccountPlanSchema,
  type BudgetRates,
  type BudgetUsage,
  type BudgetUsageBreakdownRow,
  BudgetUsageBreakdownRowSchema,
  type BudgetUsageFacets,
  BudgetUsageFacetsSchema,
  type BudgetUsageQuery,
} from '@app/protocol';
import { type RawBuilder, sql } from 'kysely';
import type { DbOrTx } from '../db/database.js';
import { estimatedCost } from './budget-accounting.js';

/** What {@link usageBreakdown} computes besides the filter choices. */
export type BreakdownOutput = 'facets' | 'scope' | 'model' | 'account';

/**
 * Chooses what a report must compute from the retained sources.
 *
 * @remarks
 * The unfiltered `scope` report reads the rollups: it scans the sources only
 * for the filter choices, which a CSV export does not need.
 *
 * @param query - Parsed report query.
 * @param facets - Whether the caller shows the filter choices.
 * @returns The grouping to compute, `facets` for the choices only, or null
 *   to skip the sources.
 */
export function breakdownOutput(query: BudgetUsageQuery, facets: boolean): BreakdownOutput | null {
  if (query.groupBy !== 'scope' || hasUsageFilter(query)) return query.groupBy;
  return facets ? 'facets' : null;
}

/** Rows and filter choices computed from the retained usage sources. */
export interface UsageBreakdown {
  /** Organization, project and member rows (output `scope`), else empty. */
  rows: BudgetUsage['rows'];
  /** Model or account rows (outputs `model` and `account`), else empty. */
  breakdown: BudgetUsageBreakdownRow[];
  /** Models and agent accounts with usage in the month, whatever the filters. */
  facets: BudgetUsageFacets;
}

/**
 * Tells whether a report query narrows the usage with a filter.
 * @param query - Parsed report query.
 * @returns True when a project, member, model or account filter is set.
 */
export function hasUsageFilter(query: BudgetUsageQuery): boolean {
  return (
    query.projectId !== undefined ||
    query.memberId !== undefined ||
    query.model !== undefined ||
    query.accountId !== undefined
  );
}

/**
 * Computes an organization's usage for one UTC month from the retained
 * sources, grouped by scope, model or agent account.
 *
 * @remarks
 * The sources are the ones budget accounting adds up: completed turns the
 * driver reported (their tokens, unless the gateway measured that turn's
 * requests: a `usageSource` of `gateway`, or for unmarked turns of older
 * runners a metered request inside the turn) and model gateway requests (Anthropic's cached input counted as
 * input). A turn carries no model: it takes the session's current one. Its
 * account comes from `agent_account_turn_usage`, a request's from the
 * request. Sources removed by retention or with their session are no longer
 * counted, so totals can be lower than the materialized rollups.
 *
 * @param db - The report's repeatable-read transaction.
 * @param organizationId - Organization whose projects' sessions are counted.
 * @param query - Month, period, filters and grouping.
 * @param rates - Organization rates for the estimated cost, or null.
 * @param output - Grouping to compute, or `facets` for the filter choices only.
 * @param facets - Whether to list the filter choices; false leaves them empty.
 * @returns The grouped rows and the month's filter choices.
 */
export async function usageBreakdown(
  db: DbOrTx,
  organizationId: string,
  query: BudgetUsageQuery,
  rates: BudgetRates | null,
  output: BreakdownOutput,
  facets = true,
): Promise<UsageBreakdown> {
  const firstDay = `${query.month}-01`;
  const start = sql`(${firstDay}::timestamp at time zone 'UTC')`;
  const end = sql`((${firstDay}::timestamp + interval '1 month') at time zone 'UTC')`;
  const date =
    query.period === 'day' ? sql`u.day::text` : sql`date_trunc('month', u.day)::date::text`;
  const filters: RawBuilder<unknown>[] = [sql`true`];
  if (query.projectId !== undefined) filters.push(sql`u.project_id = ${query.projectId}::uuid`);
  if (query.memberId !== undefined) filters.push(sql`u.user_id = ${query.memberId}::uuid`);
  if (query.model !== undefined) filters.push(sql`u.model = ${query.model}`);
  if (query.accountId === BUDGET_USAGE_NO_ACCOUNT) filters.push(sql`u.account_id is null`);
  else if (query.accountId !== undefined)
    filters.push(sql`u.account_id = ${query.accountId}::uuid`);
  const where = sql.join(filters, sql` and `);
  const sums = sql`sum(u.input_tokens) as input_tokens, sum(u.output_tokens) as output_tokens,
    sum(u.turns) as turns, sum(u.requests) as requests`;
  const counts = sql`'inputTokens', g.input_tokens::text, 'outputTokens', g.output_tokens::text,
    'turns', g.turns::text, 'requests', g.requests::text, 'estimatedUsd', g.cost`;
  const grouped = (select: RawBuilder<unknown>) =>
    sql`select r.*, ${estimatedCost(rates)} as cost from (${select}) r`;

  let rows: RawBuilder<unknown> = sql`'[]'::json`;
  if (output === 'scope') {
    rows = sql`(
      with g as (${grouped(sql`
        select ${date} as date,
          case when grouping(u.project_id) = 0 then 'project'
            when grouping(u.user_id) = 0 then 'member' else 'organization' end as scope,
          case when grouping(u.project_id) = 0 then u.project_id
            when grouping(u.user_id) = 0 then u.user_id else ${organizationId}::uuid end as id,
          ${sums}
        from usage u where ${where}
        group by grouping sets ((${date}), (${date}, u.project_id), (${date}, u.user_id))
      `)})
      select coalesce(json_agg(json_build_object(
        'date', g.date, 'scope', g.scope, 'id', g.id,
        'label', case g.scope when 'organization' then org.name
          when 'project' then p.name else usr.email end,
        ${counts}
      ) order by case g.scope when 'organization' then 0 when 'project' then 1 else 2 end,
        g.date, case g.scope when 'organization' then org.name
          when 'project' then p.name else usr.email end, g.id), '[]'::json)
      from g
      join organizations org on org.id = ${organizationId}
      left join projects p on g.scope = 'project' and p.id = g.id
        and p.organization_id = ${organizationId}
      left join organization_members m on g.scope = 'member' and m.user_id = g.id
        and m.organization_id = ${organizationId}
      left join users usr on usr.id = m.user_id
      where g.id is not null
    )`;
  } else if (output === 'model') {
    rows = sql`(
      with g as (${grouped(sql`
        select ${date} as date, u.model, ${sums} from usage u where ${where}
        group by ${date}, u.model
      `)})
      select coalesce(json_agg(json_build_object(
        'date', g.date, 'group', 'model', 'model', g.model, 'accountId', null,
        'label', g.model, 'driver', null, 'provider', null, ${counts}
      ) order by g.date, g.input_tokens + g.output_tokens desc, g.model nulls last), '[]'::json)
      from g
    )`;
  } else if (output === 'account') {
    rows = sql`(
      with g as (${grouped(sql`
        select ${date} as date, u.account_id,
          case when u.account_id is null then u.driver end as driver_key,
          min(u.driver) as driver, ${sums}
        from usage u where ${where}
        group by ${date}, u.account_id, case when u.account_id is null then u.driver end
      `)})
      select coalesce(json_agg(json_build_object(
        'date', g.date, 'group', 'account', 'model', null, 'accountId', g.account_id,
        'label', a.label, 'driver', coalesce(a.agent, g.driver),
        'provider', a.provider, ${counts}
      ) order by g.date, g.input_tokens + g.output_tokens desc, a.label, g.account_id,
        g.driver_key), '[]'::json)
      from g left join agent_accounts a on a.id = g.account_id
    )`;
  }

  const { rows: result } = await sql<{ rows: unknown[]; models: unknown; accounts: unknown }>`
    with usage as materialized (
      select (e.created_at at time zone 'UTC')::date as day, s.project_id::uuid,
        s.owner_id::uuid as user_id, s.model::text, t.account_id::uuid, s.driver::text,
        case when gateway.metered then 0
          else coalesce((e.payload #>> '{usage,inputTokens}')::numeric, 0) end as input_tokens,
        case when gateway.metered then 0
          else coalesce((e.payload #>> '{usage,outputTokens}')::numeric, 0) end as output_tokens,
        1 as turns, 0 as requests
      from sessions s
      join projects p on p.id = s.project_id
      join session_events e on e.session_id = s.id
      left join agent_account_turn_usage t on t.session_id = e.session_id and t.seq = e.seq
      -- The gateway's requests carry a metered turn's tokens. Runners mark such
      -- turns; for older unmarked ones, look for a metered request inside the
      -- turn, as migration 0049 does.
      cross join lateral (
        select coalesce(e.payload->>'usageSource' = 'gateway', exists (
          select 1 from session_events started
          join usage_model_requests r on r.session_id = started.session_id
            and r.started_at >= started.created_at and r.started_at <= e.created_at
            and coalesce(r.input_tokens, r.output_tokens, r.cache_read_input_tokens,
                         r.cache_creation_input_tokens) is not null
          where started.session_id = e.session_id and started.type = 'turn.started'
            and started.seq < e.seq and started.payload->>'turnId' = e.payload->>'turnId'
        )) as metered
      ) gateway
      where p.organization_id = ${organizationId} and s.created_at < ${end}
        and e.type = 'turn.completed' and e.created_at >= ${start} and e.created_at < ${end}
      union all
      select (r.finished_at at time zone 'UTC')::date, s.project_id::uuid, r.user_id::uuid,
        r.model::text, r.account_id::uuid, s.driver::text,
        coalesce(r.input_tokens, 0)::numeric + case when r.api = 'anthropic'
          then coalesce(r.cache_read_input_tokens, 0)::numeric
            + coalesce(r.cache_creation_input_tokens, 0)::numeric else 0 end,
        coalesce(r.output_tokens, 0)::numeric, 0, 1
      from usage_model_requests r
      left join sessions s on s.id = r.session_id
      where r.organization_id = ${organizationId}
        -- Requests finish shortly after they start: the margin keeps the index usable.
        and r.started_at >= ${start} - interval '1 day' and r.started_at < ${end}
        and r.finished_at >= ${start} and r.finished_at < ${end}
    )
    select ${rows} as rows, ${
      facets
        ? sql`(select coalesce(json_agg(distinct u.model order by u.model), '[]'::json)
        from usage u where u.model is not null) as models,
      (select coalesce(json_agg(json_build_object(
          'id', a.id, 'label', a.label, 'driver', a.agent, 'provider', a.provider
        ) order by a.label, a.id), '[]'::json)
        from agent_accounts a where a.id in (select account_id from usage)) as accounts`
        : sql`'[]'::json as models, '[]'::json as accounts`
    }
  `.execute(db);
  const row = result[0];
  const choices = BudgetUsageFacetsSchema.parse({ models: row?.models, accounts: row?.accounts });
  const raw = (row?.rows ?? []) as Record<string, unknown>[];
  if (output === 'scope')
    return { rows: raw as BudgetUsage['rows'], breakdown: [], facets: choices };
  const breakdown = raw.map((entry) =>
    BudgetUsageBreakdownRowSchema.parse({
      ...entry,
      // A session can name a driver this build no longer knows.
      driver: AgentDriverIdSchema.safeParse(entry.driver).data ?? null,
    }),
  );
  return { rows: [], breakdown, facets: choices };
}

/**
 * Reads the latest provider plan limits of the agent accounts the viewer may
 * see: the organization's accounts, and the viewer's personal ones.
 *
 * @remarks
 * Only the plan label and meters leave the server: the snapshot's account
 * label can be the subscription's email address and stays out.
 *
 * @param db - The report's transaction.
 * @param organizationId - Organization whose own accounts are visible.
 * @param viewerId - User whose personal accounts are visible.
 * @param accountIds - Accounts listed in the report.
 * @returns The newest snapshot per visible account, skipping malformed ones.
 */
export async function accountPlans(
  db: DbOrTx,
  organizationId: string,
  viewerId: string,
  accountIds: readonly string[],
): Promise<BudgetAccountPlan[]> {
  if (accountIds.length === 0) return [];
  const { rows } = await sql<{
    accountId: string;
    planLabel: string | null;
    meters: unknown;
    reportedAt: string;
  }>`
    select distinct on (r.account_id) r.account_id as "accountId", r.plan_label as "planLabel",
      r.meters,
      to_char(r.reported_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "reportedAt"
    from usage_reports r
    join agent_accounts a on a.id = r.account_id and not a.removing
    where r.account_id = any(${[...accountIds]}::uuid[]) and r.source_known
      and ((a.user_id is null and a.organization_id = ${organizationId}) or a.user_id = ${viewerId})
    order by r.account_id, r.reported_at desc, r.seq desc, r.session_id desc
  `.execute(db);
  return rows.flatMap((row) => {
    const parsed = BudgetAccountPlanSchema.safeParse({
      ...row,
      reportedAt: row.reportedAt.replace(/000Z$/, 'Z'),
    });
    return parsed.success ? [parsed.data] : [];
  });
}
