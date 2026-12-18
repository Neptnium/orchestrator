/*
 * Layout adapted from agent-orchestrator's Usage view
 * (frontend/src/renderer/components/usage/UsageView.tsx, UsageSpend.tsx and
 * UsageLimits.tsx), Copyright OrchestratorInc, licensed under the Apache
 * License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0): view
 * tabs on the left and period controls on the right, totals as a stat grid,
 * a ranked breakdown table with share bars and "Show more", plan limit rows
 * with a used percentage and reset time.
 */
import type { BudgetAccountPlan, BudgetUsage } from '@app/protocol';
import type { UseQueryResult } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { errorMessage } from '../../lib/http';
import { useNow } from '../../lib/use-now';
import { AgentBadge } from '../../ui/AgentBadge';
import { Button } from '../../ui/Button';
import { cx } from '../../ui/cx';
import { DropdownTrigger } from '../../ui/DropdownTrigger';
import { IconButton } from '../../ui/IconButton';
import { Menu } from '../../ui/Menu';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { usageMeterRows } from '../session/panels/info/usage-view';
import {
  type FilterChoice,
  filterChoices,
  hasFilters,
  monthName,
  shiftMonth,
  tokenShare,
  type UsageCounters,
  type UsageFilters,
  type UsageItem,
  usageItems,
  type UsageReportState,
  USAGE_TABS,
  usageTotals,
} from './usage-model';

/** Rows shown before "Show more", as upstream's breakdown. */
const BREAKDOWN_ROWS = 10;
const ALL = '*';
const PANEL_ID = 'usage-breakdown-panel';

