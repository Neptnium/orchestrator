import {
  AUDIT_ACTOR_KINDS,
  AUDIT_OUTCOMES,
  AUDIT_TARGET_KINDS,
  isAllowed,
  type AuditEvent,
  type AuditEventFilter,
} from '@app/protocol';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useId, useMemo, type ChangeEvent, type ReactNode } from 'react';
import { errorMessage } from '../../lib/http';
import { formatDateTime } from '../../lib/format';
import { Button } from '../../ui/Button';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Spinner } from '../../ui/Spinner';
import { StatusDot } from '../../ui/StatusDot';
import { TextField } from '../../ui/TextField';
import { TONE_TEXT_CLASS } from '../../ui/tone';
import { meQuery } from '../auth/queries';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { organizationActor, useOrganizationAccess } from '../organizations/access';
import { Notice } from '../source-control/parts';
import {
  AUDIT_ADMIN_REQUIRED_TEXT,
  AUDIT_MISSING_TEXT,
  auditExportUrl,
  fetchAuditEvents,
  isAuditAdminRequired,
  isMissingAuditRoute,
} from './api';
import {
  ACTION_GROUPS,
  ACTION_LABELS,
  ACTOR_KIND_LABELS,
  actionLabel,
  actorId,
  actorText,
  metadataText,
  OUTCOME_LOOK,
  shortId,
  targetKindLabel,
} from './format';
import {
  auditFilterOf,
  hasAuditFilters,
  isReversedRange,
  NO_AUDIT_FILTERS,
  type AuditLogSearch,
} from './search';

/** Query keys of the audit log page. */
export const auditLogKeys = {
  all: ['audit-log'] as const,
  events: (filter: Partial<AuditEventFilter>) => ['audit-log', 'events', filter] as const,
};

/** Props of {@link AuditLogPage}. */
export interface AuditLogPageProps {
  /** The filters, from the URL. */
  search: AuditLogSearch;
  /**
   * Changes the filters in the URL. Takes an update of the current filters,
   * so two changes in a row (before the URL has moved) both apply.
   */
  onSearch: (update: (current: AuditLogSearch) => AuditLogSearch) => void;
}

/**
 * The instance settings page "Audit log" (`/settings/audit-log`), for
 * admins: the security-relevant actions of the server, newest first, with
 * filters (dates, action, outcome, actor kind, and one actor or target
 * picked from the table), and an export of what the filters select as CSV
 * or JSON lines. SPEC.md has no table: this one is derived from the
 * settings rows (hairlines, 13px secondary text, 12px meta, mono ids).
 *
 * @param props - The filters and their setter.
 * @returns The page.
 */
export function AuditLogPage({ search, onSearch }: AuditLogPageProps) {
  return (
    <InstanceSettingsLayout
      title="Audit log"
      groupTitle="Activity"
      maxWidth={1120}
      description="Security-relevant activity, including sign-ins, settings changes, permission answers and automation activity. Retention follows the server’s audit policy."
    >
      <AuditLogContent search={search} onSearch={onSearch} />
    </InstanceSettingsLayout>
  );
}

/**
 * Everything under the title: a notice for an account that may not read the
 * log or a server without one, else the filters, the export and the table.
 *
 * @param props - The filters and their setter.
 * @returns The content.
 */
