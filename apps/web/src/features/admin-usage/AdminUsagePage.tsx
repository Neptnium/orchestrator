import {
  AGENT_DRIVER_IDS,
  type AgentDriverId,
  type BudgetTarget,
  IdSchema,
  USAGE_FORECAST_TRAILING_DAYS,
  type UsageInsights,
  UsageInsightsSchema,
  type UsageStack,
  budgetUsagePath,
  usageInsightsPath,
  usageInsightsSearch,
} from '@app/protocol';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useSearch } from '@tanstack/react-router';
import { type ReactNode, useMemo, useState } from 'react';
import { apiJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Modal } from '../../ui/Modal';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { LimitsEditor, usageQueryKey } from './LimitsEditor';
import {
  breakdownCsv,
  formatCount,
  formatTokens,
  formatUsd,
  forecastText,
  forecastUse,
  initialUsageView,
  limitText,
  limitUses,
  providerLabel,
  rangeError,
  trendPercent,
  type UsageFilters,
  type UsagePeriod,
  type UsageTable,
  type UsageViewState,
  usageQueryOf,
} from './model';
import { UsageChart } from './UsageChart';
import { tableRows, UsageTableView, useSort } from './UsageTables';

const PERIODS: readonly { value: UsagePeriod; label: string }[] = [
  { value: 'today', label: 'Today' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: 'month', label: 'This month' },
  { value: 'custom', label: 'Custom' },
];

const STACKS: readonly { value: UsageStack; label: string }[] = [
  { value: 'provider', label: 'Provider' },
  { value: 'model', label: 'Model' },
  { value: 'member', label: 'Member' },
  { value: 'project', label: 'Project' },
];

const TABLES: readonly { value: UsageTable; label: string }[] = [
  { value: 'members', label: 'Members' },
  { value: 'accounts', label: 'Agent accounts' },
  { value: 'projects', label: 'Projects' },
  { value: 'models', label: 'Models' },
  { value: 'sessions', label: 'Top sessions' },
];

const SCOPE_LABELS = {
  organization: 'Organization',
  project: 'Projects',
  member: 'Members',
  agent_account: 'Agent accounts',
} as const;

const fieldClass =
  'min-h-8 max-w-56 rounded-control border border-line bg-surface px-2 text-ui text-ink mobile:min-h-10 mobile:max-w-none mobile:flex-1';

/** Filters a link can pre-select, with the scope their id must belong to. */
const LINKED_SCOPES = {
  memberId: 'member',
  accountId: 'agent_account',
  projectId: 'project',
} as const;

type LinkedFilter = keyof typeof LINKED_SCOPES;

/** Props of {@link AdminUsagePage}. */
export interface AdminUsagePageProps {
  organizationId: string;
  /** Whether the viewer may edit limits (`budgets.manage`). */
  mayManage: boolean;
  /**
   * Member to filter on when the page opens (`?member=`); dropped once the
   * report shows it is not a member of the organization.
   */
  initialMemberId?: string;
}

/**
 * The organization usage page: period and filters, KPI tiles, a stacked
 * chart, sortable breakdown tables with drill-down, CSV export of the
 * current table, and the per-scope limits.
 *
 * @param props - Organization and the viewer's permission to edit limits.
 * @returns The page body, inside the settings layout.
 */
export function AdminUsagePage({
  organizationId,
  mayManage,
  initialMemberId,
}: AdminUsagePageProps) {
  // `?member=`, `?account=` and `?project=` (alert links) pre-select a filter.
  // The view is keyed on them: following another alert while the page is open
  // starts a fresh view on the linked scope.
  const location: Record<string, unknown> = useSearch({ strict: false });
  const id = (value: unknown) => IdSchema.safeParse(value).data;
  const member = initialMemberId ?? id(location.member);
  const accountId = id(location.account);
  const projectId = id(location.project);
  const linked: Partial<Record<LinkedFilter, string>> = {
    ...(member === undefined ? {} : { memberId: member }),
    ...(accountId === undefined ? {} : { accountId }),
    ...(projectId === undefined ? {} : { projectId }),
  };
  return (
    <UsageView
      key={JSON.stringify(linked)}
      organizationId={organizationId}
      mayManage={mayManage}
      linked={linked}
    />
  );
}

