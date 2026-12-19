import {
  type BudgetAccountPlan,
  type BudgetScope,
  type BudgetTarget,
  USAGE_FORECAST_TRAILING_DAYS,
  USAGE_SPIKE_FACTOR,
  type UsageInsights,
} from '@app/protocol';
import { Link } from '@tanstack/react-router';
import { type ReactNode, useMemo, useState } from 'react';
import { useNow } from '../../lib/use-now';
import { AgentBadge } from '../../ui/AgentBadge';
import { AGENT_LABELS, type AgentKind } from '../../ui/agents';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { usageMeterRows } from '../session/panels/info/usage-view';
import {
  type BreakdownRow,
  formatCount,
  formatTokens,
  formatUsd,
  limitText,
  limitUses,
  providerLabel,
  type SortKey,
  type SortState,
  sortRows,
  totalTokens,
  type UsageFilters,
  type UsageTable,
  forecastText,
  forecastUse,
} from './model';

/** A row of the current table with what its cells need. */
export interface TableRow extends BreakdownRow {
  /** Second line under the name (email, project, owner), or null. */
  detail: string | null;
  driver?: AgentKind | null;
  /** Filter a click on the name applies (drill-down), or null. */
  drill: { filters: UsageFilters; table: UsageTable } | null;
  /** Session page link, for the sessions table. */
  sessionId?: string;
  /** Editable limit scope of the row, or null. */
  target: BudgetTarget | null;
  plan?: BudgetAccountPlan | null;
  extra?: string;
}

/**
 * Builds the rows of one table from the report.
 * @param insights - The report.
 * @param table - Table shown.
 * @returns Its rows, with their drill-down and limit target.
 */
export function tableRows(insights: UsageInsights, table: UsageTable): TableRow[] {
  const target = (scope: BudgetScope, id: string | null) =>
    id === null
      ? null
      : (insights.targets.find((entry) => entry.scope === scope && entry.id === id) ?? null);
  switch (table) {
    case 'members':
      return insights.members.map((row) => ({
        ...row,
        name: row.name ?? row.label ?? 'Former member',
        detail: row.name === null ? null : row.label,
        drill: { filters: { memberId: row.id }, table: 'projects' },
        target: target('member', row.id),
      }));
    case 'accounts':
      return insights.accounts.map((row) => ({
        ...row,
        id: row.accountId ?? `none:${row.driver ?? ''}`,
        name: row.label ?? (row.accountId === null ? 'Server environment' : 'Removed account'),
        detail:
          row.owner === 'organization'
            ? 'Organization key'
            : row.owner === 'personal'
              ? 'Personal account'
              : `${providerLabel(row.driver)} without an account`,
        driver: row.driver,
        drill: {
          filters: row.accountId === null ? { accountId: 'none' } : { accountId: row.accountId },
          table: 'members',
        },
        target: target('agent_account', row.accountId),
        plan: row.plan,
        extra: `${formatCount(row.members)} ${row.members === '1' ? 'member' : 'members'}`,
      }));
    case 'projects':
      return insights.projects.map((row) => ({
        ...row,
        name: row.label ?? 'Deleted project',
        detail: `${formatCount(row.members)} ${row.members === '1' ? 'member' : 'members'}`,
        drill: { filters: { projectId: row.id }, table: 'members' },
        target: target('project', row.id),
      }));
    case 'models':
      return insights.models.map((row) => ({
        ...row,
        id: row.model ?? 'unknown',
        name: row.model ?? 'Unknown model',
        detail: row.driver === null ? null : AGENT_LABELS[row.driver],
        driver: row.driver,
        drill: row.model === null ? null : { filters: { model: row.model }, table: 'members' },
        target: null,
      }));
    case 'sessions':
      return insights.sessions.map((row) => ({
        ...row,
        name: row.visible ? (row.title ?? 'Untitled session') : 'Private chat',
        detail: [row.projectLabel, row.memberLabel].filter(Boolean).join(' · ') || null,
        driver: row.driver,
        drill: null,
        ...(row.visible ? { sessionId: row.id } : {}),
        target: null,
        sessions: undefined,
      }));
  }
}