function AuditLogContent({ search, onSearch }: AuditLogPageProps) {
  const me = useQuery(meQuery());
  const access = useOrganizationAccess(undefined);
  const global = isAllowed(organizationActor(me.data, null), 'audit_log.read');
  const current = me.data?.currentOrganization;
  const legacy = me.data !== undefined && me.data.admin === undefined && current === undefined;
  const allowed = global || legacy || (current != null && access('audit_log.read') === null);
  const organizationId = global ? undefined : current?.id;
  const filter = useMemo(
    () => ({ ...auditFilterOf(search), organizationId }),
    [search, organizationId],
  );
  const events = useInfiniteQuery({
    queryKey: auditLogKeys.events(filter),
    queryFn: ({ pageParam, signal }) => fetchAuditEvents(filter, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: allowed,
    staleTime: 0,
  });

  if (!allowed || isAuditAdminRequired(events.error)) {
    return <Notice tone="info">{AUDIT_ADMIN_REQUIRED_TEXT}</Notice>;
  }
  if (isMissingAuditRoute(events.error)) return <Notice tone="info">{AUDIT_MISSING_TEXT}</Notice>;

  const rows = events.data?.pages.flatMap((page) => page.events) ?? [];
  let body: ReactNode;
  if (events.data === undefined && events.isError) {
    body = (
      <Notice
        tone="error"
        end={
          <Button
            className="-my-1.5"
            disabled={events.isFetching}
            onClick={() => void events.refetch()}
          >
            Try again
          </Button>
        }
      >
        Could not load the audit log: {errorMessage(events.error)}
      </Notice>
    );
  } else if (events.data === undefined) {
    body = (
      <div className="flex justify-center py-8">
        <Spinner size={18} tone="idle" label="Loading the audit log" />
      </div>
    );
  } else if (rows.length === 0) {
    body = (
      <p className="m-0 py-6 text-center text-ink-3">
        {hasAuditFilters(search) ? 'No event matches these filters.' : 'No event yet.'}
      </p>
    );
  } else {
    body = (
      <>
        <EventTable events={rows} onSearch={onSearch} />
        {events.isFetchNextPageError && (
          <Notice tone="error">Could not load older events: {errorMessage(events.error)}</Notice>
        )}
        {events.hasNextPage && (
          <Button
            className="self-start mobile:min-h-10"
            disabled={events.isFetching}
            onClick={() => void events.fetchNextPage()}
          >
            {events.isFetchingNextPage ? 'Loading older events…' : 'Load older events'}
          </Button>
        )}
      </>
    );
  }

  return (
    <>
      {organizationId !== undefined && (
        <p className="m-0 text-secondary text-ink-3">Showing events for {current?.name}.</p>
      )}
      <Filters search={search} onSearch={onSearch} />
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-secondary text-ink-3">Export what the filters select:</span>
        <ExportLink href={auditExportUrl(filter, 'csv')} disabled={isReversedRange(search)}>
          CSV
        </ExportLink>
        <ExportLink href={auditExportUrl(filter, 'jsonl')} disabled={isReversedRange(search)}>
          JSON lines
        </ExportLink>
      </div>
      {body}
    </>
  );
}

/** Classes of an export link, and of its disabled stand-in. */
const EXPORT_CLASS =
  'inline-flex h-[34px] items-center gap-2 rounded-control border border-line px-2.5 text-ui no-underline mobile:min-h-10';

/**
 * A download link styled as a ghost button. The server answers the file as
 * an attachment, so the page stays. While the filters are invalid (a
 * reversed range the list does not apply) it is a disabled stand-in, not a
 * link: nothing can be downloaded that the form does not show.
 *
 * @param props - The address, whether it is disabled, and the label.
 * @returns The link, or its disabled stand-in.
 */
function ExportLink({
  href,
  disabled,
  children,
}: {
  href: string;
  disabled: boolean;
  children: ReactNode;
}) {
  if (disabled) {
    return (
      <span
        aria-disabled="true"
        title="Fix the date range first"
        className={cx(EXPORT_CLASS, 'cursor-not-allowed text-ink-4')}
      >
        <Icon name="arrow-down" />
        {children}
      </span>
    );
  }
  return (
    <a href={href} download className={cx(EXPORT_CLASS, 'hov text-ink-2 hover:text-ink-2')}>
      <Icon name="arrow-down" />
      {children}
    </a>
  );
}

/** Props of {@link SelectField}. */
interface SelectFieldProps {
  /** Label above the select. */
  label: string;
  /** The selected value, or `''` for "all". */
  value: string;
  /** Called with the new value (`''` for "all"). */
  onChange: (value: string) => void;
  /** The options, the "all" option included. */
  children: ReactNode;
}

/**
 * A labelled native select, styled like the text fields (SPEC.md: surface
 * fill, input border, radius 8, 34px): the browser's own list stays
 * accessible on every device.
 *
 * @param props - Label, value, handler and options.
 * @returns The field.
 */
function SelectField({ label, value, onChange, children }: SelectFieldProps) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="text-secondary font-medium text-ink-2">
        {label}
      </label>
      <select
        id={id}
        value={value}
        onChange={(event: ChangeEvent<HTMLSelectElement>) => {
          onChange(event.target.value);
        }}
        className="h-[34px] min-w-0 rounded-control border border-input-stroke bg-surface px-2 text-ui text-ink mobile:min-h-10"
      >
        {children}
      </select>
    </div>
  );
}