/**
 * The page's body for one set of linked filters.
 * @param props - Organization, permission and the filters a link selected.
 * @returns The page body.
 */
function UsageView({
  organizationId,
  mayManage,
  linked,
}: {
  organizationId: string;
  mayManage: boolean;
  linked: Partial<Record<LinkedFilter, string>>;
}) {
  const [state, setState] = useState<UsageViewState>(() => ({
    ...initialUsageView(),
    filters: { ...linked },
  }));
  const [linkChecked, setLinkChecked] = useState(Object.keys(linked).length === 0);
  const [metric, setMetric] = useState<'tokens' | 'usd'>('tokens');
  const [sort, setSort] = useSort();
  const [editing, setEditing] = useState<BudgetTarget | null>(null);
  const [drillNames, setDrillNames] = useState<Partial<Record<keyof UsageFilters, string>>>({});
  const invalid = rangeError(state);
  const search = usageInsightsSearch(usageQueryOf(state));
  const query = useQuery({
    queryKey: [...usageQueryKey(organizationId), 'insights', search],
    queryFn: ({ signal }) =>
      apiJson(
        'GET',
        `${usageInsightsPath(organizationId)}?${search}`,
        UsageInsightsSchema,
        undefined,
        signal,
      ),
    enabled: invalid === null,
    placeholderData: keepPreviousData,
  });
  const insights = query.data;
  // A linked id that is not a member, account or project of the organization
  // is ignored: drop that filter once the scopes are known.
  if (!linkChecked && insights !== undefined) {
    setLinkChecked(true);
    const unknown = (Object.keys(linked) as LinkedFilter[]).filter(
      (key) =>
        state.filters[key] === linked[key] &&
        !insights.targets.some(
          ({ scope, id }) => scope === LINKED_SCOPES[key] && id === linked[key],
        ),
    );
    if (unknown.length > 0) {
      setState({
        ...state,
        filters: Object.fromEntries(
          Object.entries(state.filters).filter(([key]) => !unknown.includes(key as LinkedFilter)),
        ),
      });
    }
  }
  const memberNames = useMemo(
    () =>
      Object.fromEntries(
        (insights?.targets ?? [])
          .filter(({ scope }) => scope === 'member')
          .map(({ id, label }) => [id, label]),
      ),
    [insights],
  );
  const update = (patch: Partial<UsageViewState>) => {
    setState((current) => ({ ...current, ...patch }));
  };
  const setFilter = <K extends keyof UsageFilters>(key: K, value: UsageFilters[K] | undefined) => {
    setState((current) => {
      const { [key]: _previous, ...rest } = current.filters;
      return { ...current, filters: value === undefined ? rest : { ...rest, [key]: value } };
    });
  };

  return (
    <div className="flex min-w-0 flex-col gap-5" aria-busy={query.isFetching}>
      <Toolbar
        state={state}
        insights={insights}
        onChange={update}
        invalid={invalid}
        // Placeholder data belongs to the previous selection: export only the current one.
        exportReady={insights !== undefined && !query.isPlaceholderData && invalid === null}
        onExport={() => {
          if (insights === undefined || query.isPlaceholderData || invalid !== null) return;
          downloadCsv(insights, state.table);
        }}
        ledgerHref={`${budgetUsagePath(organizationId)}/export?month=${(insights?.to ?? '').slice(0, 7)}&period=day`}
      />
      <Filters
        insights={insights}
        filters={state.filters}
        names={{
          ...(state.filters.memberId === undefined
            ? {}
            : { memberId: memberNames[state.filters.memberId] }),
          ...drillNames,
        }}
        onFilter={setFilter}
      />
      {query.isError && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="m-0 text-secondary text-red">
            Could not load usage: {errorMessage(query.error)}
          </p>
          <Button
            variant="secondary"
            className="mobile:min-h-10"
            disabled={query.isFetching}
            onClick={() => {
              void query.refetch();
            }}
          >
            Retry
          </Button>
        </div>
      )}
      {insights === undefined ? (
        query.isError ? null : (
          <Skeleton />
        )
      ) : (
        <>
          <Tiles insights={insights} />
          <Panel
            title="Usage over time"
            subtitle={`${insights.granularity === 'hour' ? 'Per hour' : 'Per day'} · ${insights.timeZone}`}
            actions={
              <>
                {insights.rates !== null && (
                  <SegmentedControl
                    label="Chart metric"
                    options={[
                      { value: 'tokens', label: 'Tokens' },
                      { value: 'usd', label: 'Cost' },
                    ]}
                    value={metric}
                    onChange={setMetric}
                  />
                )}
                <SegmentedControl
                  label="Stack by"
                  options={STACKS}
                  value={state.stackBy}
                  onChange={(stackBy) => {
                    update({ stackBy });
                  }}
                />
              </>
            }
          >
            {insights.series.length === 0 ? (
              <p data-usage-empty className="m-0 py-10 text-center text-secondary text-ink-3">
                No usage in this period.
              </p>
            ) : (
              <UsageChart
                insights={insights}
                metric={insights.rates === null ? 'tokens' : metric}
              />
            )}
          </Panel>
          <Panel
            title="Breakdown"
            subtitle="Select a name to narrow the page to it."
            actions={
              <SegmentedControl
                label="Breakdown table"
                options={TABLES.map((option) => ({ ...option, panelId: 'usage-breakdown-table' }))}
                value={state.table}
                onChange={(table) => {
                  update({ table });
                }}
              />
            }
          >
            <div id="usage-breakdown-table" role="tabpanel" aria-label={tableLabel(state.table)}>
              <UsageTableView
                table={state.table}
                rows={tableRows(insights, state.table)}
                totalTokens={
                  Number(insights.totals.inputTokens) + Number(insights.totals.outputTokens)
                }
                hasRates={insights.rates !== null}
                sort={sort}
                onSort={setSort}
                onDrill={(drill, name) => {
                  const [key] = Object.keys(drill.filters) as (keyof UsageFilters)[];
                  if (key !== undefined) setDrillNames((names) => ({ ...names, [key]: name }));
                  setState((current) => ({
                    ...current,
                    filters: { ...current.filters, ...drill.filters },
                    table: drill.table,
                  }));
                }}
                {...(mayManage ? { onEditLimits: setEditing } : {})}
              />
            </div>
          </Panel>
          <LimitsPanel
            insights={insights}
            organizationId={organizationId}
            mayManage={mayManage}
            onEdit={setEditing}
          />
        </>
      )}
      {editing !== null && insights !== undefined && (
        <Modal
          open
          title={`Limits of ${editing.label}`}
          showCloseButton={false}
          className="w-[min(560px,100%-32px)]"
          onClose={() => {
            setEditing(null);
          }}
        >
          <LimitsEditor
            organizationId={organizationId}
            target={editing}
            rates={insights.rates}
            timeZone={insights.timeZone}
            onSaved={() => {
              setEditing(null);
            }}
            onCancel={() => {
              setEditing(null);
            }}
          />
        </Modal>
      )}
    </div>
  );
}

