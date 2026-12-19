import {
  type AgentDriverId,
  type BudgetTarget,
  type UsageCounters,
  type UsageInsights,
  type UsageInsightsQueryInput,
  type UsagePreset,
  type UsageStack,
} from '@app/protocol';
import { AGENT_LABELS } from '../../ui/agents';

/** A period choice: a preset the server resolves, or a custom range. */
export type UsagePeriod = UsagePreset | 'custom';

/** Breakdown tables of the page. */
export const USAGE_TABLES = ['members', 'accounts', 'projects', 'models', 'sessions'] as const;

/** A breakdown table of the page. */
export type UsageTable = (typeof USAGE_TABLES)[number];

/** Filters of the page; each narrows every aggregate. */
export interface UsageFilters {
  projectId?: string;
  memberId?: string;
  accountId?: string;
  provider?: AgentDriverId;
  model?: string;
}

/** Everything the page's controls hold. */
export interface UsageViewState {
  period: UsagePeriod;
  /** Custom range, both dates included (`YYYY-MM-DD`). */
  from: string;
  to: string;
  stackBy: UsageStack;
  filters: UsageFilters;
  table: UsageTable;
}

/**
 * The page's state when it opens: the last 30 days by provider, members first.
 * @returns The initial state.
 */
export function initialUsageView(): UsageViewState {
  return { period: '30d', from: '', to: '', stackBy: 'provider', filters: {}, table: 'members' };
}

/**
 * Builds the insights query of a state.
 * @param state - Page state.
 * @returns The query input, a preset or the custom dates.
 */
export function usageQueryOf(state: UsageViewState): UsageInsightsQueryInput {
  return {
    ...(state.period === 'custom' ? { from: state.from, to: state.to } : { preset: state.period }),
    stackBy: state.stackBy,
    ...state.filters,
  };
}

/**
 * Tells whether a custom range can be sent.
 * @param state - Page state.
 * @returns An error to show, or null when the range is valid.
 */
export function rangeError(state: UsageViewState): string | null {
  if (state.period !== 'custom') return null;
  if (!/^\d{4}-\d\d-\d\d$/.test(state.from) || !/^\d{4}-\d\d-\d\d$/.test(state.to))
    return 'Choose a start and an end date.';
  if (state.from > state.to) return 'The start date is after the end date.';
  if ((Date.parse(state.to) - Date.parse(state.from)) / 86_400_000 >= 366)
    return 'Choose a range of at most 366 days.';
  return null;
}

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat('en-US');

/**
 * Formats a token count compactly ("1.2M").
 * @param value - Exact decimal string or number.
 * @returns The compact count.
 */
export function formatTokens(value: string | number): string {
  return compact.format(Number(value));
}

/**
 * Formats a count in full ("1,234,567").
 * @param value - Exact decimal string or number.
 * @returns The grouped count.
 */
export function formatCount(value: string | number): string {
  return whole.format(Number(value));
}

/**
 * Formats an estimated cost in USD.
 * @param value - Decimal string, or null without rates.
 * @returns `$12.34`, `<$0.01`, or an em dash.
 */
export function formatUsd(value: string | number | null): string {
  if (value === null) return '—';
  const amount = Number(value);
  if (amount > 0 && amount < 0.01) return '<$0.01';
  return `$${amount.toLocaleString('en-US', {
    minimumFractionDigits: amount >= 1000 ? 0 : 2,
    maximumFractionDigits: amount >= 1000 ? 0 : 2,
  })}`;
}

/**
 * Totals tokens of a row: the input budgets count plus the output.
 * @param row - Counters.
 * @returns Input plus output tokens.
 */
export function totalTokens(row: Pick<UsageCounters, 'inputTokens' | 'outputTokens'>): number {
  return Number(row.inputTokens) + Number(row.outputTokens);
}

/**
 * Computes the change from the previous period, for the tiles' trend.
 * @param current - Value of the period.
 * @param previous - Value of the period before.
 * @returns The change in percent, or null when there was nothing before.
 */
export function trendPercent(current: number, previous: number): number | null {
  if (previous <= 0) return null;
  return ((current - previous) / previous) * 100;
}

/**
 * Names a driver for display.
 * @param driver - Driver id, or null.
 * @returns "Claude Code", "Codex", or "Unknown agent".
 */
export function providerLabel(driver: string | null): string {
  return driver !== null && driver in AGENT_LABELS
    ? AGENT_LABELS[driver as AgentDriverId]
    : 'Unknown agent';
}

/**
 * Labels a chart stack key.
 * @param stackBy - Stacking dimension.
 * @param key - Stack key from the server.
 * @param label - Server label (email, project or model name, or the key).
 * @returns The legend label.
 */
