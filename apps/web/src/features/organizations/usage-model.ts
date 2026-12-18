import {
  BUDGET_USAGE_NO_ACCOUNT,
  budgetUsageSearch,
  type AgentDriverId,
  type BudgetAccountPlan,
  type BudgetUsage,
  type BudgetUsageGroup,
} from '@app/protocol';
import { AGENT_LABELS } from '../../ui/agents';

/** Grouping tabs of the usage report, in display order. */
export const USAGE_TABS = [
  { value: 'project', label: 'Projects' },
  { value: 'member', label: 'Members' },
  { value: 'model', label: 'Models' },
  { value: 'account', label: 'Accounts' },
] as const;

/** A grouping tab of the usage report. */
export type UsageTab = (typeof USAGE_TABS)[number]['value'];

/** Filters of the usage report; an absent key shows everything. */
export interface UsageFilters {
  projectId?: string;
  memberId?: string;
  model?: string;
  /** An account ID, or `BUDGET_USAGE_NO_ACCOUNT`. */
  accountId?: string;
}

/** Everything that selects what the usage report shows. */
export interface UsageReportState {
  /** UTC month, `YYYY-MM`. */
  month: string;
  /** Row granularity. */
  period: 'day' | 'month';
  tab: UsageTab;
  filters: UsageFilters;
}

/**
 * The report's initial state: this UTC month, totals per month, by project.
 * @param now - Current time, in epoch milliseconds.
 * @returns The state.
 */
export function initialUsageState(now = Date.now()): UsageReportState {
  return {
    month: new Date(now).toISOString().slice(0, 7),
    period: 'month',
    tab: 'project',
    filters: {},
  };
}

/**
 * Server grouping behind a tab: projects and members are both scope rows.
 * @param tab - Selected tab.
 * @returns The `groupBy` value.
 */
export function usageGroupFor(tab: UsageTab): BudgetUsageGroup {
  return tab === 'project' || tab === 'member' ? 'scope' : tab;
}

/**
 * Query string of the report and its export for a state.
 * @param state - Month, period, tab and filters.
 * @returns The search string, without `?`.
 */
export function usageSearchFor(state: UsageReportState): string {
  return budgetUsageSearch({
    month: state.month,
    period: state.period,
    groupBy: usageGroupFor(state.tab),
    ...state.filters,
  });
}

/**
 * Tells whether any filter is set.
 * @param filters - The filters.
 * @returns True when one narrows the report.
 */
export function hasFilters(filters: UsageFilters): boolean {
  return Object.values(filters).some((value) => value !== undefined);
}

/**
 * Moves a `YYYY-MM` month.
 * @param month - The month.
 * @param delta - Months to add (negative to go back).
 * @returns The new month.
 */
export function shiftMonth(month: string, delta: number): string {
  const [year = 1970, index = 1] = month.split('-').map(Number);
  return new Date(Date.UTC(year, index - 1 + delta, 1)).toISOString().slice(0, 7);
}

/**
 * Names a `YYYY-MM` month ("December 2026").
 * @param month - The month.
 * @param locale - Locale; the browser's by default.
 * @returns The name.
 */