const counts = new Intl.NumberFormat();
const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });
const dollars = new Intl.NumberFormat(undefined, {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function formatUsd(value: number | null): string {
  if (value === null) return '—';
  return value > 0 && value < 0.01 ? `< ${dollars.format(0.01)}` : dollars.format(value);
}

function formatDay(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/** Props of {@link UsageReport}. */
export interface UsageReportProps {
  /** Month, period, tab and filters. */
  state: UsageReportState;
  /** Replaces the state. */
  onChange: (state: UsageReportState) => void;
  /** The report query for `state` (previous data kept while the next one loads). */
  query: UseQueryResult<BudgetUsage>;
  /** CSV export link for `state`. */
  exportHref: string;
}

/**
 * The organization usage report: grouping tabs, month and granularity,
 * filters, totals and the ranked breakdown, with account plan limits.
 *
 * @param props - See {@link UsageReportProps}.
 * @returns The report section.
 */
export function UsageReport({ state, onChange, query, exportHref }: UsageReportProps) {
  const report = query.data;
  const thisMonth = new Date().toISOString().slice(0, 7);
  const filtered = hasFilters(state.filters);
  const set = (patch: Partial<UsageReportState>) => {
    onChange({ ...state, ...patch });
  };
  const setFilter = (key: keyof UsageFilters, value: string) => {
    const filters: UsageFilters = Object.fromEntries(
      Object.entries(state.filters).filter(([name]) => name !== key),
    );
    if (value !== ALL) filters[key] = value;
    set({ filters });
  };

  return (
    <section className="flex min-w-0 flex-col gap-4" aria-labelledby="usage-heading">
      <h3 id="usage-heading" className="m-0 text-section">
        Consumption
      </h3>
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          label="Group usage by"
          options={USAGE_TABS.map((tab) => ({ ...tab, panelId: PANEL_ID }))}
          value={state.tab}
          onChange={(tab) => {
            set({ tab });
          }}
          className="mobile:w-full mobile:[&>button]:min-h-10 mobile:[&>button]:flex-1 mobile:[&>button]:px-1.5"
        />
        <div className="ml-auto flex flex-wrap items-center gap-1 mobile:ml-0 mobile:w-full">
          <IconButton
            icon="chevron-right"
            label="Previous month"
            size={28}
            iconSize={14}
            className="rotate-180 mobile:size-10"
            onClick={() => {
              set({ month: shiftMonth(state.month, -1) });
            }}
          />
          <span
            className="min-w-[120px] text-center text-ui whitespace-nowrap text-ink tabular-nums mobile:min-w-0 mobile:flex-1"
            aria-live="polite"
          >
            {monthName(state.month)}
          </span>
          <IconButton
            icon="chevron-right"
            label="Next month"
            size={28}
            iconSize={14}
            className="mobile:size-10"
            disabled={state.month >= thisMonth}
            onClick={() => {
              set({ month: shiftMonth(state.month, 1) });
            }}
          />
          <Menu
            label="Rows per"
            items={[
              { value: 'month', label: 'Monthly totals' },
              { value: 'day', label: 'Daily totals' },
            ]}
            value={state.period}
            placement="bottom-end"
            className="min-w-[160px]"
            onSelect={(period) => {
              set({ period });
            }}
            renderTrigger={(props) => (
              <DropdownTrigger {...props} variant="ghost" className="mobile:min-h-10">
                {state.period === 'day' ? 'Daily' : 'Monthly'}
              </DropdownTrigger>
            )}
          />
          <IconButton
            icon="refresh"
            label="Refresh usage"
            size={28}
            iconSize={14}
            className="mobile:size-10"
            disabled={query.isFetching}
            onClick={() => {
              void query.refetch();
            }}
          />
          <a
            className="hov ml-1 inline-flex h-7 items-center rounded-control px-2 text-ui text-ink-2 mobile:ml-auto mobile:min-h-10"
            href={exportHref}
          >
            {state.tab !== 'model' && state.tab !== 'account' && !filtered
              ? 'Export all scopes as CSV'
              : 'Export as CSV'}
          </a>
        </div>
      </div>
      {report !== undefined && (
        <UsageFilterBar
          choices={filterChoices(report, state.filters)}
          filters={state.filters}
          onFilter={setFilter}
          onClear={() => {
            set({ filters: {} });
          }}
        />
      )}
      <div id={PANEL_ID} role="tabpanel" aria-label="Usage breakdown" className="min-w-0">
        {report === undefined ? (
          query.isError ? (
            <UsageError error={query.error} onRetry={query.refetch} retrying={query.isFetching} />
          ) : (
            <UsageSkeleton />
          )
        ) : (
          <>
            {query.isError && (
              <UsageError error={query.error} onRetry={query.refetch} retrying={query.isFetching} />
            )}
            <div
              className={cx(
                'transition-opacity motion-reduce:transition-none',
                query.isPlaceholderData && 'opacity-60',
              )}
            >
              <UsageBody
                report={report}
                state={state}
                onClear={
                  filtered
                    ? () => {
                        set({ filters: {} });
                      }
                    : null
                }
              />
            </div>
          </>
        )}
      </div>
    </section>
  );
}

/**
 * Filter menus: project, member, model and agent account.
 * @param props - Choices, current filters and change handlers.
 * @returns The filter bar.
 */
function UsageFilterBar({
  choices,
  filters,
  onFilter,
  onClear,
}: {
  choices: ReturnType<typeof filterChoices>;
  filters: UsageFilters;
  onFilter: (key: keyof UsageFilters, value: string) => void;
  onClear: () => void;
}) {
  const menus: { key: keyof UsageFilters; label: string; all: string; items: FilterChoice[] }[] = [
    { key: 'projectId', label: 'Project', all: 'All projects', items: choices.projects },
    { key: 'memberId', label: 'Member', all: 'All members', items: choices.members },
    { key: 'model', label: 'Model', all: 'All models', items: choices.models },
    { key: 'accountId', label: 'Agent account', all: 'All accounts', items: choices.accounts },
  ];
  return (
    <div role="group" aria-label="Filters" className="flex min-w-0 flex-wrap items-center gap-1">
      {menus.map(({ key, label, all, items }) => {
        const value = filters[key];
        const selected = items.find((item) => item.value === value);
        return (
          <Menu
            key={key}
            label={`${label} filter`}
            items={[{ value: ALL, label: all }, ...items]}
            value={value ?? ALL}
            className="max-h-72 max-w-[min(360px,90vw)] min-w-[200px] overflow-y-auto"
            onSelect={(next) => {
              onFilter(key, next);
            }}
            renderTrigger={(props) => (
              <DropdownTrigger
                {...props}
                variant="ghost"
                aria-label={`${label}: ${selected?.label ?? all}`}
                className={cx(
                  'max-w-[240px] mobile:min-h-10',
                  value !== undefined && 'bg-surface-2 text-ink',
                )}
              >
                <span className="clip">{selected?.label ?? all}</span>
              </DropdownTrigger>
            )}
          />
        );
      })}
      {hasFilters(filters) && (
        <Button className="h-8 text-ink-3 mobile:min-h-10" onClick={onClear}>
          Clear filters
        </Button>
      )}
    </div>
  );
}

/**
 * Totals, then the ranked breakdown, or the empty state.
 * @param props - Report, state and the clear handler (null without filters).
 * @returns The report body.
 */
function UsageBody({
  report,
  state,
  onClear,
}: {
  report: BudgetUsage;
  state: UsageReportState;
  onClear: (() => void) | null;
}) {
  const items = useMemo(() => usageItems(report, state.tab), [report, state.tab]);
  const totals = useMemo(() => usageTotals(report, state.tab), [report, state.tab]);
  if (items.length === 0) {
    return (
      <div data-usage-empty className="flex flex-col items-center gap-1 py-12 text-center">
        <p className="m-0 text-ui font-medium text-ink">
          {onClear === null
            ? `No usage in ${monthName(state.month)}`
            : 'No usage matches these filters'}
        </p>
        <p className="m-0 max-w-sm text-secondary text-ink-3">
          {onClear === null
            ? "Usage appears here once sessions in this organization's projects complete turns or relay model requests."
            : 'Try another month, or remove a filter.'}
        </p>
        {onClear !== null && (
          <Button className="mt-2" onClick={onClear}>
            Clear filters
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <UsageTotals totals={totals} />
      <UsageBreakdown items={items} totals={totals} state={state} />
    </div>
  );
}

/**
 * Upstream's "Totals" stat grid.
 * @param props - The totals.
 * @returns The grid.
 */
function UsageTotals({ totals }: { totals: UsageCounters }) {
  const stats = [
    ['Total tokens', counts.format(totals.inputTokens + totals.outputTokens)],
    ['Input tokens', counts.format(totals.inputTokens)],
    ['Output tokens', counts.format(totals.outputTokens)],
    ['Turns', counts.format(totals.turns)],
    ['Gateway requests', counts.format(totals.requests)],
    ...(totals.usd === null ? [] : [['Estimated USD', formatUsd(totals.usd)]]),
  ] as const;
  return (
    <section aria-labelledby="usage-totals" className="flex flex-col gap-3">
      <h4 id="usage-totals" className="m-0 text-ui font-medium text-ink">
        Totals
      </h4>
      <dl className="m-0 grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3 lg:grid-cols-6">
        {stats.map(([label, value]) => (
          <div key={label} className="flex min-w-0 flex-col gap-1">
            <dt className="clip text-meta text-ink-3">{label}</dt>
            <dd className="m-0 text-section text-ink tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

const NAME_HEADINGS = {
  project: 'Project',
  member: 'Member',
  model: 'Model',
  account: 'Agent account',
} as const;

/**
 * Ranked rows with share bars, "Show more" past ten rows.
 * @param props - Rows, totals and state.
 * @returns The breakdown table.
 */
function UsageBreakdown({
  items,
  totals,
  state,
}: {
  items: UsageItem[];
  totals: UsageCounters;
  state: UsageReportState;
}) {
  const [showAll, setShowAll] = useState(false);
  const daily = state.period === 'day';
  const priced = totals.usd !== null;
  const shown = showAll ? items : items.slice(0, BREAKDOWN_ROWS);
  const detail = 'mobile:hidden';
  const columns = 4 + (daily ? 1 : 0) + 4 + (priced ? 1 : 0);
  return (
    <section aria-labelledby="usage-breakdown" className="flex min-w-0 flex-col gap-3">
      <h4 id="usage-breakdown" className="m-0 text-ui font-medium text-ink">
        Breakdown
      </h4>
      <div className="min-w-0 overflow-x-auto">
        <table className="w-full border-collapse text-ui tabular-nums">
          <thead>
            <tr className="text-meta text-ink-3">
              <th scope="col" className="w-8 py-2 text-left font-normal mobile:w-6">
                <span className="sr-only">Rank</span>
              </th>
              <th scope="col" className="py-2 text-left font-normal">
                {NAME_HEADINGS[state.tab]}
              </th>
              {daily && (
                <th scope="col" className="w-20 py-2 text-left font-normal">
                  Day
                </th>
              )}
              <th scope="col" className={cx('w-36 py-2 pl-4 text-right font-normal', detail)}>
                Share
              </th>
              <th
                scope="col"
                className="w-28 py-2 pl-4 text-right font-normal mobile:w-auto mobile:pl-3"
              >
                Tokens
              </th>
              {['Input', 'Output', 'Turns', 'Requests'].map((heading) => (
                <th
                  key={heading}
                  scope="col"
                  className={cx('w-24 py-2 pl-4 text-right font-normal', detail)}
                >
                  {heading}
                </th>
              ))}
              {priced && (
                <th
                  scope="col"
                  className="w-24 py-2 pl-4 text-right font-normal mobile:w-auto mobile:pl-3"
                >
                  Est. USD
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {shown.map((item, index) => {
              const share = tokenShare(item.counters, totals);
              return [
                <tr key={item.key} className="border-t border-line">
                  <td className="py-2.5 text-meta text-ink-3">{index + 1}</td>
                  <th scope="row" className="max-w-0 py-2 text-left font-normal">
                    <span className="flex min-w-0 items-center gap-2">
                      {item.driver !== null && <AgentBadge agent={item.driver} decorative />}
                      <span className="flex min-w-0 flex-col">
                        <span
                          title={item.name}
                          className={cx(
                            'clip',
                            item.mono ? 'font-mono text-mono' : '',
                            item.unnamed ? 'text-ink-3' : 'text-ink',
                          )}
                        >
                          {item.name}
                        </span>
                        {item.detail !== null && (
                          <span className="clip text-meta text-ink-3">{item.detail}</span>
                        )}
                      </span>
                    </span>
                  </th>
                  {daily && (
                    <td className="py-2.5 whitespace-nowrap text-ink-2">{formatDay(item.date)}</td>
                  )}
                  <td className={cx('py-2.5 pl-4 text-ink-2', detail)}>
                    <span className="flex items-center justify-end gap-2">
                      <span
                        aria-hidden="true"
                        className="block h-1 w-14 overflow-hidden rounded-pill bg-white/8"
                      >
                        <span
                          className="block h-full rounded-pill bg-ink-3"
                          style={{ width: `${String(Math.min(1, share) * 100)}%` }}
                        />
                      </span>
                      <span className="w-12 text-right">{percent.format(share)}</span>
                    </span>
                  </td>
                  <td className="py-2.5 pl-4 text-right text-ink">
                    {counts.format(item.counters.inputTokens + item.counters.outputTokens)}
                  </td>
                  {[
                    item.counters.inputTokens,
                    item.counters.outputTokens,
                    item.counters.turns,
                    item.counters.requests,
                  ].map((value, column) => (
                    <td key={column} className={cx('py-2.5 pl-4 text-right text-ink-2', detail)}>
                      {counts.format(value)}
                    </td>
                  ))}
                  {priced && (
                    <td className="py-2.5 pl-4 text-right text-ink">
                      {formatUsd(item.counters.usd)}
                    </td>
                  )}
                </tr>,
                item.plan !== null && (
                  <tr key={`${item.key}/plan`} data-usage-plan>
                    <td />
                    <td colSpan={columns - 1} className="pb-3">
                      <PlanLimits plan={item.plan} name={item.name} />
                    </td>
                  </tr>
                ),
              ];
            })}
          </tbody>
        </table>
      </div>
      {items.length > BREAKDOWN_ROWS && (
        <button
          type="button"
          className="hov -ml-1.5 self-start rounded-control border-0 bg-transparent px-1.5 py-0.5 text-meta text-ink-3 mobile:min-h-10"
          aria-expanded={showAll}
          onClick={() => {
            setShowAll((all) => !all);
          }}
        >
          {showAll ? 'Show less' : `Show all ${String(items.length)} rows`}
        </button>
      )}
    </section>
  );
}

/** Fill colour of each of `usageMeterView`'s colours, as in the session Info tab. */
const FILL_CLASS = { blue: 'bg-blue', orange: 'bg-orange', red: 'bg-red' } as const;

/**
 * The account's last reported plan limits: one line per window with its
 * used percentage and reset time (upstream's limit rows).
 *
 * @param props - The plan and the account's name, for the accessible names.
 * @returns The limits, or a note when every window has reset.
 */
function PlanLimits({ plan, name }: { plan: BudgetAccountPlan; name: string }) {
  const now = useNow(60_000);
  const rows = useMemo(() => usageMeterRows(plan.meters, now), [plan.meters, now]);
  return (
    <div
      role="group"
      aria-label={`${name} plan limits`}
      className="flex min-w-0 flex-col gap-1.5 rounded-control border border-line px-3 py-2"
    >
      <p className="m-0 text-meta text-ink-3">
        {plan.planLabel === null ? 'Plan limits' : `${plan.planLabel} plan limits`}
      </p>
      {rows.length === 0 ? (
        <p className="m-0 text-meta text-ink-3">
          No current reading: the reported windows have reset.
        </p>
      ) : (
        <div className="grid grid-cols-[minmax(0,max-content)_minmax(48px,1fr)_max-content_max-content] items-center gap-x-3 gap-y-1 text-secondary mobile:grid-cols-[minmax(0,max-content)_minmax(48px,1fr)_max-content]">
          {rows.map((row) => (
            <div key={row.key} className="contents">
              <span className="clip text-ink-2" title={row.title}>
                {row.title}
              </span>
              <span
                role="img"
                aria-label={row.description}
                className="block h-1.5 overflow-hidden rounded-pill bg-white/8"
              >
                {row.view.fillPercent !== null && row.view.color !== null && (
                  <span
                    className={cx('block h-full rounded-pill', FILL_CLASS[row.view.color])}
                    style={{ width: `${String(row.view.fillPercent)}%` }}
                  />
                )}
              </span>
              <span
                className={cx(
                  'text-right whitespace-nowrap tabular-nums',
                  row.view.tone === 'critical'
                    ? 'text-red'
                    : row.view.tone === 'ahead_of_pace'
                      ? 'text-orange'
                      : 'text-ink-2',
                )}
              >
                {row.used}
              </span>
              <span className="whitespace-nowrap text-ink-3 mobile:hidden">{row.reset}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Error with a retry button; data already shown stays under it.
 * @param props - The error, the retry handler and whether it runs.
 * @returns The alert.
 */
function UsageError({
  error,
  onRetry,
  retrying,
}: {
  error: unknown;
  onRetry: () => unknown;
  retrying: boolean;
}) {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
      <p role="alert" className="m-0 text-secondary text-red">
        Could not load usage: {errorMessage(error)}
      </p>
      <Button
        className="h-8 mobile:min-h-10"
        disabled={retrying}
        onClick={() => {
          void onRetry();
        }}
      >
        Retry
      </Button>
    </div>
  );
}

/** Placeholder rows while the first report loads. */
function UsageSkeleton() {
  return (
    <div role="status" aria-label="Loading usage" className="flex flex-col gap-3 py-2">
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-6">
        {Array.from({ length: 6 }, (_, index) => (
          <span
            key={index}
            className="h-10 animate-pulse rounded-control bg-white/5 motion-reduce:animate-none"
          />
        ))}
      </div>
      {Array.from({ length: 4 }, (_, index) => (
        <span
          key={index}
          className="h-8 animate-pulse rounded-control bg-white/5 motion-reduce:animate-none"
        />
      ))}
    </div>
  );
}