/**
 * The filters: dates, action, outcome and actor kind, then the actor or
 * target picked from the table as removable chips.
 *
 * @param props - The filters and their setter.
 * @returns The filter bar.
 */
function Filters({ search, onSearch }: AuditLogPageProps) {
  const set = (changes: Partial<AuditLogSearch>): void => {
    onSearch((current) => ({ ...current, ...changes }));
  };
  const reversed = isReversedRange(search);
  return (
    <section aria-label="Filters" className="flex flex-col gap-3">
      <div className="grid grid-cols-[repeat(auto-fill,minmax(170px,1fr))] items-start gap-3">
        <TextField
          label="From"
          type="date"
          value={search.from ?? ''}
          max={search.to}
          onChange={(event) => {
            set({ from: event.target.value === '' ? undefined : event.target.value });
          }}
        />
        <TextField
          label="To"
          type="date"
          value={search.to ?? ''}
          min={search.from}
          error={reversed ? 'Pick a day on or after the first one' : null}
          onChange={(event) => {
            set({ to: event.target.value === '' ? undefined : event.target.value });
          }}
        />
        <SelectField
          label="Action"
          value={search.action ?? ''}
          onChange={(value) => {
            set({
              action: Object.hasOwn(ACTION_LABELS, value)
                ? (value as keyof typeof ACTION_LABELS)
                : undefined,
            });
          }}
        >
          <option value="">All actions</option>
          {ACTION_GROUPS.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.actions.map((action) => (
                <option key={action} value={action}>
                  {ACTION_LABELS[action]}
                </option>
              ))}
            </optgroup>
          ))}
        </SelectField>
        <SelectField
          label="Outcome"
          value={search.outcome ?? ''}
          onChange={(value) => {
            set({ outcome: AUDIT_OUTCOMES.find((outcome) => outcome === value) });
          }}
        >
          <option value="">All outcomes</option>
          {AUDIT_OUTCOMES.map((outcome) => (
            <option key={outcome} value={outcome}>
              {OUTCOME_LOOK[outcome].label}
            </option>
          ))}
        </SelectField>
        <SelectField
          label="Actor"
          value={search.actorKind ?? ''}
          onChange={(value) => {
            set({ actorKind: AUDIT_ACTOR_KINDS.find((kind) => kind === value) });
          }}
        >
          <option value="">Anyone</option>
          {AUDIT_ACTOR_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {ACTOR_KIND_LABELS[kind]}
            </option>
          ))}
        </SelectField>
      </div>
      {hasAuditFilters(search) && (
        <div className="flex flex-wrap items-center gap-2">
          {search.actorId !== undefined && (
            <FilterChip
              label={`Actor ${shortId(search.actorId)}`}
              title={search.actorId}
              onRemove={() => {
                set({ actorId: undefined });
              }}
            />
          )}
          {search.targetKind !== undefined && (
            <FilterChip
              label={`${targetKindLabel(search.targetKind)}${
                search.targetId === undefined ? '' : ` ${shortId(search.targetId)}`
              }`}
              title={search.targetId ?? search.targetKind}
              onRemove={() => {
                set({ targetKind: undefined, targetId: undefined });
              }}
            />
          )}
          <Button
            className="mobile:min-h-10"
            onClick={() => {
              onSearch(() => NO_AUDIT_FILTERS);
            }}
          >
            Clear filters
          </Button>
        </div>
      )}
    </section>
  );
}

/**
 * An active filter on one actor or target, with its remove button.
 *
 * @param props - Its text, the whole id, and the remove handler.
 * @returns The chip.
 */
function FilterChip({
  label,
  title,
  onRemove,
}: {
  label: string;
  title: string;
  onRemove: () => void;
}) {
  return (
    <span
      title={title}
      className="inline-flex h-7 items-center gap-1 rounded-chip bg-surface-2 pr-0.5 pl-2.5 text-secondary text-ink"
    >
      {label}
      <IconButton
        icon="x"
        size={24}
        iconSize={12}
        muted
        label={`Remove the filter ${label}`}
        onClick={onRemove}
      />
    </span>
  );
}

/** Props of {@link EventTable}. */
interface EventTableProps extends Pick<AuditLogPageProps, 'onSearch'> {
  /** The events, newest first. */
  events: AuditEvent[];
}

/** Classes of a table cell. */
const CELL = 'px-3 py-2.5 align-top';

