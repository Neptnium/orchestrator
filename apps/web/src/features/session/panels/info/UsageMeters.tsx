import type { SessionDetail, SessionEvent, UsageMeterTone } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { errorMessage } from '../../../../lib/http';
import { useNow } from '../../../../lib/use-now';
import { cx } from '../../../../ui/cx';
import { Icon } from '../../../../ui/Icon';
import type { InfoLayout } from './layout';
import { PanelSection } from './PanelSection';
import { RetryButton } from './PullRequestSection';
import { meQuery } from '../../../auth/queries';
import { usageQuery } from './queries';
import {
  currentUsage,
  mayViewPlanLimits,
  sharedMeterLine,
  usageMeterRows,
  usageNote,
  type UsageMeterRow,
} from './usage-view';

/** Fill colour of each of `usageMeterView`'s colours. */
const FILL_CLASS = { blue: 'bg-blue', orange: 'bg-orange', red: 'bg-red' } as const;

/** Colour of the "10% used" text of each tone: the fill's once it is past the pace. */
const USED_TEXT_CLASS: Readonly<Record<UsageMeterTone, string>> = {
  unknown: 'text-ink-3',
  expired: 'text-ink-3',
  critical: 'text-red',
  ahead_of_pace: 'text-orange',
  under_pace: 'text-ink-2',
  unpaced: 'text-ink-2',
};

/**
 * The bar of a meter (SPEC.md "Usage meter with pace marker"): the fill
 * shows how much of the limit is used, the white tick how far through the
 * window "now" is.
 *
 * @param props - The meter.
 * @returns The bar, an image named by the meter's description.
 */
function MeterBar({ row }: { row: UsageMeterRow }) {
  const { fillPercent, nowPercent, color } = row.view;
  return (
    <div
      role="img"
      aria-label={row.description}
      title={row.tick ?? undefined}
      className="relative flex h-7 min-w-0 items-center"
    >
      <div className="h-1.5 w-full overflow-hidden rounded-pill bg-white/8">
        {fillPercent !== null && color !== null && (
          <div
            className={cx('h-full rounded-pill', FILL_CLASS[color])}
            style={{ width: `${String(fillPercent)}%` }}
          />
        )}
      </div>
      {nowPercent !== null && (
        <div
          aria-hidden="true"
          className="absolute top-[7px] -ml-px h-3.5 w-0.5 rounded-[1px] bg-ink shadow-[0_0_0_2px_var(--color-panel)]"
          style={{ left: `${String(nowPercent)}%` }}
        />
      )}
    </div>
  );
}

/** Props of {@link UsageBody}. */
interface UsageBodyProps {
  /** The session, whose driver's account is shown. */
  session: SessionDetail;
  /** Its events, for the live `usage.updated` readings; null when not available. */
  events: readonly SessionEvent[] | null;
  /** Compact rows with a reset column (inline), or wide bars (sheet). */
  layout: InfoLayout;
}

/**
 * The account and its meters, or what stands in for them.
 *
 * @param props - See {@link UsageBodyProps}.
 * @returns The content.
 */
