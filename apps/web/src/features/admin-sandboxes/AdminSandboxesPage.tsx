import {
  isAllowed,
  type AdminSandboxAction,
  type AdminSandboxList,
  type AdminSandboxRow,
  type AdminSandboxStateFilter,
  type SandboxLocation,
  SANDBOX_SETTINGS_PAGE_PATH,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Fragment, useId, useMemo, useState, type ReactNode } from 'react';
import { errorMessage } from '../../lib/http';
import { AgentBadge } from '../../ui/AgentBadge';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { cx } from '../../ui/cx';
import { DropdownTrigger } from '../../ui/DropdownTrigger';
import { Icon, type IconName } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Menu } from '../../ui/Menu';
import { Modal } from '../../ui/Modal';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { TextField } from '../../ui/TextField';
import { Spinner } from '../../ui/Spinner';
import { useShellLayout } from '../../shell/layout';
import { meQuery } from '../auth/queries';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { organizationActor, useOrganizationAccess } from '../organizations/access';
import { Notice } from '../source-control/parts';
import {
  type AdminSandboxFilters,
  fetchAdminSandboxes,
  isAdminRequired,
  isMissingRoute,
  runAdminSandboxAction,
} from './api';
import {
  ACTION_TEXT,
  allowedActions,
  APPROVAL_MODE_LABELS,
  driverOf,
  rowName,
  SANDBOX_MODE_LABELS,
  sandboxMode,
  STATUS_LABELS,
  uptime,
  usageView,
} from './format';

/** Refresh period of the list while the page is visible, in milliseconds. */
export const ADMIN_SANDBOXES_REFRESH_MS = 5000;

/** Query keys of the page. */
export const adminSandboxesKeys = {
  all: ['admin-sandboxes'] as const,
  list: (filters: AdminSandboxFilters) => ['admin-sandboxes', 'list', filters] as const,
};

/** What the page says to an account that may not list sandboxes. */
export const ADMIN_REQUIRED_TEXT =
  'The sandboxes screen requires an organization admin or the instance administrator.';

const STATE_OPTIONS = [
  { value: 'running', label: 'Running' },
  { value: 'paused', label: 'Paused' },
  { value: 'all', label: 'All' },
] as const satisfies readonly { value: AdminSandboxStateFilter; label: string }[];

const ALL_LOCATIONS = '__all__';

/**
 * The settings page "Sandboxes" (`/settings/sandboxes`): every live sandbox
 * of the organizations the admin governs, with live CPU and memory from the
 * runners, egress, approval mode, isolation and injected secrets, and
 * suspend, wake and stop on the selected rows. Refreshes every five seconds
 * while visible.
 *
 * @returns The page.
 */
export function AdminSandboxesPage() {
  const [filters, setFilters] = useState<AdminSandboxFilters>({ state: 'running' });
  const me = useQuery(meQuery());
  const access = useOrganizationAccess(undefined);
  const global = isAllowed(organizationActor(me.data, null), 'sandboxes.read');
  const current = me.data?.currentOrganization;
  const allowed = global || (current != null && access('sandboxes.read') === null);
  const list = useQuery({
    queryKey: adminSandboxesKeys.list(filters),
    queryFn: ({ signal }) => fetchAdminSandboxes(filters, signal),
    enabled: allowed,
    refetchInterval: ADMIN_SANDBOXES_REFRESH_MS,
    staleTime: 0,
  });
  return (
    <InstanceSettingsLayout
      title="Sandboxes"
      description={
        <>
          {sentence(
            list.data?.provider.description ??
              'Every live sandbox of your organization, with live CPU and memory.',
          )}{' '}
          <Link to={SANDBOX_SETTINGS_PAGE_PATH} className="text-accent underline">
            Sandbox settings
          </Link>{' '}
          sets their size and limits.
        </>
      }
    >
      {!allowed || isAdminRequired(list.error) ? (
        <Notice tone="info">{ADMIN_REQUIRED_TEXT}</Notice>
      ) : isMissingRoute(list.error) ? (
        <Notice tone="info">This server does not list sandboxes yet.</Notice>
      ) : (
        <SandboxesContent
          list={list.data}
          now={list.dataUpdatedAt}
          loading={list.isPending}
          error={list.isError ? list.error : null}
          refetching={list.isFetching}
          onRetry={() => void list.refetch()}
          filters={filters}
          onFilters={setFilters}
        />
      )}
    </InstanceSettingsLayout>
  );
}

