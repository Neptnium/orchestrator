import { type SessionEvent, type WorkerReport, type WorkerReportState } from '@app/protocol';
import { formatDateTime } from '../../../../lib/format';
import { Chip } from '../../../../ui/Chip';
import { cx } from '../../../../ui/cx';
import { Icon } from '../../../../ui/Icon';
import { StatusDot } from '../../../../ui/StatusDot';
import type { StatusTone } from '../../../../ui/tone';
import { PanelSection } from './PanelSection';

const states: Readonly<Record<WorkerReportState, { label: string; tone: StatusTone }>> = {
  checkpoint: { label: 'Checkpoint', tone: 'blue' },
  needs_input: { label: 'Needs input', tone: 'orange' },
  stuck: { label: 'Stuck', tone: 'red' },
  done: { label: 'Done', tone: 'green' },
  waiting: { label: 'Waiting', tone: 'idle' },
  blocked: { label: 'Blocked', tone: 'orange' },
};

/**
 * Draws a worker's report with its note and pull request.
 * @param props - Report, and whether to show the full note and timestamp.
 * @returns A report row for a card, the timeline, or the Info panel.
 */
export function WorkerReportDetails({
  report,
  full = false,
}: {
  report: WorkerReport;
  full?: boolean;
}) {
  const { label, tone } = states[report.state];
  return (
    <div className="min-w-0 space-y-1 text-secondary">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Chip variant="neutral">
          <StatusDot tone={tone} />
          {label}
        </Chip>
        {full && (
          <time className="text-meta text-ink-3" dateTime={report.createdAt}>
            {formatDateTime(report.createdAt)}
          </time>
        )}
        {report.prUrl !== undefined && (
          <a
            href={report.prUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-chip text-ink-2 hover:underline mobile:min-h-10"
          >
            <Icon name="pull-request" size={12} />
            Pull request
          </a>
        )}
      </div>
      {report.note !== undefined && (
        <p
          className={cx(
            'm-0 whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere]',
            !full && 'line-clamp-2',
          )}
          title={full ? undefined : report.note}
        >
          {report.note}
        </p>
      )}
      {full && report.waitingForMs !== undefined && (
        <p className="m-0 text-meta text-ink-3">
          Expected until{' '}
          {formatDateTime(
            new Date(Date.parse(report.createdAt) + report.waitingForMs).toISOString(),
          )}
        </p>
      )}
    </div>
  );
}

/**
 * Selects the first occurrence of each receipt from the worker's durable event history.
 * @param events - Session events in sequence order.
 * @returns Worker report events in sequence order.
 */
export function workerReportEvents(events: readonly SessionEvent[]) {
  const seen = new Set<string>();
  return events.filter((event): event is Extract<SessionEvent, { type: 'worker.report' }> => {
    if (event.type !== 'worker.report' || seen.has(event.payload.id)) return false;
    seen.add(event.payload.id);
    return true;
  });
}

/**
 * Shows the worker's report history from the session stream, most recent first.
 * @param props - Events available for this worker.
 * @returns The Info panel section.
 */
export function WorkerReportHistory({ events }: { events: readonly SessionEvent[] | null }) {
  const reports = workerReportEvents(events ?? []).reverse();
  return (
    <PanelSection title="Worker reports" gap="rows">
      {events === null ? (
        <p role="status" className="m-0 text-secondary text-ink-3">
          Loading reports…
        </p>
      ) : reports.length === 0 ? (
        <p className="m-0 text-secondary text-ink-3">No reports yet</p>
      ) : (
        <ul className="m-0 list-none divide-y divide-line p-0">
          {reports.map((event) => (
            <li key={event.payload.id} className="py-2">
              <WorkerReportDetails report={{ ...event.payload, createdAt: event.ts }} full />
            </li>
          ))}
        </ul>
      )}
    </PanelSection>
  );
}