export function stackLabel(stackBy: UsageStack, key: string, label: string): string {
  if (key === 'other') return 'Other';
  if (key === 'none') return stackBy === 'project' ? 'No project' : 'Unknown';
  return stackBy === 'provider' ? providerLabel(key) : label;
}

/** One column of the chart: a bucket and its stacked segments, bottom first. */
export interface ChartColumn {
  bucket: string;
  /** Axis label ("14:00", "Dec 9"). */
  label: string;
  total: number;
  segments: { key: string; value: number }[];
}

/**
 * Pivots the series into stacked columns, in the legend's order.
 * @param insights - The report.
 * @param metric - Plotted value: tokens or estimated USD.
 * @returns One column per bucket, empty buckets included, and the largest total.
 */
export function chartColumns(
  insights: Pick<UsageInsights, 'buckets' | 'stacks' | 'series' | 'granularity'>,
  metric: 'tokens' | 'usd',
): { columns: ChartColumn[]; max: number } {
  const values = new Map<string, number>();
  for (const point of insights.series) {
    const value = metric === 'tokens' ? Number(point.tokens) : Number(point.estimatedUsd ?? 0);
    values.set(`${point.bucket}|${point.key}`, value);
  }
  let max = 0;
  const columns = insights.buckets.map((bucket) => {
    const segments = insights.stacks.map(({ key }) => ({
      key,
      value: values.get(`${bucket}|${key}`) ?? 0,
    }));
    const total = segments.reduce((sum, { value }) => sum + value, 0);
    max = Math.max(max, total);
    return { bucket, label: bucketLabel(bucket, insights.granularity), total, segments };
  });
  return { columns, max };
}

const monthDay = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
});

/**
 * Labels a chart bucket.
 * @param bucket - `YYYY-MM-DDTHH:00` or `YYYY-MM-DD`, local to the report.
 * @param granularity - Hour or day.
 * @returns "14:00" or "Dec 9".
 */
export function bucketLabel(bucket: string, granularity: 'hour' | 'day'): string {
  if (granularity === 'hour') return bucket.slice(11, 16);
  return monthDay.format(new Date(`${bucket.slice(0, 10)}T00:00:00Z`));
}

/**
 * Rounds an axis maximum up to a readable step.
 * @param max - Largest value.
 * @returns 1, 2 or 5 times a power of ten, at least `max`.
 */
export function niceMax(max: number): number {
  if (max <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(max));
  for (const step of [1, 2, 5, 10]) if (step * power >= max) return step * power;
  return 10 * power;
}

/** A sortable column key shared by the breakdown tables. */
export type SortKey =
  'name' | 'tokens' | 'input' | 'output' | 'cache' | 'cost' | 'turns' | 'sessions';

/** Sort order of a table. */
export interface SortState {
  key: SortKey;
  direction: 'ascending' | 'descending';
}

/** A row of any breakdown table, reduced to what sorting and CSV need. */
export interface BreakdownRow extends UsageCounters {
  /** Stable key. */
  id: string;
  /** Display name. */
  name: string;
  sessions?: string;
}

/**
 * Sorts breakdown rows by a column.
 * @param rows - Rows.
 * @param sort - Column and direction.
 * @returns A sorted copy.
 */