function tableLabel(table: UsageTable): string {
  return TABLES.find(({ value }) => value === table)?.label ?? table;
}

function downloadCsv(insights: UsageInsights, table: UsageTable) {
  const csv = breakdownCsv(table, tableRows(insights, table));
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `usage-${table}-${insights.from}-${insights.to}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

function Toolbar({
  state,
  insights,
  onChange,
  invalid,
  exportReady,
  onExport,
  ledgerHref,
}: {
  state: UsageViewState;
  insights: UsageInsights | undefined;
  onChange: (patch: Partial<UsageViewState>) => void;
  invalid: string | null;
  exportReady: boolean;
  onExport: () => void;
  ledgerHref: string;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <SegmentedControl
          label="Period"
          options={PERIODS}
          value={state.period}
          className="mobile:w-full mobile:overflow-x-auto"
          onChange={(period) => {
            onChange(
              period === 'custom' && state.from === ''
                ? { period, from: insights?.from ?? '', to: insights?.to ?? '' }
                : { period },
            );
          }}
        />
        {state.period === 'custom' && (
          <div className="flex items-center gap-2 text-secondary text-ink-2">
            <label className="flex items-center gap-1.5">
              From
              <input
                type="date"
                className={fieldClass}
                value={state.from}
                onChange={(event) => {
                  onChange({ from: event.target.value });
                }}
              />
            </label>
            <label className="flex items-center gap-1.5">
              To
              <input
                type="date"
                className={fieldClass}
                value={state.to}
                onChange={(event) => {
                  onChange({ to: event.target.value });
                }}
              />
            </label>
          </div>
        )}
        <div className="ml-auto flex items-center gap-2 mobile:ml-0">
          <a
            href={ledgerHref}
            className="text-secondary text-ink-3 hover:text-ink mobile:hidden"
            title="Daily ledger of the month that budgets enforce, by organization, project and member"
          >
            Monthly ledger
          </a>
          <Button
            variant="secondary"
            icon="arrow-down"
            disabled={!exportReady}
            className="mobile:min-h-10"
            onClick={onExport}
          >
            Export CSV
          </Button>
        </div>
      </div>
      {invalid !== null ? (
        <p role="alert" className="m-0 text-secondary text-red">
          {invalid}
        </p>
      ) : (
        insights !== undefined && (
          <p className="m-0 text-meta text-ink-3">
            {insights.from === insights.to ? insights.from : `${insights.from} to ${insights.to}`} ·{' '}
            {insights.timeZone}
          </p>
        )
      )}
    </div>
  );
}

function Filters({
  insights,
  filters,
  names,
  onFilter,
}: {
  insights: UsageInsights | undefined;
  filters: UsageFilters;
  names: Partial<Record<keyof UsageFilters, string>>;
  onFilter: <K extends keyof UsageFilters>(key: K, value: UsageFilters[K] | undefined) => void;
}) {
  const facets = insights?.facets;
  const options = useMemo(
    () => ({
      projectId: facets?.projects.map(({ id, label }) => ({ value: id, label })) ?? [],
      memberId: facets?.members.map(({ id, label }) => ({ value: id, label })) ?? [],
      provider: (facets?.providers ?? []).map((driver) => ({
        value: driver,
        label: providerLabel(driver),
      })),
      model: (facets?.models ?? []).map((model) => ({ value: model, label: model })),
      accountId: [
        ...(facets?.accounts.map(({ id, label }) => ({ value: id, label })) ?? []),
        { value: 'none', label: 'No account (server environment)' },
      ],
    }),
    [facets],
  );
  const select = (key: keyof UsageFilters, label: string) => {
    const value = filters[key];
    const known = options[key];
    const list =
      value !== undefined && !known.some((option) => option.value === value)
        ? [...known, { value, label: names[key] ?? value }]
        : known;
    return (
      <label
        key={key}
        className="flex min-w-0 items-center gap-1.5 text-secondary text-ink-3 mobile:w-full"
      >
        <span className="whitespace-nowrap mobile:w-20">{label}</span>
        <select
          className={cx(fieldClass, value !== undefined && 'border-line-strong text-ink')}
          value={value ?? ''}
          onChange={(event) => {
            const next = event.target.value;
            if (key === 'provider') {
              onFilter(
                'provider',
                AGENT_DRIVER_IDS.includes(next as AgentDriverId)
                  ? (next as AgentDriverId)
                  : undefined,
              );
            } else onFilter(key, next === '' ? undefined : next);
          }}
        >
          <option value="">All</option>
          {list.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
    );
  };
  const active = Object.keys(filters).length > 0;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2" role="group" aria-label="Filters">
      <Icon name="search" size={14} className="text-ink-4 mobile:hidden" aria-hidden="true" />
      {select('projectId', 'Project')}
      {select('memberId', 'Member')}
      {select('provider', 'Provider')}
      {select('model', 'Model')}
      {select('accountId', 'Account')}
      {active && (
        <Button
          variant="ghost"
          size="sm"
          className="mobile:min-h-10"
          onClick={() => {
            for (const key of Object.keys(filters) as (keyof UsageFilters)[])
              onFilter(key, undefined);
          }}
        >
          Clear filters
        </Button>
      )}
    </div>
  );
}

function Tiles({ insights }: { insights: UsageInsights }) {
  const { totals, previous } = insights;
  const tokens = Number(totals.inputTokens) + Number(totals.outputTokens);
  const before = Number(previous.inputTokens) + Number(previous.outputTokens);
  const { forecast } = insights;
  const tiles: {
    label: string;
    value: string;
    detail: string;
    trend: number | null;
    title?: string;
  }[] = [
    {
      label: 'Tokens',
      value: formatTokens(tokens),
      detail: `${formatTokens(totals.inputTokens)} in · ${formatTokens(totals.outputTokens)} out`,
      trend: trendPercent(tokens, before),
    },
    {
      label: 'Cache',
      value: formatTokens(Number(totals.cacheReadTokens) + Number(totals.cacheWriteTokens)),
      detail: `${formatTokens(totals.cacheReadTokens)} read · ${formatTokens(totals.cacheWriteTokens)} written`,
      trend: null,
    },
    {
      label: 'Estimated cost',
      value: formatUsd(totals.estimatedUsd),
      detail: insights.rates === null ? 'Set rates in the limits' : 'Blended organization rates',
      trend:
        totals.estimatedUsd === null || previous.estimatedUsd === null
          ? null
          : trendPercent(Number(totals.estimatedUsd), Number(previous.estimatedUsd)),
    },
    {
      label: 'Turns',
      value: formatCount(totals.turns),
      detail: `${formatCount(totals.requests)} gateway requests`,
      trend: trendPercent(Number(totals.turns), Number(previous.turns)),
    },
    {
      label: 'Sessions',
      value: formatCount(totals.sessions),
      detail: 'With usage in the period',
      trend: trendPercent(Number(totals.sessions), Number(previous.sessions)),
    },
    {
      label: 'Active members',
      value: formatCount(totals.activeMembers),
      detail: 'Session owners with usage',
      trend: trendPercent(Number(totals.activeMembers), Number(previous.activeMembers)),
    },
    {
      label: 'Month forecast',
      value: formatTokens(forecast.forecastTokens),
      detail:
        `${formatTokens(forecast.monthTokens)} so far + ${formatTokens(forecast.dailyAverageTokens)} a day × ` +
        `${String(forecast.daysLeft)} ${forecast.daysLeft === 1 ? 'day' : 'days'}` +
        (forecast.forecastUsd === null ? '' : ` · ${formatUsd(forecast.forecastUsd)}`),
      title:
        `Forecast for ${forecast.month}: month to date plus the average of the last ` +
        `${String(USAGE_FORECAST_TRAILING_DAYS)} full days for each day left (${insights.timeZone}).`,
      trend: null,
    },
  ];
  return (
    <ul className="m-0 grid list-none grid-cols-2 gap-3 p-0 md:grid-cols-4 xl:grid-cols-7">
      {tiles.map((tile) => (
        <li
          key={tile.label}
          title={tile.title}
          className="flex min-w-0 flex-col gap-1 rounded-card border border-line bg-panel px-4 py-3"
        >
          <span className="text-meta text-ink-3">{tile.label}</span>
          <span className="flex items-baseline gap-2">
            <span className="text-[22px] leading-7 font-semibold text-ink tabular-nums">
              {tile.value}
            </span>
            {tile.trend !== null && Math.abs(tile.trend) >= 0.5 && (
              <span
                className={cx(
                  'text-meta tabular-nums',
                  tile.trend > 0 ? 'text-ink-2' : 'text-ink-3',
                )}
                title="Change from the previous period of the same length"
              >
                {tile.trend > 0 ? '+' : '−'}
                {Math.abs(tile.trend) >= 10
                  ? Math.abs(tile.trend).toFixed(0)
                  : Math.abs(tile.trend).toFixed(1)}
                %
              </span>
            )}
          </span>
          <span className="clip text-meta text-ink-4">{tile.detail}</span>
        </li>
      ))}
    </ul>
  );
}

function Panel({
  title,
  subtitle,
  actions,
  children,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const id = `usage-${title.toLowerCase().replaceAll(' ', '-')}`;
  return (
    <section
      aria-labelledby={id}
      className="flex min-w-0 flex-col gap-4 rounded-card border border-line bg-panel p-4 mobile:p-3"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-col">
          <h3 id={id} className="m-0 text-ui font-semibold text-ink">
            {title}
          </h3>
          {subtitle !== undefined && <p className="m-0 text-meta text-ink-3">{subtitle}</p>}
        </div>
        {actions !== undefined && (
          <div className="ml-auto flex flex-wrap items-center gap-2 mobile:ml-0 mobile:max-w-full mobile:overflow-x-auto">
            {actions}
          </div>
        )}
      </div>
      {children}
    </section>
  );
}

function LimitsPanel({
  insights,
  organizationId,
  mayManage,
  onEdit,
}: {
  insights: UsageInsights;
  organizationId: string;
  mayManage: boolean;
  onEdit: (target: BudgetTarget) => void;
}) {
  const organization = insights.targets.find(({ scope }) => scope === 'organization');
  const [selected, setSelected] = useState<string>(
    organization === undefined ? '' : `organization/${organization.id}`,
  );
  const target =
    insights.targets.find(({ scope, id }) => `${scope}/${id}` === selected) ?? organization;
  const configured = insights.targets.filter(
    (entry) =>
      limitUses(entry).length > 0 ||
      entry.limits.concurrentSessions !== null ||
      entry.limits.concurrentSandboxes !== null,
  );
  return (
    <Panel
      title="Limits"
      subtitle="Hard limits refuse new turns; members are warned at the threshold. Every change is audited."
    >
      {configured.length === 0 ? (
        <p className="m-0 text-secondary text-ink-3">No limits yet: usage is unlimited.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col p-0">
          {configured.map((entry) => {
            const uses = limitUses(entry);
            const forecast = forecastUse(entry);
            return (
              <li
                key={`${entry.scope}/${entry.id}`}
                className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line py-2 last:border-b-0"
              >
                <span className="w-32 shrink-0 text-meta text-ink-3">
                  {SCOPE_LABELS[entry.scope].replace(/s$/, '')}
                </span>
                <span className="clip min-w-0 flex-1 text-ui text-ink">{entry.label}</span>
                <span className="text-meta text-ink-2 tabular-nums">
                  {[
                    ...uses.map(
                      (use) => `${String(Math.round(use.percent))}% of ${limitText(use)}`,
                    ),
                    ...(forecast?.over === true ? [`forecast ${forecastText(forecast)}`] : []),
                    ...(entry.windows?.spike === true ? ['spike today'] : []),
                    ...(entry.limits.concurrentSessions === null
                      ? []
                      : [`${formatCount(entry.limits.concurrentSessions)} sessions at once`]),
                    ...(entry.limits.concurrentSandboxes === null
                      ? []
                      : [`${formatCount(entry.limits.concurrentSandboxes)} sandboxes at once`]),
                  ].join(' · ')}
                </span>
                {mayManage && (
                  <IconButton
                    icon="gear"
                    size={28}
                    label={`Edit limits of ${entry.label}`}
                    className="mobile:size-10"
                    onClick={() => {
                      onEdit(entry);
                    }}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {mayManage && target !== undefined && (
        <div className="flex flex-col gap-3 border-t border-line pt-4">
          <label className="flex max-w-md flex-col gap-1 text-secondary text-ink-2">
            Edit the limits of
            <select
              className={cx(fieldClass, 'max-w-md')}
              value={`${target.scope}/${target.id}`}
              onChange={(event) => {
                setSelected(event.target.value);
              }}
            >
              {(['organization', 'project', 'member', 'agent_account'] as const).map((scope) => (
                <optgroup key={scope} label={SCOPE_LABELS[scope]}>
                  {insights.targets
                    .filter((entry) => entry.scope === scope)
                    .map((entry) => (
                      <option key={entry.id} value={`${entry.scope}/${entry.id}`}>
                        {entry.label}
                      </option>
                    ))}
                </optgroup>
              ))}
            </select>
          </label>
          <LimitsEditor
            key={JSON.stringify([
              target.scope,
              target.id,
              target.limits,
              insights.rates,
              insights.timeZone,
            ])}
            organizationId={organizationId}
            target={target}
            rates={insights.rates}
            timeZone={insights.timeZone}
          />
        </div>
      )}
    </Panel>
  );
}

function Skeleton() {
  return (
    <div role="status" aria-label="Loading usage" className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
        {Array.from({ length: 7 }, (_, index) => (
          <span
            key={index}
            className="h-20 animate-pulse rounded-card bg-white/5 motion-reduce:animate-none"
          />
        ))}
      </div>
      <span className="h-56 animate-pulse rounded-card bg-white/5 motion-reduce:animate-none" />
      <span className="h-40 animate-pulse rounded-card bg-white/5 motion-reduce:animate-none" />
    </div>
  );
}