export function monthName(month: string, locale?: string): string {
  return new Date(`${month}-01T00:00:00Z`).toLocaleDateString(locale, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/** Counters of a row or of the totals, as exact integers. */
export interface UsageCounters {
  inputTokens: bigint;
  outputTokens: bigint;
  turns: bigint;
  requests: bigint;
  /** Estimated USD, or null when the organization sets no rates. */
  usd: number | null;
}

/** One row of the breakdown table. */
export interface UsageItem {
  /** Unique key within the table. */
  key: string;
  /** `YYYY-MM-DD` of the day or month. */
  date: string;
  /** What the row counts (project, email, model or account label). */
  name: string;
  /** Second line: agent and provider of an account row; null otherwise. */
  detail: string | null;
  /** Whether the name stands in for an unknown one (shown dimmer). */
  unnamed: boolean;
  /** Agent badge of an account row; null otherwise. */
  driver: AgentDriverId | null;
  /** Monospace name (models). */
  mono: boolean;
  counters: UsageCounters;
  /** Plan limits drawn under the account's first row; null otherwise. */
  plan: BudgetAccountPlan | null;
}

type CountedRow = Pick<
  BudgetUsage['rows'][number],
  'inputTokens' | 'outputTokens' | 'turns' | 'requests' | 'estimatedUsd'
>;

function countersOf(row: CountedRow): UsageCounters {
  return {
    inputTokens: BigInt(row.inputTokens),
    outputTokens: BigInt(row.outputTokens),
    turns: BigInt(row.turns),
    requests: BigInt(row.requests),
    usd: row.estimatedUsd === null ? null : Number(row.estimatedUsd),
  };
}

function compareTokens(a: UsageCounters, b: UsageCounters): number {
  const difference = a.inputTokens + a.outputTokens - (b.inputTokens + b.outputTokens);
  return difference > 0n ? 1 : difference < 0n ? -1 : 0;
}

/** Provider names of API key accounts. */
const PROVIDER_LABELS = { anthropic: 'Anthropic API', openai: 'OpenAI API' } as const;

/**
 * Builds the table rows of a tab from a report.
 *
 * @remarks
 * Rows are ranked like the server's model and account rows: by date, then
 * by tokens (input plus output), largest first. The API orders scope rows by
 * label, which would hide a large consumer behind "Show all".
 *
 * @param report - The report, already grouped for the tab.
 * @param tab - Selected tab.
 * @returns The rows, by date then tokens.
 */
export function usageItems(report: BudgetUsage, tab: UsageTab): UsageItem[] {
  if (tab === 'project' || tab === 'member') {
    return report.rows
      .filter((row) => row.scope === tab)
      .map((row) => ({
        key: `${row.date}/${row.id}`,
        date: row.date,
        name: row.label ?? (tab === 'project' ? 'Deleted project' : 'Former member'),
        detail: null,
        unnamed: row.label === null,
        driver: null,
        mono: false,
        counters: countersOf(row),
        plan: null,
      }))
      .sort((a, b) => a.date.localeCompare(b.date) || compareTokens(b.counters, a.counters));
  }
  const planned = new Set<string>();
  return report.breakdown.map((row) => {
    const base = { date: row.date, counters: countersOf(row), detail: null, driver: null };
    if (tab === 'model') {
      return {
        ...base,
        key: `${row.date}/${row.model ?? ''}`,
        name: row.model ?? 'Unknown model',
        unnamed: row.model === null,
        mono: row.model !== null,
        plan: null,
      };
    }
    const agent = row.driver === null ? null : AGENT_LABELS[row.driver];
    const provider = row.provider === null ? null : PROVIDER_LABELS[row.provider];
    const plan =
      row.accountId === null || planned.has(row.accountId)
        ? null
        : (report.plans.find(({ accountId }) => accountId === row.accountId) ?? null);
    if (plan !== null) planned.add(plan.accountId);
    return {
      ...base,
      key: `${row.date}/${row.accountId ?? `driver:${row.driver ?? ''}`}`,
      name: row.accountId === null ? 'No agent account' : (row.label ?? 'Removed account'),
      detail:
        [agent, provider ?? (row.accountId === null ? 'server credential' : null)]
          .filter((part) => part !== null)
          .join(' · ') || null,
      unnamed: row.accountId === null || row.label === null,
      driver: row.driver,
      mono: false,
      plan,
    };
  });
}

/**
 * Adds up the report's usage for the tab's filters.
 * @param report - The report.
 * @param tab - Selected tab: scope tabs read the organization rows.
 * @returns The totals.
 */
export function usageTotals(report: BudgetUsage, tab: UsageTab): UsageCounters {
  const rows =
    tab === 'project' || tab === 'member'
      ? report.rows.filter((row) => row.scope === 'organization')
      : report.breakdown;
  return rows.map(countersOf).reduce<UsageCounters>(
    (total, row) => ({
      inputTokens: total.inputTokens + row.inputTokens,
      outputTokens: total.outputTokens + row.outputTokens,
      turns: total.turns + row.turns,
      requests: total.requests + row.requests,
      usd: total.usd === null || row.usd === null ? null : total.usd + row.usd,
    }),
    {
      inputTokens: 0n,
      outputTokens: 0n,
      turns: 0n,
      requests: 0n,
      usd: report.rates === null ? null : 0,
    },
  );
}

/**
 * Share of the total tokens a row holds.
 * @param counters - The row.
 * @param total - The totals.
 * @returns A fraction from 0 to 1.
 */
export function tokenShare(counters: UsageCounters, total: UsageCounters): number {
  const all = total.inputTokens + total.outputTokens;
  if (all === 0n) return 0;
  // Ten-thousandths keep the division in integers, then a float for display.
  return Number(((counters.inputTokens + counters.outputTokens) * 10_000n) / all) / 10_000;
}

/** One choice of a filter menu. */
export interface FilterChoice {
  value: string;
  label: string;
}

/** The filter menus' choices, from the report's targets and facets. */
export interface FilterChoices {
  projects: FilterChoice[];
  members: FilterChoice[];
  models: FilterChoice[];
  accounts: FilterChoice[];
}

/**
 * Lists every filter's choices, keeping a selected value the month no longer lists.
 * @param report - The report.
 * @param filters - Current filters.
 * @returns The choices, without the "All" entry.
 */
export function filterChoices(report: BudgetUsage, filters: UsageFilters): FilterChoices {
  const targets = (scope: 'project' | 'member') =>
    report.targets
      .filter((target) => target.scope === scope)
      .map(({ id, label }) => ({ value: id, label }));
  const keep = (choices: FilterChoice[], value: string | undefined, label: string) =>
    value === undefined || choices.some((choice) => choice.value === value)
      ? choices
      : [...choices, { value, label }];
  return {
    projects: keep(targets('project'), filters.projectId, 'Deleted project'),
    members: keep(targets('member'), filters.memberId, 'Former member'),
    models: keep(
      report.facets.models.map((model) => ({ value: model, label: model })),
      filters.model,
      filters.model ?? '',
    ),
    accounts: keep(
      [
        ...report.facets.accounts.map(({ id, label, driver }) => ({
          value: id,
          label: `${label} · ${AGENT_LABELS[driver]}`,
        })),
        { value: BUDGET_USAGE_NO_ACCOUNT, label: 'No agent account' },
      ],
      filters.accountId,
      'Removed account',
    ),
  };
}