export function sortRows<T extends BreakdownRow>(rows: readonly T[], sort: SortState): T[] {
  const value = (row: T): number | string => {
    switch (sort.key) {
      case 'name':
        return row.name.toLowerCase();
      case 'tokens':
        return totalTokens(row);
      case 'input':
        return Number(row.inputTokens);
      case 'output':
        return Number(row.outputTokens);
      case 'cache':
        return Number(row.cacheReadTokens) + Number(row.cacheWriteTokens);
      case 'cost':
        return Number(row.estimatedUsd ?? 0);
      case 'turns':
        return Number(row.turns);
      case 'sessions':
        return Number(row.sessions ?? 0);
    }
  };
  const factor = sort.direction === 'ascending' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const left = value(a);
    const right = value(b);
    if (left < right) return -factor;
    if (left > right) return factor;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * Escapes one CSV cell, neutralizing spreadsheet formulas (as the server's export does).
 * @param value - Cell value.
 * @returns The quoted cell when needed.
 */
export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n']/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * Renders the rows of the current table as CSV.
 * @param table - Table shown.
 * @param rows - Its rows, in display order.
 * @returns CSV text with CRLF line endings.
 */
export function breakdownCsv(table: UsageTable, rows: readonly BreakdownRow[]): string {
  const header = [
    table === 'sessions' ? 'session' : table.replace(/s$/, ''),
    'id',
    'input_tokens',
    'output_tokens',
    'cache_read_tokens',
    'cache_write_tokens',
    'turns',
    'gateway_requests',
    'sessions',
    'estimated_usd',
  ];
  const lines = rows.map((row) =>
    [
      row.name,
      row.id,
      row.inputTokens,
      row.outputTokens,
      row.cacheReadTokens,
      row.cacheWriteTokens,
      row.turns,
      row.requests,
      row.sessions ?? '',
      row.estimatedUsd,
    ]
      .map(csvCell)
      .join(','),
  );
  return [header.join(','), ...lines, ''].join('\r\n');
}

/** A configured limit of a target, with its usage in the window. */
export interface LimitUse {
  window: 'day' | 'month';
  unit: 'tokens' | 'usd';
  used: number;
  limit: number;
  percent: number;
}

/**
 * Lists a target's configured token and USD limits with their current use.
 * @param target - Editable scope with its limits and window usage.
 * @returns The limits, most used first.
 */
export function limitUses(target: BudgetTarget): LimitUse[] {
  const { limits, windows } = target;
  const uses: LimitUse[] = [];
  const add = (window: 'day' | 'month', unit: 'tokens' | 'usd', limit: number | null) => {
    if (limit === null) return;
    const raw =
      windows === null
        ? null
        : unit === 'tokens'
          ? window === 'day'
            ? windows.dayTokens
            : windows.monthTokens
          : window === 'day'
            ? windows.dayUsd
            : windows.monthUsd;
    const used = Number(raw ?? 0);
    uses.push({ window, unit, used, limit, percent: (used / limit) * 100 });
  };
  add('day', 'tokens', limits.dailyTokens);
  add('day', 'usd', limits.dailyUsd);
  add('month', 'tokens', limits.monthlyTokens);
  add('month', 'usd', limits.monthlyUsd);
  return uses.sort((a, b) => b.percent - a.percent);
}

/**
 * Describes a limit in a few words ("1M tokens a day").
 * @param use - The limit.
 * @returns The description.
 */
export function limitText(use: Pick<LimitUse, 'window' | 'unit' | 'limit'>): string {
  const amount = use.unit === 'usd' ? formatUsd(use.limit) : `${formatTokens(use.limit)} tokens`;
  return `${amount} ${use.window === 'day' ? 'a day' : 'a month'}`;
}

/** A target's month-end forecast against its monthly limit, if it has one. */
export interface ForecastUse {
  unit: 'tokens' | 'usd';
  /** Forecast in the limit's unit (or tokens without a monthly limit). */
  forecast: number;
  /** The monthly limit, or null when the scope has none. */
  limit: number | null;
  /** Whether the forecast passes the limit. */
  over: boolean;
}

/**
 * Compares a target's month-end forecast with its monthly limit.
 *
 * @remarks
 * A USD limit is compared with the USD forecast, a token limit with the
 * token forecast; with both, the one the forecast passes by the most wins.
 * Without a monthly limit, the token forecast alone.
 *
 * @param target - Editable scope with its window usage.
 * @returns The forecast, or null when the server sent none.
 */
export function forecastUse(target: BudgetTarget): ForecastUse | null {
  const windows = target.windows;
  if (windows === null) return null;
  const uses: ForecastUse[] = [];
  if (target.limits.monthlyTokens !== null) {
    const forecast = Number(windows.forecastTokens);
    uses.push({
      unit: 'tokens',
      forecast,
      limit: target.limits.monthlyTokens,
      over: forecast > target.limits.monthlyTokens,
    });
  }
  if (target.limits.monthlyUsd !== null && windows.forecastUsd !== null) {
    const forecast = Number(windows.forecastUsd);
    uses.push({
      unit: 'usd',
      forecast,
      limit: target.limits.monthlyUsd,
      over: forecast > target.limits.monthlyUsd,
    });
  }
  const ratio = (use: ForecastUse) => (use.limit === null ? 0 : use.forecast / use.limit);
  return (
    uses.sort((a, b) => ratio(b) - ratio(a))[0] ?? {
      unit: 'tokens',
      forecast: Number(windows.forecastTokens),
      limit: null,
      over: false,
    }
  );
}

/**
 * Writes a forecast in a few words ("1.2M of 1M tokens", "$31.20 of $25.00").
 * @param use - The forecast.
 * @returns The text.
 */
export function forecastText(use: ForecastUse): string {
  const amount = (value: number) => (use.unit === 'usd' ? formatUsd(value) : formatTokens(value));
  return use.limit === null
    ? `${amount(use.forecast)} tokens`
    : `${amount(use.forecast)} of ${amount(use.limit)}${use.unit === 'tokens' ? ' tokens' : ''}`;
}