/**
 * Capitalizes the first letter, for a value shown at the start of a line.
 * @param text - The text.
 * @returns The text with a capital first letter.
 */
function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Ends a text with a full stop, for another sentence to follow it.
 * @param text - The text.
 * @returns The text, with a final full stop.
 */
function sentence(text: string): string {
  return text.endsWith('.') ? text : `${text}.`;
}

interface ContentProps {
  list: AdminSandboxList | undefined;
  /** When the list was fetched: uptimes and staleness are computed at that time. */
  now: number;
  loading: boolean;
  error: unknown;
  refetching: boolean;
  onRetry: () => void;
  filters: AdminSandboxFilters;
  onFilters: (update: (current: AdminSandboxFilters) => AdminSandboxFilters) => void;
}

function SandboxesContent({
  list,
  now,
  loading,
  error,
  refetching,
  onRetry,
  filters,
  onFilters,
}: ContentProps) {
  const { isMobile } = useShellLayout();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState<{
    action: AdminSandboxAction;
    rows: AdminSandboxRow[];
  } | null>(null);
  const resetOne = (row: AdminSandboxRow) => {
    setOutcome(null);
    setConfirming({ action: 'reset', rows: [row] });
  };
  const [outcome, setOutcome] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const rows = useMemo(() => list?.rows ?? [], [list]);

  const chosen = rows.filter((row) => selected.has(row.sandboxId));
  const toggle = (set: ReadonlySet<string>, id: string) => {
    const next = new Set(set);
    if (!next.delete(id)) next.add(id);
    return next;
  };

  let body: ReactNode;
  if (list === undefined && error !== null) {
    body = (
      <Notice
        tone="error"
        end={
          <Button className="-my-1.5" disabled={refetching} onClick={onRetry}>
            Try again
          </Button>
        }
      >
        Could not load the sandboxes: {errorMessage(error)}
      </Notice>
    );
  } else if (list === undefined || loading) {
    body = (
      <div className="flex items-center gap-2 py-8 text-ink-3" role="status">
        <Spinner size={14} /> Loading sandboxes…
      </div>
    );
  } else if (rows.length === 0) {
    body = <EmptyState filters={filters} />;
  } else if (isMobile) {
    body = (
      <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Sandboxes">
        {rows.map((row) => (
          <SandboxCard
            key={row.sandboxId}
            row={row}
            now={now}
            showOrganization={list.allOrganizations}
            selected={selected.has(row.sandboxId)}
            onSelect={() => {
              setSelected((current) => toggle(current, row.sandboxId));
            }}
            onReset={() => {
              resetOne(row);
            }}
          />
        ))}
      </ul>
    );
  } else {
    body = (
      <SandboxTable
        rows={rows}
        now={now}
        showOrganization={list.allOrganizations}
        showLocation={list.locations.length > 1}
        selected={selected}
        expanded={expanded}
        onSelect={(id) => {
          setSelected((current) => toggle(current, id));
        }}
        onSelectAll={(all) => {
          setSelected(all ? new Set(rows.map((row) => row.sandboxId)) : new Set());
        }}
        onExpand={(id) => {
          setExpanded((current) => toggle(current, id));
        }}
        onReset={resetOne}
      />
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <Toolbar list={list} filters={filters} onFilters={onFilters} />
      {list !== undefined && <Tiles list={list} />}
      {list !== undefined && !list.provider.reachable && (
        <Notice tone="warning">
          The {list.provider.name === 'kubernetes' ? 'Kubernetes API' : 'Docker engine'} did not
          answer. The list comes from the database and may be out of date.
        </Notice>
      )}
      {list !== undefined && error !== null && (
        <Notice tone="warning">
          Refresh failed: {errorMessage(error)}. Showing the last list.
        </Notice>
      )}
      {outcome !== null && <Notice tone={outcome.tone}>{outcome.text}</Notice>}
      {body}
      {list !== undefined && rows.length > 0 && (
        <Footer
          chosen={chosen}
          onAction={(action) => {
            setOutcome(null);
            setConfirming({
              action,
              rows: chosen.filter((row) => allowedActions(row).includes(action)),
            });
          }}
        />
      )}
      {confirming !== null && (
        <ConfirmAction
          action={confirming.action}
          rows={confirming.rows}
          onClose={() => {
            setConfirming(null);
          }}
          onDone={(text, failed) => {
            setConfirming(null);
            setSelected(new Set());
            setOutcome({ tone: failed ? 'error' : 'success', text });
          }}
        />
      )}
    </div>
  );
}

function Toolbar({
  list,
  filters,
  onFilters,
}: Pick<ContentProps, 'list' | 'filters' | 'onFilters'>) {
  const locations = list?.locations ?? [];
  const current = locations.find((location) => location.id === filters.location);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <SegmentedControl
        label="Sandbox state"
        options={STATE_OPTIONS.map((option) => ({
          ...option,
          label:
            list === undefined
              ? option.label
              : `${option.label} ${String(list.counts[option.value])}`,
        }))}
        value={filters.state}
        onChange={(state) => {
          onFilters((previous) => ({ ...previous, state }));
        }}
      />
      <Menu
        label="Location"
        value={filters.location ?? ALL_LOCATIONS}
        items={[
          { value: ALL_LOCATIONS, label: 'All locations' },
          ...locations.map((location) => ({
            value: location.id,
            label: location.label,
            leading: <Icon name={locationIcon(location)} size={14} />,
          })),
        ]}
        onSelect={(value) => {
          onFilters((previous) => {
            const { location: _ignored, ...rest } = previous;
            return value === ALL_LOCATIONS ? rest : { ...rest, location: value };
          });
        }}
        placement="bottom-end"
        renderTrigger={(props) => (
          <DropdownTrigger
            {...props}
            variant="ghost"
            leading={<Icon name="globe" size={14} />}
            className="mobile:min-h-10"
          >
            {current?.label ?? 'Location'}
          </DropdownTrigger>
        )}
      />
    </div>
  );
}