/** Props of {@link UsageTableView}. */
export interface UsageTableViewProps {
  table: UsageTable;
  rows: readonly TableRow[];
  /** Total tokens of the period, the share bars' 100 %. */
  totalTokens: number;
  hasRates: boolean;
  sort: SortState;
  onSort: (sort: SortState) => void;
  onDrill: (drill: NonNullable<TableRow['drill']>, name: string) => void;
  /** Opens the limits dialog of a row; absent for viewers who cannot manage. */
  onEditLimits?: (target: BudgetTarget) => void;
}

interface Column {
  key: string;
  header: string;
  sort?: SortKey;
  align?: 'right';
  className?: string;
  cell: (row: TableRow) => ReactNode;
}

const NAMES: Readonly<Record<UsageTable, string>> = {
  members: 'Member',
  accounts: 'Agent account',
  projects: 'Project',
  models: 'Model',
  sessions: 'Session',
};

/**
 * One breakdown table: sortable columns, share bars, drill-down and limits.
 * @param props - Rows, sort order and actions.
 * @returns The table, scrollable sideways on narrow screens.
 */
export function UsageTableView({
  table,
  rows,
  totalTokens: total,
  hasRates,
  sort,
  onSort,
  onDrill,
  onEditLimits,
}: UsageTableViewProps) {
  const sorted = useMemo(() => sortRows(rows, sort), [rows, sort]);
  const limited = table === 'members' || table === 'accounts' || table === 'projects';
  const columns: Column[] = [
    {
      key: 'name',
      header: NAMES[table],
      sort: 'name',
      className: 'min-w-56',
      cell: (row) => <NameCell row={row} onDrill={onDrill} />,
    },
    {
      key: 'tokens',
      header: 'Tokens',
      sort: 'tokens',
      className: 'min-w-40',
      cell: (row) => <ShareCell value={totalTokens(row)} total={total} />,
    },
    // The accounts table shows plan meters instead of the input and output split.
    ...(table === 'accounts'
      ? []
      : [
          {
            key: 'input',
            header: 'Input',
            sort: 'input' as const,
            align: 'right' as const,
            className: 'mobile:hidden',
            cell: (row: TableRow) => formatTokens(row.inputTokens),
          },
          {
            key: 'output',
            header: 'Output',
            sort: 'output' as const,
            align: 'right' as const,
            className: 'mobile:hidden',
            cell: (row: TableRow) => formatTokens(row.outputTokens),
          },
        ]),
    ...(table === 'accounts' || table === 'models'
      ? [
          {
            key: 'cache',
            header: 'Cache',
            sort: 'cache' as const,
            align: 'right' as const,
            className: 'mobile:hidden',
            cell: (row: TableRow) =>
              formatTokens(Number(row.cacheReadTokens) + Number(row.cacheWriteTokens)),
          },
        ]
      : []),
    ...(hasRates
      ? [
          {
            key: 'cost',
            header: 'Est. cost',
            sort: 'cost' as const,
            align: 'right' as const,
            cell: (row: TableRow) => formatUsd(row.estimatedUsd),
          },
        ]
      : []),
    {
      key: 'turns',
      header: 'Turns',
      sort: 'turns',
      align: 'right',
      cell: (row) => formatCount(row.turns),
    },
    ...(table !== 'sessions' && table !== 'accounts'
      ? [
          {
            key: 'sessions',
            header: 'Sessions',
            sort: 'sessions' as const,
            align: 'right' as const,
            className: 'mobile:hidden',
            cell: (row: TableRow) => formatCount(row.sessions ?? 0),
          },
        ]
      : []),
    ...(table === 'accounts'
      ? [
          {
            key: 'plan',
            header: 'Plan limits',
            className: 'min-w-56',
            cell: (row: TableRow) =>
              row.plan == null ? (
                <span className="text-ink-4">{row.extra}</span>
              ) : (
                <PlanCell plan={row.plan} name={row.name} />
              ),
          },
        ]
      : []),
    ...(limited
      ? [
          {
            key: 'forecast',
            header: 'Forecast',
            className: 'min-w-36',
            cell: (row: TableRow) => <ForecastCell row={row} />,
          },
          {
            key: 'limit',
            header: 'Limit',
            className: 'min-w-44',
            cell: (row: TableRow) => <LimitCell row={row} onEdit={onEditLimits} />,
          },
        ]
      : []),
  ];

  if (rows.length === 0) {
    return (
      <p data-usage-empty className="m-0 py-8 text-center text-secondary text-ink-3">
        No usage in this period{table === 'sessions' ? '' : ' for these filters'}.
      </p>
    );
  }

  return (
    <div className="-mx-1 overflow-x-auto px-1">
      <table className="w-full border-collapse text-ui tabular-nums">
        <thead>
          <tr className="border-b border-line text-meta text-ink-3">
            {columns.map((column) => {
              const active = column.sort !== undefined && sort.key === column.sort;
              return (
                <th
                  key={column.key}
                  scope="col"
                  aria-sort={active ? sort.direction : undefined}
                  className={cx(
                    'py-2 pr-4 font-normal whitespace-nowrap last:pr-0',
                    column.align === 'right' ? 'text-right' : 'text-left',
                    column.className,
                  )}
                >
                  {column.sort === undefined ? (
                    column.header
                  ) : (
                    <button
                      type="button"
                      className={cx(
                        'inline-flex min-h-6 items-center gap-1 rounded-control text-inherit mobile:min-h-10',
                        active && 'text-ink',
                      )}
                      onClick={() => {
                        const key = column.sort;
                        if (key === undefined) return;
                        onSort({
                          key,
                          direction:
                            active && sort.direction === 'descending'
                              ? 'ascending'
                              : active || key !== 'name'
                                ? 'descending'
                                : 'ascending',
                        });
                      }}
                    >
                      {column.header}
                      <span aria-hidden="true" className={cx('w-3', !active && 'invisible')}>
                        <Icon
                          name={sort.direction === 'ascending' ? 'chevron-up' : 'chevron-down'}
                          size={12}
                        />
                      </span>
                    </button>
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {sorted.map((row) => (
            <tr
              key={row.id}
              className="border-b border-line align-middle last:border-b-0 hover:bg-white/2"
            >
              {columns.map((column, index) => {
                const Cell = index === 0 ? 'th' : 'td';
                return (
                  <Cell
                    key={column.key}
                    {...(index === 0 ? { scope: 'row' } : {})}
                    className={cx(
                      'py-2 pr-4 font-normal last:pr-0',
                      column.align === 'right' ? 'text-right whitespace-nowrap' : 'text-left',
                      index === 0 && 'max-w-0',
                      column.className,
                    )}
                  >
                    {column.cell(row)}
                  </Cell>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function NameCell({ row, onDrill }: { row: TableRow; onDrill: UsageTableViewProps['onDrill'] }) {
  const name =
    row.sessionId !== undefined ? (
      <Link
        to="/sessions/$sessionId"
        params={{ sessionId: row.sessionId }}
        className="clip block text-ink hover:underline"
      >
        {row.name}
      </Link>
    ) : row.drill === null ? (
      <span className="clip block text-ink">{row.name}</span>
    ) : (
      <button
        type="button"
        title={`Show the usage of ${row.name}`}
        className="clip block max-w-full rounded-control text-left text-ink hover:underline mobile:min-h-10"
        onClick={() => {
          if (row.drill !== null) onDrill(row.drill, row.name);
        }}
      >
        {row.name}
      </button>
    );
  return (
    <div className="flex min-w-0 items-center gap-2">
      {row.driver != null && <AgentBadge agent={row.driver} size={18} />}
      <div className="flex min-w-0 flex-col">
        <span className="flex min-w-0 items-center gap-1.5">
          {name}
          {row.target?.windows?.spike === true && (
            <span
              data-usage-spike
              title={`Today is more than ${String(USAGE_SPIKE_FACTOR)} times the ${String(USAGE_FORECAST_TRAILING_DAYS)}-day daily average (${formatTokens(row.target.windows.dailyAverageTokens)})`}
              className="shrink-0 rounded-pill border border-orange/40 px-1.5 text-meta leading-4 text-orange"
            >
              Spike
            </span>
          )}
        </span>
        {row.detail !== null && (
          <span className="clip block text-meta text-ink-3">{row.detail}</span>
        )}
      </div>
    </div>
  );
}

function ForecastCell({ row }: { row: TableRow }) {
  const use = row.target === null ? null : forecastUse(row.target);
  if (use === null) return <span className="text-meta text-ink-4">—</span>;
  return (
    <span
      data-usage-forecast={use.over ? 'over' : 'ok'}
      title={
        use.over
          ? 'At the current pace, this passes the monthly limit before the month ends (UTC).'
          : 'Month to date plus the 7-day daily average for each day left (UTC).'
      }
      className={cx(
        'clip block text-meta',
        use.over ? 'text-orange' : use.limit === null ? 'text-ink-3' : 'text-ink-2',
      )}
    >
      {use.over && (
        <Icon name="info" size={12} className="mr-1 inline align-[-2px]" aria-hidden="true" />
      )}
      {forecastText(use)}
      {use.over && <span className="v2-sr-only"> (over the limit)</span>}
    </span>
  );
}

function ShareCell({ value, total }: { value: number; total: number }) {
  const share = total > 0 ? (value / total) * 100 : 0;
  return (
    <div className="flex items-center gap-2">
      <span className="w-12 shrink-0 text-right">{formatTokens(value)}</span>
      <span
        role="img"
        aria-label={`${share.toFixed(1)}% of the period`}
        className="block h-1.5 min-w-12 flex-1 overflow-hidden rounded-pill bg-white/8"
      >
        <span
          className="block h-full rounded-pill bg-blue"
          style={{ width: `${String(Math.min(share, 100))}%` }}
        />
      </span>
      <span className="w-10 shrink-0 text-right text-meta text-ink-3">
        {share >= 10 ? share.toFixed(0) : share.toFixed(1)}%
      </span>
    </div>
  );
}

/** Fill colour of each of `usageMeterView`'s colours. */
const FILL_CLASS = { blue: 'bg-blue', orange: 'bg-orange', red: 'bg-red' } as const;

function PlanCell({ plan, name }: { plan: BudgetAccountPlan; name: string }) {
  const now = useNow(60_000);
  const rows = useMemo(() => usageMeterRows(plan.meters, now), [plan.meters, now]);
  return (
    <div
      role="group"
      aria-label={`${name} plan limits`}
      data-usage-plan
      className="grid grid-cols-[max-content_minmax(40px,1fr)_max-content] items-center gap-x-2 gap-y-1 text-meta"
    >
      {rows.length === 0 ? (
        <span className="col-span-3 text-ink-3">Windows have reset</span>
      ) : (
        rows.map((row) => (
          <div key={row.key} className="contents">
            <span className="clip max-w-24 text-ink-3" title={row.title}>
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
            <span className="whitespace-nowrap text-ink-2" title={row.reset ?? undefined}>
              {row.used}
            </span>
          </div>
        ))
      )}
    </div>
  );
}

function LimitCell({
  row,
  onEdit,
}: {
  row: TableRow;
  onEdit: UsageTableViewProps['onEditLimits'];
}) {
  const target = row.target;
  const use = target === null ? undefined : limitUses(target)[0];
  const tone =
    use === undefined || target === null
      ? null
      : use.percent >= 100
        ? 'red'
        : use.percent >= target.limits.softPercent
          ? 'orange'
          : 'blue';
  return (
    <div className="flex items-center gap-2">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {use === undefined ? (
          <span className="text-meta text-ink-4">No limit</span>
        ) : (
          <>
            <span
              title={`${String(Math.round(use.percent))}% of ${limitText(use)}`}
              className={cx(
                'clip text-meta',
                tone === 'red' ? 'text-red' : tone === 'orange' ? 'text-orange' : 'text-ink-2',
              )}
            >
              {Math.round(use.percent)}% of {limitText(use)}
            </span>
            <span className="block h-1 overflow-hidden rounded-pill bg-white/8">
              <span
                className={cx('block h-full rounded-pill', FILL_CLASS[tone ?? 'blue'])}
                style={{ width: `${String(Math.min(use.percent, 100))}%` }}
              />
            </span>
          </>
        )}
      </div>
      {target !== null && onEdit !== undefined && (
        <IconButton
          icon="gear"
          size={28}
          label={`Edit limits of ${row.name}`}
          className="mobile:size-10"
          onClick={() => {
            onEdit(target);
          }}
        />
      )}
    </div>
  );
}

/**
 * Keeps a table's sort order, by tokens descending until the user picks one.
 * @returns The order and its setter.
 */
export function useSort(): [SortState, (sort: SortState) => void] {
  return useState<SortState>({ key: 'tokens', direction: 'descending' });
}
