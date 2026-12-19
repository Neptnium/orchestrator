import {
  AgentDriverIdSchema,
  USAGE_FORECAST_TRAILING_DAYS,
  type UsageForecast,
  BUDGET_USAGE_NO_ACCOUNT,
  type BudgetRates,
  MAX_USAGE_SERIES,
  MAX_USAGE_TOP_SESSIONS,
  type UsageInsights,
  UsageInsightsSchema,
  type UsageInsightsQuery,
  type UsageStack,
} from '@app/protocol';
import { type RawBuilder, sql } from 'kysely';
import type { DbOrTx } from '../db/database.js';
import { sessionMembership } from '../organizations/resource-membership.js';
import { accountPlans } from './usage-breakdown.js';

/** Most rows of the member, project and model tables. */
const MAX_TABLE_ROWS = 500;

/** Everything {@link usageInsights} returns: the insights without the editable targets. */
export type UsageInsightsReport = Omit<UsageInsights, 'targets'>;

const ReportSchema = UsageInsightsSchema.omit({ targets: true });

/**
 * Lists the chart's bucket labels for a range.
 * @param from - First date, `YYYY-MM-DD`.
 * @param to - Last date, included.
 * @returns The 24 local hours of a single day (`2026-12-19T14:00`), else every date.
 */
export function usageBuckets(from: string, to: string): string[] {
  if (from === to) {
    return Array.from({ length: 24 }, (_, hour) => `${from}T${String(hour).padStart(2, '0')}:00`);
  }
  const buckets: string[] = [];
  for (let day = Date.parse(`${from}T00:00:00Z`); ; day += 86_400_000) {
    const date = new Date(day).toISOString().slice(0, 10);
    if (date > to) break;
    buckets.push(date);
  }
  return buckets;
}

/**
 * Shifts a calendar date by whole days.
 * @param date - `YYYY-MM-DD`.
 * @param days - Days to add (negative to go back).
 * @returns The shifted date.
 */
function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

const stackKeys: Readonly<Record<UsageStack, RawBuilder<string>>> = {
  provider: sql`coalesce(f.driver, 'none')`,
  model: sql`coalesce(f.model, 'none')`,
  member: sql`f.user_id::text`,
  project: sql`coalesce(f.project_id::text, 'none')`,
};

/**
 * Resolves a query's range to calendar dates in the report time zone.
 * @param query - Parsed query, with a preset or dates.
 * @param timeZone - Report time zone.
 * @param now - Current time.
 * @returns The first and last dates, both included.
 */
export function usageRange(
  query: Pick<UsageInsightsQuery, 'preset' | 'from' | 'to'>,
  timeZone: string,
  now = new Date(),
): { from: string; to: string } {
  if (query.preset === undefined && query.from !== undefined && query.to !== undefined) {
    return { from: query.from, to: query.to };
  }
  // en-CA writes dates as YYYY-MM-DD.
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  switch (query.preset) {
    case '7d':
      return { from: shiftDate(today, -6), to: today };
    case '30d':
      return { from: shiftDate(today, -29), to: today };
    case 'month':
      return { from: `${today.slice(0, 7)}-01`, to: today };
    default:
      return { from: today, to: today };
  }
}

/**
 * Aggregates an organization's usage facts over a range in its report time zone.
 *
 * @remarks
 * One statement: the range's facts (an index range scan of
 * `usage_facts_key`, which leads with the organization and the bucket) are
 * materialized once, filtered once, and every aggregate reads them. The
 * filter choices come from the unfiltered range; `previous` is the filtered
 * aggregate of the equally long range just before. The chart keeps the
 * {@link MAX_USAGE_SERIES} - 1 largest stacks and folds the rest into
 * `other` when there are more.
 *
 * @param db - The report's repeatable-read transaction.
 * @param organizationId - Tenant.
 * @param input - Range (a preset or dates), stacking and filters.
 * @param rates - Organization rates for the estimated cost, or null.
 * @param timeZone - Report time zone (IANA name or `UTC`).
 * @param viewerId - User whose personal accounts' plan meters are visible.
 * @returns Totals, chart, breakdown tables and filter choices.
 */