function locationIcon(location: Pick<SandboxLocation, 'provider'>): IconName {
  return location.provider === 'kubernetes' ? 'globe' : 'monitor';
}

function Tiles({ list }: { list: AdminSandboxList }) {
  const tiles = [
    { label: 'Running', value: list.counts.running },
    { label: 'Paused', value: list.counts.paused },
    ...list.locations.map((location) => ({ label: location.label, value: location.running })),
  ];
  return (
    <ul
      className="m-0 grid list-none grid-cols-4 gap-3 p-0 mobile:grid-cols-2"
      aria-label="Sandbox counts"
    >
      {tiles.map((tile) => (
        <Card as="li" key={tile.label} className="flex min-w-0 flex-col gap-1 px-4 py-3">
          <span className="truncate text-secondary text-ink-3" title={tile.label}>
            {tile.label}
          </span>
          <span className="text-title tabular-nums">{tile.value}</span>
        </Card>
      ))}
    </ul>
  );
}

function EmptyState({ filters }: { filters: AdminSandboxFilters }) {
  const what =
    filters.state === 'running' ? 'running' : filters.state === 'paused' ? 'paused' : 'live';
  return (
    <Card className="flex flex-col items-center gap-2 px-6 py-10 text-center">
      <Icon name="monitor" size={18} className="text-ink-3" />
      <p className="m-0 text-ui">
        No {what} sandboxes{filters.location === undefined ? '' : ' at this location'}
      </p>
      <p className="m-0 max-w-prose text-secondary text-ink-3">
        A sandbox starts with each session and suspends when it stays idle.
      </p>
    </Card>
  );
}

const CELL = 'px-3 py-2.5 align-middle';