/**
 * The events, newest first: time, actor, action with its details, target,
 * outcome and where the request came from. An actor or target is a button
 * that keeps only its events. Scrolls sideways on narrow screens.
 *
 * @param props - The events and the filter setter.
 * @returns The table.
 */
function EventTable({ events, onSearch }: EventTableProps) {
  return (
    <div className="overflow-x-auto rounded-card border border-line">
      <table className="w-full min-w-[820px] border-collapse text-left text-secondary">
        <caption className="v2-sr-only">Audit events, newest first</caption>
        <thead>
          <tr className="border-b border-line text-meta text-ink-3">
            {['Time', 'Actor', 'Action', 'Target', 'Outcome', 'Source'].map((column) => (
              <th key={column} scope="col" className="px-3 py-2 font-medium">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {events.map((event) => (
            <EventRow key={event.id} event={event} onSearch={onSearch} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * One event of the table.
 *
 * @param props - The event and the filter setter.
 * @returns The row.
 */
function EventRow({
  event,
  onSearch,
}: Pick<AuditLogPageProps, 'onSearch'> & { event: AuditEvent }) {
  const outcome = OUTCOME_LOOK[event.outcome];
  const actor = actorText(event.actor);
  const pickedActor = actorId(event.actor);
  const details = metadataText(event);
  const target = targetKindLabel(event.target.kind);
  const targetId = event.target.id;
  // A newer server's target kind cannot be a filter of this client.
  const targetKind = AUDIT_TARGET_KINDS.find((kind) => kind === event.target.kind);
  return (
    <tr>
      <td className={cx(CELL, 'whitespace-nowrap text-ink-2')}>
        <time dateTime={event.occurredAt} title={event.occurredAt}>
          {formatDateTime(event.occurredAt)}
        </time>
      </td>
      <td className={cx(CELL, 'max-w-[220px]')}>
        {pickedActor === null ? (
          <span className="text-ink-2">{actor}</span>
        ) : (
          <PickButton
            label={`Show only the events of ${actor}`}
            title={pickedActor}
            onClick={() => {
              onSearch((current) => ({ ...current, actorId: pickedActor }));
            }}
          >
            {actor}
          </PickButton>
        )}
      </td>
      <td className={cx(CELL, 'max-w-[320px]')}>
        <div className="text-ink">{actionLabel(event.action)}</div>
        {details !== '' && (
          <details className="text-meta text-ink-3">
            <summary className="cursor-pointer">Details</summary>
            <div className="mono mt-1 [overflow-wrap:anywhere]">{details}</div>
          </details>
        )}
      </td>
      <td className={cx(CELL, 'whitespace-nowrap')}>
        {targetId === null || targetKind === undefined ? (
          <span className="text-ink-2" title={targetId ?? undefined}>
            {target}
            {targetId !== null && <span className="mono text-ink-3"> {shortId(targetId)}</span>}
          </span>
        ) : (
          <PickButton
            label={`Show only the events of ${target} ${targetId}`}
            title={targetId}
            onClick={() => {
              onSearch((current) => ({ ...current, targetKind, targetId }));
            }}
          >
            {target} <span className="mono text-ink-3">{shortId(targetId)}</span>
          </PickButton>
        )}
      </td>
      <td className={cx(CELL, 'whitespace-nowrap')}>
        <span
          className={cx(
            'inline-flex items-center gap-1.5 font-medium',
            TONE_TEXT_CLASS[outcome.tone],
          )}
        >
          <StatusDot tone={outcome.tone} />
          {outcome.label}
        </span>
      </td>
      <td className={cx(CELL, 'max-w-[200px]')}>
        <div className="mono text-ink-2">{event.ip ?? '—'}</div>
        {event.userAgent !== null && (
          <div className="clip text-meta text-ink-3" title={event.userAgent}>
            {event.userAgent}
          </div>
        )}
      </td>
    </tr>
  );
}

/**
 * A table value that, clicked, keeps only the events it names.
 *
 * @param props - Accessible label, the whole id, the handler and the text.
 * @returns The button.
 */
function PickButton({
  label,
  title,
  onClick,
  children,
}: {
  label: string;
  title: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title}
      onClick={onClick}
      className="clip max-w-full rounded-control border-0 bg-transparent p-0 text-left text-ink-2 underline-offset-2 hover:text-ink hover:underline"
    >
      {children}
    </button>
  );
}