export async function usageInsights(
  db: DbOrTx,
  organizationId: string,
  input: UsageInsightsQuery,
  rates: BudgetRates | null,
  timeZone: string,
  viewerId: string,
): Promise<UsageInsightsReport> {
  const query = { ...input, ...usageRange(input, timeZone) };
  const granularity = query.from === query.to ? 'hour' : 'day';
  const days = usageBuckets(query.from, query.to).length;
  const length = granularity === 'hour' ? 1 : days;
  const start = sql`(${query.from}::date::timestamp at time zone ${timeZone})`;
  const stop = sql`((${query.to}::date + 1)::timestamp at time zone ${timeZone})`;
  const previousStart = sql`(${shiftDate(query.from, -length)}::date::timestamp at time zone ${timeZone})`;

  const filters: RawBuilder<unknown>[] = [sql`true`];
  if (query.projectId !== undefined) filters.push(sql`f.project_id = ${query.projectId}::uuid`);
  if (query.memberId !== undefined) filters.push(sql`f.user_id = ${query.memberId}::uuid`);
  if (query.provider !== undefined) filters.push(sql`f.driver = ${query.provider}`);
  if (query.model !== undefined) filters.push(sql`f.model = ${query.model}`);
  if (query.accountId === BUDGET_USAGE_NO_ACCOUNT) filters.push(sql`f.account_id is null`);
  else if (query.accountId !== undefined)
    filters.push(sql`f.account_id = ${query.accountId}::uuid`);
  const where = sql.join(filters, sql` and `);

  const cost = (input: RawBuilder<unknown>, output: RawBuilder<unknown>) =>
    rates === null
      ? sql`null::text`
      : sql`trim_scale((${input} * ${rates.inputUsd}::numeric + ${output} * ${rates.outputUsd}::numeric) / 1000000)::text`;
  const sums = sql`sum(f.input_tokens) as i, sum(f.output_tokens) as o,
    sum(f.cache_read_tokens) as cr, sum(f.cache_write_tokens) as cw,
    sum(f.turns) as t, sum(f.requests) as rq`;
  const counters = sql`'inputTokens', g.i::text, 'outputTokens', g.o::text,
    'cacheReadTokens', g.cr::text, 'cacheWriteTokens', g.cw::text,
    'turns', g.t::text, 'requests', g.rq::text, 'estimatedUsd', ${cost(sql`g.i`, sql`g.o`)}`;
  const iso = (value: RawBuilder<unknown>) =>
    sql`to_char(${value} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
  const totals = (source: RawBuilder<unknown>) => sql`(
    select json_build_object(${counters},
      'sessions', g.sessions::text, 'activeMembers', g.members::text)
    from (
      select coalesce(sum(f.input_tokens), 0) as i, coalesce(sum(f.output_tokens), 0) as o,
        coalesce(sum(f.cache_read_tokens), 0) as cr, coalesce(sum(f.cache_write_tokens), 0) as cw,
        coalesce(sum(f.turns), 0) as t, coalesce(sum(f.requests), 0) as rq,
        count(distinct f.session_id) as sessions, count(distinct f.user_id) as members
      from ${source} f
    ) g
  )`;
  const bucket =
    granularity === 'hour'
      ? sql`to_char(date_trunc('hour', f.bucket at time zone ${timeZone}), 'YYYY-MM-DD"T"HH24:00')`
      : sql`to_char((f.bucket at time zone ${timeZone})::date, 'YYYY-MM-DD')`;
  const stackLabel =
    query.stackBy === 'member'
      ? sql`(select u.email from users u where u.id::text = k.key)`
      : query.stackBy === 'project'
        ? sql`(select p.name from projects p where p.id::text = k.key)`
        : sql`null::text`;

  // Titles and links only for sessions the viewer may read (a member's
  // private chat billing an organization key still counts in the totals).
  const visible = sql<boolean>`coalesce(sessions.id is not null and ${sessionMembership(viewerId)}, false)`;
  const { rows } = await sql<Record<string, unknown>>`
    with r as materialized (
      select * from usage_facts f
      where f.organization_id = ${organizationId}
        and f.bucket >= ${previousStart} and f.bucket < ${stop}
    ),
    f as materialized (select * from r f where f.bucket >= ${start} and ${where}),
    prev as (
      select * from r f where f.bucket < ${start} and ${where}
    ),
    keyed as (
      select ${stackKeys[query.stackBy]} as key, ${bucket} as bucket,
        sum(f.input_tokens + f.output_tokens) as tokens, sum(f.turns) as turns,
        sum(f.input_tokens) as i, sum(f.output_tokens) as o
      from f group by 1, 2
    ),
    ranks as (
      select key, row_number() over (order by sum(tokens) desc, key) as rank,
        count(*) over () as stacks
      from keyed group by key
    ),
    stacked as (
      select k.key as original,
        case when k.stacks <= ${MAX_USAGE_SERIES} or k.rank < ${MAX_USAGE_SERIES}
          then k.key else 'other' end as key, k.rank
      from ranks k
    )
    select
      ${totals(sql`f`)} as totals,
      ${totals(sql`prev`)} as previous,
      (select coalesce(json_agg(json_build_object('key', k.key,
          'label', coalesce(${stackLabel}, k.key)) order by k.rank), '[]'::json)
        from (select key, min(rank) as rank from stacked group by key) k) as stacks,
      (select coalesce(json_agg(json_build_object('bucket', g.bucket, 'key', g.key,
          'tokens', g.tokens::text, 'turns', g.turns::text,
          'estimatedUsd', ${cost(sql`g.i`, sql`g.o`)}) order by g.bucket, g.key), '[]'::json)
        from (
          select s.key, k.bucket, sum(k.tokens) as tokens, sum(k.turns) as turns,
            sum(k.i) as i, sum(k.o) as o
          from keyed k join stacked s on s.original = k.key
          group by s.key, k.bucket
        ) g) as series,
      (select coalesce(json_agg(json_build_object('id', g.user_id, 'label', u.email,
          'name', u.display_name, ${counters}, 'sessions', g.sessions::text,
          'lastActiveAt', ${iso(sql`g.last_at`)}) order by g.i + g.o desc, u.email, g.user_id),
          '[]'::json)
        from (
          select f.user_id, ${sums}, count(distinct f.session_id) as sessions,
            max(f.last_at) as last_at
          from f group by f.user_id order by sum(f.input_tokens + f.output_tokens) desc
          limit ${MAX_TABLE_ROWS}
        ) g left join users u on u.id = g.user_id) as members,
      (select coalesce(json_agg(json_build_object('accountId', g.account_id, 'label', a.label,
          'driver', coalesce(a.agent, g.driver), 'provider', a.provider,
          'owner', case when a.id is null then null
            when a.user_id is null then 'organization' else 'personal' end,
          ${counters}, 'members', g.members::text, 'plan', null)
          order by g.i + g.o desc, a.label, g.account_id, g.driver), '[]'::json)
        from (
          select f.account_id, min(f.driver) as driver, ${sums},
            count(distinct f.user_id) as members
          from f group by f.account_id, case when f.account_id is null then f.driver end
        ) g left join agent_accounts a on a.id = g.account_id) as accounts,
      (select coalesce(json_agg(json_build_object('id', g.project_id, 'label', p.name,
          ${counters}, 'sessions', g.sessions::text, 'members', g.members::text)
          order by g.i + g.o desc, p.name, g.project_id), '[]'::json)
        from (
          select f.project_id, ${sums}, count(distinct f.session_id) as sessions,
            count(distinct f.user_id) as members
          from f where f.project_id is not null group by f.project_id
          order by sum(f.input_tokens + f.output_tokens) desc limit ${MAX_TABLE_ROWS}
        ) g left join projects p on p.id = g.project_id) as projects,
      (select coalesce(json_agg(json_build_object('model', g.model, 'driver', g.driver,
          ${counters}, 'sessions', g.sessions::text)
          order by g.i + g.o desc, g.model nulls last), '[]'::json)
        from (
          select f.model, mode() within group (order by f.driver) as driver, ${sums},
            count(distinct f.session_id) as sessions
          from f group by f.model
          order by sum(f.input_tokens + f.output_tokens) desc limit ${MAX_TABLE_ROWS}
        ) g) as models,
      (select coalesce(json_agg(json_build_object('id', g.session_id,
          'title', case when ${visible} then sessions.name end,
          'visible', ${visible},
          'projectId', g.project_id, 'projectLabel', p.name, 'memberId', g.user_id,
          'memberLabel', u.email, 'driver', g.driver, ${counters},
          'lastActiveAt', ${iso(sql`g.last_at`)}) order by g.i + g.o desc, g.session_id),
          '[]'::json)
        from (
          select f.session_id, min(f.user_id::text)::uuid as user_id,
            min(f.project_id::text)::uuid as project_id, min(f.driver) as driver, ${sums},
            max(f.last_at) as last_at
          from f where f.session_id is not null group by f.session_id
          order by sum(f.input_tokens + f.output_tokens) desc, f.session_id
          limit ${MAX_USAGE_TOP_SESSIONS}
        ) g
        left join sessions on sessions.id = g.session_id
        left join projects p on p.id = g.project_id
        left join users u on u.id = g.user_id) as sessions,
      (select coalesce(json_agg(json_build_object('id', g.project_id, 'label', coalesce(p.name, g.project_id::text))
          order by p.name, g.project_id), '[]'::json)
        from (select distinct project_id from r f where f.bucket >= ${start} and project_id is not null) g
        left join projects p on p.id = g.project_id) as facet_projects,
      (select coalesce(json_agg(json_build_object('id', g.user_id, 'label', coalesce(u.email, g.user_id::text))
          order by u.email, g.user_id), '[]'::json)
        from (select distinct user_id from r f where f.bucket >= ${start}) g
        left join users u on u.id = g.user_id) as facet_members,
      (select coalesce(json_agg(json_build_object('id', a.id, 'label', a.label,
          'driver', a.agent, 'provider', a.provider) order by a.label, a.id), '[]'::json)
        from agent_accounts a
        where a.id in (select account_id from r f where f.bucket >= ${start})) as facet_accounts,
      (select coalesce(json_agg(distinct f.driver order by f.driver), '[]'::json)
        from r f where f.bucket >= ${start} and f.driver is not null) as facet_providers,
      (select coalesce(json_agg(distinct f.model order by f.model), '[]'::json)
        from r f where f.bucket >= ${start} and f.model is not null) as facet_models
  `.execute(db);
  const forecast = await monthForecast(db, organizationId, where, rates, timeZone);
  const row = rows[0] ?? {};
  const driver = (value: unknown) => AgentDriverIdSchema.safeParse(value).data ?? null;
  const fixDriver = <T extends { driver?: unknown }>(entries: unknown): T[] =>
    ((entries ?? []) as T[]).map((entry) => ({ ...entry, driver: driver(entry.driver) }));
  const accounts = fixDriver<{ accountId: string | null; driver: unknown }>(row.accounts);
  const plans = await accountPlans(
    db,
    organizationId,
    viewerId,
    accounts.flatMap(({ accountId }) => accountId ?? []),
  );
  return ReportSchema.parse({
    forecast,
    timeZone,
    preset: input.preset ?? null,
    from: query.from,
    to: query.to,
    granularity,
    stackBy: query.stackBy,
    rates,
    totals: row.totals,
    previous: row.previous,
    buckets: usageBuckets(query.from, query.to),
    stacks: row.stacks,
    series: row.series,
    members: row.members,
    accounts: accounts.map((account) => ({
      ...account,
      plan: plans.find((plan) => plan.accountId === account.accountId) ?? null,
    })),
    projects: row.projects,
    models: fixDriver(row.models),
    sessions: fixDriver(row.sessions),
    facets: {
      projects: row.facet_projects,
      members: row.facet_members,
      accounts: fixDriver(row.facet_accounts).flatMap((account) =>
        account.driver === null ? [] : [account],
      ),
      providers: ((row.facet_providers ?? []) as unknown[]).flatMap((value) => driver(value) ?? []),
      models: row.facet_models,
    },
  });
}

/**
 * Projects the filtered usage to the end of the report time zone's month.
 *
 * @remarks
 * Month to date plus the average of the last
 * {@link USAGE_FORECAST_TRAILING_DAYS} full local days (whatever the month)
 * for each full day left after today.
 *
 * @param db - The report's transaction.
 * @param organizationId - Tenant.
 * @param where - The report's filters over `usage_facts f`.
 * @param rates - Organization rates, or null.
 * @param timeZone - Report time zone.
 * @param now - Current time.
 * @returns The month's forecast.
 */
export async function monthForecast(
  db: DbOrTx,
  organizationId: string,
  where: RawBuilder<unknown>,
  rates: BudgetRates | null,
  timeZone: string,
  now = new Date(),
): Promise<UsageForecast> {
  const { from: today } = usageRange({ preset: 'today' }, timeZone, now);
  const month = `${today.slice(0, 7)}-01`;
  const days = USAGE_FORECAST_TRAILING_DAYS;
  const trailing = shiftDate(today, -days);
  const lastDay = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0));
  const daysLeft = lastDay.getUTCDate() - Number(today.slice(8, 10));
  const local = sql`(f.bucket at time zone ${timeZone})::date`;
  const { rows } = await sql<{
    month_input: string;
    month_output: string;
    trailing_input: string;
    trailing_output: string;
  }>`
    select
      coalesce(sum(f.input_tokens) filter (where ${local} >= ${month}::date
        and ${local} <= ${today}::date), 0) as month_input,
      coalesce(sum(f.output_tokens) filter (where ${local} >= ${month}::date
        and ${local} <= ${today}::date), 0) as month_output,
      coalesce(sum(f.input_tokens) filter (where ${local} >= ${trailing}::date
        and ${local} < ${today}::date), 0) as trailing_input,
      coalesce(sum(f.output_tokens) filter (where ${local} >= ${trailing}::date
        and ${local} < ${today}::date), 0) as trailing_output
    from usage_facts f
    where f.organization_id = ${organizationId}
      and f.bucket >= (least(${month}::date, ${trailing}::date)::timestamp at time zone ${timeZone})
      and ${where}
  `.execute(db);
  const sums = rows[0];
  const value = (text: string | undefined) => Number(text ?? 0);
  const monthIn = value(sums?.month_input);
  const monthOut = value(sums?.month_output);
  const dayIn = value(sums?.trailing_input) / days;
  const dayOut = value(sums?.trailing_output) / days;
  const forecastIn = monthIn + dayIn * daysLeft;
  const forecastOut = monthOut + dayOut * daysLeft;
  return {
    month: today.slice(0, 7),
    monthTokens: String(monthIn + monthOut),
    forecastTokens: String(Math.round(forecastIn + forecastOut)),
    forecastUsd:
      rates === null
        ? null
        : String(
            Math.round(
              ((forecastIn * rates.inputUsd + forecastOut * rates.outputUsd) / 1e6) * 1e6,
            ) / 1e6,
          ),
    dailyAverageTokens: String(Math.round(dayIn + dayOut)),
    daysLeft,
  };
}