interface TableProps {
  rows: AdminSandboxRow[];
  now: number;
  showOrganization: boolean;
  /** Whether sandboxes run in several locations; with one, the tiles and subtitle name it. */
  showLocation: boolean;
  selected: ReadonlySet<string>;
  expanded: ReadonlySet<string>;
  onSelect: (id: string) => void;
  onSelectAll: (all: boolean) => void;
  onExpand: (id: string) => void;
  /** Opens the reset confirmation for one row. */
  onReset: (row: AdminSandboxRow) => void;
}

function SandboxTable({
  rows,
  now,
  showOrganization,
  showLocation,
  selected,
  expanded,
  onSelect,
  onSelectAll,
  onExpand,
  onReset,
}: TableProps) {
  const all = rows.length > 0 && rows.every((row) => selected.has(row.sandboxId));
  const columns = [
    'Agent',
    ...(showOrganization ? ['Organization'] : []),
    'Repo',
    ...(showLocation ? ['Location'] : []),
    'CPU / mem',
    'Egress',
    'Mode',
    'Uptime',
  ];
  return (
    <div className="min-w-0 overflow-x-auto">
      <table className="w-full min-w-[900px] border-collapse text-left text-secondary">
        <caption className="v2-sr-only">Live sandboxes</caption>
        <thead>
          <tr className="border-b border-line text-meta text-ink-3">
            <th scope="col" className="w-9 px-3 py-2">
              <input
                type="checkbox"
                aria-label="Select every sandbox"
                checked={all}
                onChange={(event) => {
                  onSelectAll(event.target.checked);
                }}
              />
            </th>
            {columns.map((column) => (
              <th key={column} scope="col" className="px-3 py-2 font-medium">
                {column}
              </th>
            ))}
            <th scope="col" className="w-10 px-3 py-2">
              <span className="v2-sr-only">Details</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const open = expanded.has(row.sandboxId);
            const name = rowName(row);
            return (
              <Fragment key={row.sandboxId}>
                <tr
                  className={cx('border-b border-line', open && 'bg-hover')}
                  aria-selected={selected.has(row.sandboxId)}
                >
                  <td className={CELL}>
                    <input
                      type="checkbox"
                      aria-label={`Select ${name}`}
                      checked={selected.has(row.sandboxId)}
                      onChange={() => {
                        onSelect(row.sandboxId);
                      }}
                    />
                  </td>
                  <td className={cx(CELL, 'max-w-[260px]')}>
                    <AgentCell row={row} name={name} />
                  </td>
                  {showOrganization && (
                    <td className={cx(CELL, 'max-w-[160px] truncate text-ink-2')}>
                      {row.organization?.name ?? '–'}
                    </td>
                  )}
                  <td className={cx(CELL, 'mono max-w-[180px] truncate text-mono text-ink-2')}>
                    <span title={row.repository ?? undefined}>{row.repository ?? '–'}</span>
                  </td>
                  {showLocation && (
                    <td className={CELL}>
                      <LocationBadge location={row.location} />
                    </td>
                  )}
                  <td className={CELL}>
                    <UsageCell row={row} now={now} />
                  </td>
                  <td className={CELL}>
                    <EgressBadge row={row} />
                  </td>
                  <td className={CELL} data-column="mode">
                    <ModeBadge row={row} />
                  </td>
                  <td className={cx(CELL, 'whitespace-nowrap text-ink-2 tabular-nums')}>
                    {uptime(row, now)}
                  </td>
                  <td className={cx(CELL, 'text-right')}>
                    <IconButton
                      icon={open ? 'chevron-down' : 'chevron-right'}
                      label={`${open ? 'Hide' : 'Show'} details of ${name}`}
                      aria-expanded={open}
                      onClick={() => {
                        onExpand(row.sandboxId);
                      }}
                    />
                  </td>
                </tr>
                {open && (
                  <tr className="border-b border-line bg-hover">
                    <td colSpan={columns.length + 2} className="px-3 pt-1 pb-3">
                      <Details row={row} onReset={onReset} />
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function AgentCell({ row, name }: { row: AdminSandboxRow; name: string }) {
  const driver = driverOf(row);
  const status = STATUS_LABELS[row.status];
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      {driver === null ? (
        <Icon name="monitor" size={16} className="shrink-0 text-ink-3" />
      ) : (
        <AgentBadge agent={driver} size={18} className="shrink-0" />
      )}
      <div className="flex min-w-0 flex-col">
        <span className="truncate text-ink" title={name}>
          {name}
        </span>
        <span className="truncate text-meta text-ink-3">
          {[
            row.session?.owner.name,
            row.sessionCount > 1 ? `${String(row.sessionCount)} sessions` : null,
            row.status === 'running' ? null : status,
          ]
            .filter(Boolean)
            .join(' · ') || row.project?.name}
        </span>
      </div>
    </div>
  );
}

const BADGE =
  'inline-flex max-w-full items-center gap-1 rounded-chip border px-1.5 py-px text-meta whitespace-nowrap';

function LocationBadge({ location }: { location: SandboxLocation }) {
  return (
    <span className={cx(BADGE, 'border-line text-ink-2')} title={location.label}>
      <Icon name={locationIcon(location)} size={12} />
      <span className="truncate">{location.label}</span>
    </span>
  );
}

function EgressBadge({ row }: { row: AdminSandboxRow }) {
  if (row.egress.mode === 'open')
    return (
      <span
        className={cx(BADGE, 'border-orange/30 text-orange')}
        title="Direct internet access, no allowlist"
      >
        Open
      </span>
    );
  return (
    <span className={cx(BADGE, 'border-line text-ink-2')} title="Only allowlisted hosts">
      Allowlist · {String(row.egress.allowlistSize ?? 0)}
    </span>
  );
}

function ModeBadge({ row }: { row: AdminSandboxRow }) {
  if (row.session === null) return <span className="text-ink-3">–</span>;
  const mode = sandboxMode(row.session.approvalMode, row.egress.mode);
  const egress = row.egress.mode === 'open' ? 'open internet' : 'allowlisted hosts only';
  return (
    <span
      className={cx(
        BADGE,
        mode === 'autonomous' ? 'border-blue/30 text-blue' : 'border-line text-ink-2',
      )}
      title={`Approval: ${APPROVAL_MODE_LABELS[row.session.approvalMode]} · Egress: ${egress}`}
    >
      {SANDBOX_MODE_LABELS[mode]}
    </span>
  );
}

function UsageCell({ row, now }: { row: AdminSandboxRow; now: number }) {
  const view = usageView(row, now);
  return (
    <div className="flex items-center gap-2 whitespace-nowrap" title={view.detail}>
      <span
        className="relative h-1 w-10 shrink-0 overflow-hidden rounded-pill bg-selected"
        aria-hidden="true"
      >
        {view.ratio !== null && (
          <span
            className={cx(
              'absolute inset-y-0 left-0 rounded-pill',
              view.high ? 'bg-orange' : 'bg-blue',
              view.stale && 'opacity-50',
            )}
            style={{ width: `${String(Math.max(4, Math.round(view.ratio * 100)))}%` }}
          />
        )}
      </span>
      <span className={cx('tabular-nums', view.ratio === null ? 'text-ink-3' : 'text-ink-2')}>
        {view.text}
      </span>
      <span className="v2-sr-only">{view.detail}</span>
    </div>
  );
}

function Details({
  row,
  onReset,
}: {
  row: AdminSandboxRow;
  onReset: (row: AdminSandboxRow) => void;
}) {
  const cards = [
    {
      label: 'Isolation',
      value: row.isolation.unit === 'pod' ? 'Kubernetes pod' : 'Container',
    },
    {
      // The profile the current settings and policy select; the server does
      // not record the one this sandbox started with.
      label: 'Policy profile',
      value: `${capitalized(row.isolation.profile)}: the current policy's choice; a running sandbox keeps the profile it started with`,
    },
    { label: 'Docker', value: 'No Docker engine' },
    {
      label: 'Egress',
      value:
        row.egress.mode === 'open'
          ? 'Open (direct internet)'
          : `Allowlist (${String(row.egress.allowlistSize ?? 0)} hosts)`,
    },
    {
      label: 'Secrets',
      value: `Injected: ${String(row.injectedSecrets)}`,
      meta: row.injectedSecrets > 0 ? '(masked)' : undefined,
    },
  ];
  return (
    <div className="flex flex-col gap-3">
      <ul className="m-0 grid list-none grid-cols-4 gap-3 p-0 mobile:grid-cols-1">
        {cards.map((card) => (
          <Card as="li" key={card.label} className="flex min-w-0 flex-col gap-0.5 px-3 py-2.5">
            <span className="text-meta text-ink-3">{card.label}</span>
            <span className="truncate text-secondary text-ink" title={card.value}>
              {card.value}{' '}
              {card.meta !== undefined && <span className="text-ink-3">{card.meta}</span>}
            </span>
          </Card>
        ))}
      </ul>
      {allowedActions(row).includes('reset') && (
        <div className="flex justify-end">
          <Button
            size="sm"
            icon="refresh"
            aria-label={`Reset ${rowName(row)} to a clean image`}
            onClick={() => {
              onReset(row);
            }}
          >
            Reset to clean image
          </Button>
        </div>
      )}
    </div>
  );
}

function SandboxCard({
  row,
  now,
  showOrganization,
  selected,
  onSelect,
  onReset,
}: {
  row: AdminSandboxRow;
  now: number;
  showOrganization: boolean;
  selected: boolean;
  onSelect: () => void;
  onReset: () => void;
}) {
  const name = rowName(row);
  const checkbox = useId();
  return (
    <Card as="li" className="flex flex-col gap-3 p-3">
      <div className="flex items-start gap-3">
        <label
          htmlFor={checkbox}
          className="-m-2 flex min-h-10 min-w-10 shrink-0 items-center justify-center"
        >
          <input
            id={checkbox}
            type="checkbox"
            aria-label={`Select ${name}`}
            checked={selected}
            onChange={onSelect}
          />
        </label>
        <div className="min-w-0 flex-1">
          <AgentCell row={row} name={name} />
        </div>
        <span className="text-secondary text-ink-2 tabular-nums">{uptime(row, now)}</span>
      </div>
      <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-secondary">
        {showOrganization && (
          <>
            <dt className="text-ink-3">Organization</dt>
            <dd className="m-0 truncate">{row.organization?.name ?? '–'}</dd>
          </>
        )}
        <dt className="text-ink-3">Repo</dt>
        <dd className="mono m-0 truncate text-mono">{row.repository ?? '–'}</dd>
        <dt className="text-ink-3">Location</dt>
        <dd className="m-0 min-w-0">
          <LocationBadge location={row.location} />
        </dd>
        <dt className="text-ink-3">CPU / mem</dt>
        <dd className="m-0">
          <UsageCell row={row} now={now} />
        </dd>
        <dt className="text-ink-3">Egress</dt>
        <dd className="m-0">
          <EgressBadge row={row} />
        </dd>
        <dt className="text-ink-3">Mode</dt>
        <dd className="m-0">
          <ModeBadge row={row} />
        </dd>
        <dt className="text-ink-3">Isolation</dt>
        <dd className="m-0 truncate">
          {row.isolation.unit === 'pod' ? 'Kubernetes pod' : 'Container'}
        </dd>
        <dt className="text-ink-3">Policy profile</dt>
        <dd className="m-0">
          {capitalized(row.isolation.profile)}: the current policy's choice; a running sandbox keeps
          the profile it started with
        </dd>
        <dt className="text-ink-3">Secrets</dt>
        <dd className="m-0">Injected: {String(row.injectedSecrets)}</dd>
      </dl>
      {allowedActions(row).includes('reset') && (
        <Button
          icon="refresh"
          touchTarget
          aria-label={`Reset ${name} to a clean image`}
          onClick={onReset}
        >
          Reset to clean image
        </Button>
      )}
    </Card>
  );
}

function Footer({
  chosen,
  onAction,
}: {
  chosen: AdminSandboxRow[];
  onAction: (action: AdminSandboxAction) => void;
}) {
  const count = (action: AdminSandboxAction) =>
    chosen.filter((row) => allowedActions(row).includes(action)).length;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
      <p className="m-0 max-w-prose text-secondary text-ink-3">
        Reset any sandbox to a clean image: its sessions start again on a fresh clone. A suspended
        sandbox keeps its workspace and wakes on the next prompt.
        {chosen.length > 0 && ` ${String(chosen.length)} selected.`}
      </p>
      <div className="flex flex-wrap gap-2">
        {(['sleep', 'wake', 'stop', 'reset'] as const).map((action) => (
          <Button
            key={action}
            variant={action === 'stop' || action === 'reset' ? 'destructive' : 'secondary'}
            touchTarget
            disabled={count(action) === 0}
            onClick={() => {
              onAction(action);
            }}
          >
            {ACTION_TEXT[action].verb} selected
          </Button>
        ))}
      </div>
    </div>
  );
}

function ConfirmAction({
  action,
  rows,
  onClose,
  onDone,
}: {
  action: AdminSandboxAction;
  rows: AdminSandboxRow[];
  onClose: () => void;
  onDone: (text: string, failed: boolean) => void;
}) {
  const client = useQueryClient();
  // The rows as they were when the dialog opened: a refresh while the
  // action runs may move or drop rows from the list.
  const [submitted] = useState(rows);
  const reset = action === 'reset';
  // What the server knows of unpushed work, asked afresh each time the
  // dialog opens: a turn may have reported changes since the last check.
  const [opening] = useState(() => (resetChecks += 1));
  const changes = useQuery({
    queryKey: [
      ...adminSandboxesKeys.all,
      'changes',
      opening,
      submitted.map((row) => row.sandboxId),
    ] as const,
    queryFn: ({ signal }) =>
      fetchAdminSandboxes(
        { state: 'all', changesFor: submitted.map((row) => row.sandboxId) },
        signal,
      ),
    enabled: reset,
    staleTime: Infinity,
    gcTime: 0,
  });
  const unpushed = new Map(
    (changes.data?.rows ?? []).map((row) => [row.sandboxId, row.unpushedChanges]),
  );
  const sessionsOf = new Map(
    (changes.data?.rows ?? []).map((row) => [row.sandboxId, row.sessions]),
  );
  // Typing is required unless the server knows every sandbox holds no
  // unpushed work: unpushed changes, a failed check, or an unknown state
  // (a workspace without a Git checkout) all require it.
  const needsTyping =
    reset &&
    !changes.isPending &&
    (changes.isError || submitted.some((row) => unpushed.get(row.sandboxId) !== false));
  const [typed, setTyped] = useState('');
  const confirmed = !needsTyping || typed.trim().toLowerCase() === RESET_WORD;
  const run = useMutation({
    mutationFn: async (targets: readonly AdminSandboxRow[]) => {
      const failures: string[] = [];
      for (const row of targets) {
        if (row.organization === null) {
          failures.push(`${rowName(row)}: no organization`);
          continue;
        }
        try {
          await runAdminSandboxAction(row.organization.id, row.sandboxId, action);
        } catch (error) {
          failures.push(`${rowName(row)}: ${errorMessage(error)}`);
        }
      }
      return { total: targets.length, failures };
    },
    onSettled: () => client.invalidateQueries({ queryKey: adminSandboxesKeys.all }),
    onSuccess: ({ total, failures }) => {
      const done = total - failures.length;
      onDone(
        failures.length === 0
          ? `${ACTION_TEXT[action].verb}: ${ACTION_TEXT[action].done} for ${String(done)} sandbox${done === 1 ? '' : 'es'}.`
          : `${String(done)} of ${String(total)} done. ${failures.join(' ')}`,
        failures.length > 0,
      );
    },
  });
  const verb = ACTION_TEXT[action].verb;
  const plural = submitted.length === 1 ? 'sandbox' : 'sandboxes';
  return (
    <Modal
      open
      onClose={onClose}
      dismissible={!run.isPending}
      title={`${verb} ${String(submitted.length)} ${plural}?`}
      className="max-w-[480px]"
    >
      <div className="flex flex-col gap-4 px-5 pb-5">
        <p className="m-0 text-secondary text-ink-2">
          {action === 'sleep'
            ? 'Each sandbox finishes its current work first; a busy one is refused and keeps running. Its workspace is kept.'
            : action === 'wake'
              ? 'Each sandbox starts again on its workspace within a few seconds, within the quotas.'
              : action === 'reset'
                ? 'Each sandbox’s container and workspace are removed, and a fresh sandbox starts from its image for the same sessions. They clone their repository again and resume on the next prompt; the conversation history is kept. Uncommitted and unpushed work in the sandbox is lost, and queued prompts are cancelled.'
                : 'Every session on these sandboxes stops, and their sandboxes end. The sessions can be resumed later.'}{' '}
          The action is recorded in the audit log.
        </p>
        <ul className="m-0 flex max-h-56 list-none flex-col gap-2 overflow-y-auto p-0 text-secondary">
          {submitted.map((row) => {
            const sessions = sessionsOf.get(row.sandboxId);
            return (
              <li key={row.sandboxId} className="flex min-w-0 flex-col gap-0.5">
                <div className="flex min-w-0 items-baseline justify-between gap-3">
                  <span className="truncate">{rowName(row)}</span>
                  {reset && <ChangesHint state={changesState(changes, unpushed, row.sandboxId)} />}
                </div>
                {reset && sessions !== undefined && sessions.length > 0 && (
                  <ul
                    className="m-0 flex list-none flex-col p-0 pl-3 text-meta text-ink-3"
                    aria-label={`Sessions that lose the workspace of ${rowName(row)}`}
                  >
                    {sessions.map((session) => (
                      <li key={session.id} className="truncate" title={session.title}>
                        {session.title} · {session.owner}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
        {reset && (
          <p className="m-0 text-meta text-ink-3">
            Only changes reported at the end of an agent turn are known; edits made otherwise are
            not.
          </p>
        )}
        {needsTyping && (
          <TextField
            label={`Type ${RESET_WORD} to confirm`}
            hint={
              changes.isError
                ? 'The server could not tell whether these sandboxes hold unpushed work.'
                : 'Some of these sandboxes hold changes that were not pushed.'
            }
            value={typed}
            autoComplete="off"
            onChange={(event) => {
              setTyped(event.target.value);
            }}
          />
        )}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" touchTarget disabled={run.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant={action === 'stop' || reset ? 'destructive' : 'primary'}
            touchTarget
            disabled={
              run.isPending || submitted.length === 0 || !confirmed || (reset && changes.isPending)
            }
            onClick={() => {
              run.mutate(submitted);
            }}
          >
            {run.isPending ? `${verb}…` : `${verb} ${plural}`}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** Number of reset confirmations opened: each one checks unpushed work again. */
let resetChecks = 0;

/** The word typed to confirm a reset that loses reported work. */
const RESET_WORD = 'reset';

type ChangesState = 'checking' | 'unpushed' | 'clean' | 'unknown';

/**
 * What the reset dialog knows of one sandbox's unpushed work.
 *
 * @param changes - The dialog's query: whether it is still loading or failed.
 * @param unpushed - Flags by sandbox id.
 * @param sandboxId - The sandbox.
 * @returns The state to show.
 */
function changesState(
  changes: { isPending: boolean; isError: boolean },
  unpushed: ReadonlyMap<string, boolean | undefined>,
  sandboxId: string,
): ChangesState {
  if (changes.isPending) return 'checking';
  const flag = unpushed.get(sandboxId);
  if (changes.isError || flag === undefined) return 'unknown';
  return flag ? 'unpushed' : 'clean';
}

const CHANGES_TEXT: Record<ChangesState, string> = {
  checking: 'Checking…',
  unpushed: 'Unpushed changes',
  clean: 'No unpushed changes reported',
  unknown: 'Changes unknown',
};

function ChangesHint({ state }: { state: ChangesState }) {
  return (
    <span
      className={cx(
        'shrink-0 text-meta',
        state === 'unpushed' || state === 'unknown' ? 'text-orange' : 'text-ink-3',
      )}
    >
      {CHANGES_TEXT[state]}
    </span>
  );
}
