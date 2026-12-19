import {
  type BudgetRates,
  type BudgetScope,
  USAGE_FORECAST_TRAILING_DAYS,
  USAGE_SPIKE_FACTOR,
  USAGE_SPIKE_MIN_TOKENS,
} from '@app/protocol';
import { type RawBuilder, sql } from 'kysely';
import type { DbOrTx } from '../db/database.js';

/** A scope's month-end forecast and today's spike state, in UTC windows. */
export interface UsageTrend {
  /** Month to date plus the trailing daily average for each day left. */
  forecastTokens: string;
  /** The same in estimated USD, or null without rates. */
  forecastUsd: string | null;
  /** Average tokens a day over the trailing full days. */
  dailyAverageTokens: string;
  /** Tokens today (UTC). */
  dayTokens: string;
  /** Whether today exceeds {@link USAGE_SPIKE_FACTOR} times the daily average. */
  spike: boolean;
}

/** The UTC month the forecast projects, with the day and what is left. */
export interface ForecastCalendar {
  /** First day of the UTC month, `YYYY-MM-DD`. */
  month: string;
  /** The UTC day, `YYYY-MM-DD`. */
  day: string;
  /** Full days left in the month after today. */
  daysLeft: number;
}

/**
 * Projects every scope's month-end usage and flags today's spikes.
 *
 * @remarks
 * Simple and explainable: month to date, plus the average of the
 * {@link USAGE_FORECAST_TRAILING_DAYS} full days before today (whatever the
 * month) for each day left after today. A spike is a day above
 * {@link USAGE_SPIKE_FACTOR} times that average, once the day reaches
 * {@link USAGE_SPIKE_MIN_TOKENS} and the average is not zero. Windows are
 * UTC days and months, those of the limits; the sources are the ones limits
 * read (`budget_usage_daily` for the organization, projects and members,
 * `usage_facts` for agent accounts).
 *
 * @param db - Connection or transaction.
 * @param organizationId - Tenant.
 * @param rates - Organization rates, or null (no USD forecast).
 * @param now - Current time; the database clock by default.
 * @returns The calendar and the trends keyed by `scope/id`; a scope without
 *   usage in the month or the trailing days is absent.
 */
export async function usageTrends(
  db: DbOrTx,
  organizationId: string,
  rates: BudgetRates | null,
  now?: Date,
): Promise<{ calendar: ForecastCalendar; trends: Map<string, UsageTrend> }> {
  const clock = now === undefined ? sql`clock_timestamp()` : sql`${now.toISOString()}::timestamptz`;
  const { rows: calendars } = await sql<ForecastCalendar>`
    select to_char(date_trunc('month', now), 'YYYY-MM-DD') as month,
      to_char(now, 'YYYY-MM-DD') as day,
      (extract(day from date_trunc('month', now) + interval '1 month - 1 day')
        - extract(day from now))::int as "daysLeft"
    from (select ${clock} at time zone 'UTC' as now) c
  `.execute(db);
  const calendar = calendars[0];
  if (calendar === undefined) throw new Error('Missing forecast calendar');
  const month = sql`${calendar.month}::date`;
  const today = sql`${calendar.day}::date`;
  const days = USAGE_FORECAST_TRAILING_DAYS;
  const from = sql`least(${month}, ${today} - ${days}::int)`;
  const sums = (date: RawBuilder<unknown>) => sql`
    coalesce(sum(input_tokens) filter (where ${date} >= ${month}
      and ${date} <= ${today}), 0) as month_input,
    coalesce(sum(output_tokens) filter (where ${date} >= ${month}
      and ${date} <= ${today}), 0) as month_output,
    coalesce(sum(input_tokens) filter (where ${date} >= ${today} - ${days}::int
      and ${date} < ${today}), 0) as trailing_input,
    coalesce(sum(output_tokens) filter (where ${date} >= ${today} - ${days}::int
      and ${date} < ${today}), 0) as trailing_output,
    coalesce(sum(input_tokens + output_tokens) filter (where ${date} = ${today}), 0) as day_tokens`;
  const daily = sums(sql`day`);
  const bucketDay = sql`(bucket at time zone 'UTC')::date`;
  const usd = (input: RawBuilder<unknown>, output: RawBuilder<unknown>) =>
    rates === null
      ? sql`null::text`
      : sql`trim_scale(round((${input} * ${rates.inputUsd}::numeric
          + ${output} * ${rates.outputUsd}::numeric) / 1000000, 6))::text`;
  const left = sql`${calendar.daysLeft}::numeric / ${days}`;
  const { rows } = await sql<UsageTrend & { scope: BudgetScope; id: string }>`
    with d as (
      select * from budget_usage_daily
      where organization_id = ${organizationId} and day >= ${from}
    ),
    s as (
      select 'organization' as scope, ${organizationId}::uuid as id, ${daily} from d
      union all
      select 'project', project_id, ${daily} from d where project_id is not null group by project_id
      union all
      select 'member', user_id, ${daily} from d group by user_id
      union all
      select 'agent_account', account_id, ${sums(bucketDay)}
      from usage_facts
      where organization_id = ${organizationId} and account_id is not null
        and bucket >= ${from}::timestamp at time zone 'UTC'
      group by account_id
    )
    select scope, id,
      round(month_input + month_output + (trailing_input + trailing_output) * ${left})::text
        as "forecastTokens",
      ${usd(
        sql`(month_input + trailing_input * ${left})`,
        sql`(month_output + trailing_output * ${left})`,
      )} as "forecastUsd",
      round((trailing_input + trailing_output) / ${days})::text as "dailyAverageTokens",
      day_tokens::text as "dayTokens",
      (trailing_input + trailing_output > 0 and day_tokens >= ${USAGE_SPIKE_MIN_TOKENS}
        and day_tokens * ${days} > (trailing_input + trailing_output) * ${USAGE_SPIKE_FACTOR})
        as spike
    from s
  `.execute(db);
  return {
    calendar,
    trends: new Map(rows.map(({ scope, id, ...trend }) => [`${scope}/${id}`, trend])),
  };
}