function UsageBody({ session, events, layout }: UsageBodyProps) {
  const now = useNow(60_000);
  const { data: me } = useQuery(meQuery());
  // A plan's account and meters are for its owner and admins, not every reader.
  const visible = me !== undefined && mayViewPlanLimits(me, session);
  const query = useQuery({ ...usageQuery(), enabled: visible });
  const reading = useMemo(
    () => currentUsage(query.data, events, { id: session.id, driver: session.driver }),
    [query.data, events, session.id, session.driver],
  );
  const rows = useMemo(
    () => (reading === null ? [] : usageMeterRows(reading.meters, now)),
    [reading, now],
  );
  if (me === undefined || (visible && reading === null && query.isPending)) {
    return <p className="m-0 text-secondary text-ink-3">Loading usage…</p>;
  }
  if (!visible) {
    return (
      <p className="m-0 text-secondary text-ink-3">
        Plan limits are shown to the session owner and admins.
      </p>
    );
  }
  if (reading === null && query.isError) {
    return (
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <p role="alert" className="m-0 text-secondary text-red">
          Could not load usage: {errorMessage(query.error)}
        </p>
        <RetryButton pending={query.isFetching} onRetry={query.refetch} />
      </div>
    );
  }
  const account = reading?.accountLabel ?? null;
  const sheet = layout === 'sheet';
  // The phone layout has no reset column: a reset time all meters share goes under them.
  const shared = sharedMeterLine(rows, sheet);
  const sharedReset = shared?.reset === true;
  const note = usageNote(rows, now);
  return (
    <>
      <div className="flex min-w-0 items-baseline gap-3">
        <span className="flex-none text-secondary text-ink-3">Account</span>
        <span
          className={cx('clip ml-auto text-ui', account === null ? 'text-ink-3' : 'text-ink-2')}
          title={account ?? undefined}
        >
          {account ?? 'unknown'}
        </span>
      </div>
      {reading === null ? (
        <p className="m-0 text-secondary text-ink-3">The agent has not reported its usage yet.</p>
      ) : rows.length === 0 ? (
        <p className="m-0 text-secondary text-ink-3">
          {reading.meters.length === 0
            ? 'The agent reported no limits.'
            : 'No current reading: the reported windows have reset.'}
        </p>
      ) : (
        // Inline, the list scrolls inside the bounded footer (up to 32 meters).
        <div
          role="group"
          aria-label="Usage meters"
          tabIndex={sheet ? undefined : 0}
          className={sheet ? undefined : 'min-h-0 overflow-y-auto'}
        >
          <div
            className={cx(
              'grid items-center gap-x-2.5 text-secondary',
              sheet
                ? 'grid-cols-[minmax(0,max-content)_minmax(0,1fr)_max-content] gap-x-3'
                : // The reset column keeps 64px when a long title takes the rest.
                  'grid-cols-[minmax(0,max-content)_minmax(64px,1fr)_64px_max-content]',
            )}
          >
            {rows.map((row) => (
              <MeterRow key={row.key} row={row} sheet={sheet} showReset={!sharedReset} />
            ))}
          </div>
        </div>
      )}
      {shared !== null && (
        <p className="num m-0 flex flex-none items-center gap-1.5 text-meta text-ink-3">
          {shared.tick && (
            <span aria-hidden="true" className="h-3 w-0.5 flex-none rounded-[1px] bg-ink" />
          )}
          {shared.text}
        </p>
      )}
      {note !== null && (
        <p className="m-0 flex flex-none items-start gap-1.5 text-secondary text-ink-2">
          <Icon
            name="info"
            size={14}
            className={cx('mt-0.5 flex-none', note.hue === 'red' ? 'text-red' : 'text-orange')}
          />
          {note.text}
        </p>
      )}
    </>
  );
}

/**
 * One meter's cells in the grid: title, reset time (its own column inline,
 * under the title in the sheet when the meters do not share it), bar, used.
 *
 * @param props - The meter, the layout and whether to write its reset time.
 * @returns The cells.
 */
function MeterRow({
  row,
  sheet,
  showReset,
}: {
  row: UsageMeterRow;
  sheet: boolean;
  showReset: boolean;
}) {
  const used = (
    <span className={cx('num text-right whitespace-nowrap', USED_TEXT_CLASS[row.view.tone])}>
      {row.used}
    </span>
  );
  if (sheet) {
    return (
      <>
        <span className="flex min-w-0 flex-col">
          <span className="clip text-ink" title={row.title}>
            {row.title}
          </span>
          {showReset && row.reset !== null && (
            <span className="clip text-meta text-ink-3">{row.reset}</span>
          )}
        </span>
        <MeterBar row={row} />
        {used}
      </>
    );
  }
  return (
    <>
      <span className="clip text-ink" title={row.title}>
        {row.title}
      </span>
      <span className="clip text-ink-3" title={row.reset ?? undefined}>
        {row.reset}
      </span>
      <MeterBar row={row} />
      {used}
    </>
  );
}

/**
 * The account and its usage pinned at the bottom of the inline panel
 * (V2WorkerInfo.html): compact meters with a reset column.
 *
 * @param props - The session and its events.
 * @returns The `Account` section.
 */
export function AccountFooter({
  session,
  events,
}: {
  session: SessionDetail;
  events: readonly SessionEvent[] | null;
}) {
  return (
    <section
      aria-label="Account"
      // At most 45 % of the panel: many meters scroll, the sections above stay reachable.
      className="flex max-h-[45%] min-h-0 flex-none flex-col gap-2 border-t border-line px-5 pt-3.5 pb-4"
    >
      <UsageBody session={session} events={events} layout="inline" />
    </section>
  );
}

/**
 * The "Usage" section of the panel sheet (V2MobilePanel.html): the account
 * and wide meters, the shared tick and reset time written once under them.
 *
 * @param props - The session and its events.
 * @returns The section.
 */
export function UsageSection({
  session,
  events,
}: {
  session: SessionDetail;
  events: readonly SessionEvent[] | null;
}) {
  return (
    <PanelSection title="Usage">
      <UsageBody session={session} events={events} layout="sheet" />
    </PanelSection>
  );
}
