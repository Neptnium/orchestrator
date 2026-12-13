import type { Automation, AutomationRunStatus } from '@app/protocol';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { formatDateTime } from '../../lib/format';
import { Button } from '../../ui/Button';
import { Modal } from '../../ui/Modal';
import { Pill } from '../../ui/Pill';
import { StatusDot } from '../../ui/StatusDot';
import { LoadError, Loading } from './PageLayout';
import { fetchRuns } from './api';
import { describeRunTrigger, runReasons, runStatuses } from './format';

/**
 * Named outcome with the V2 status dot.
 * @param props - The protocol run status.
 * @returns The status pill.
 */
export function RunStatus({ status }: { status: AutomationRunStatus }) {
  const { label, tone } = runStatuses[status];
  return (
    <Pill>
      <StatusDot tone={tone} size={6} />
      {label}
    </Pill>
  );
}

/**
 * Newest-first, cursor-paged history for the selected automation.
 * @param props - Selected automation and close handler.
 * @returns The history dialog.
 */
export function RunHistory({
  automation,
  onClose,
}: {
  automation: Automation;
  onClose: () => void;
}) {
  const query = useInfiniteQuery({
    queryKey: ['automation-runs', automation.id],
    queryFn: ({ pageParam }) => fetchRuns(automation.id, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => (page.hasMore ? page.runs.at(-1)?.id : undefined),
    refetchInterval: (state) => (state.state.error === null ? 15_000 : false),
    retry: false,
  });
  const runs = query.data?.pages.flatMap((page) => page.runs) ?? [];

  return (
    <Modal
      open
      onClose={onClose}
      title="Run history"
      className="max-w-[640px] mobile:[&_button[aria-label=Close]]:min-h-10"
    >
      <p className="clip mb-3 text-ui text-ink-2" title={automation.name}>
        {automation.name}
      </p>
      {query.isPending && <Loading label="Loading run history" />}
      {query.isError && (
        <LoadError
          error={query.error}
          feature="Automation runs"
          retry={() => void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())}
        />
      )}
      {query.isSuccess && runs.length === 0 && (
        <p className="text-secondary text-ink-3">No runs yet.</p>
      )}
      {runs.length > 0 && (
        <ol aria-label="Runs" className="divide-y divide-line border-t border-line">
          {runs.map((run) => (
            <li
              key={run.id}
              className="grid min-w-0 grid-cols-[1fr_auto] items-start gap-x-3 gap-y-1 py-3"
            >
              <div className="min-w-0">
                <time dateTime={run.scheduledFor} className="text-ui">
                  {formatDateTime(run.scheduledFor)}
                </time>
                <span className="ml-2 text-secondary text-ink-3">{describeRunTrigger(run)}</span>
              </div>
              <RunStatus status={run.status} />
              {run.event?.branch != null && (
                <p className="col-span-2 clip text-meta text-ink-3" title={run.event.branch}>
                  Branch <code className="mono">{run.event.branch}</code>
                </p>
              )}
              {run.reason !== null && (
                <p className="col-span-2 text-secondary text-ink-3">{runReasons[run.reason]}</p>
              )}
              {run.message !== null && (
                <p className="col-span-2 clip text-secondary text-ink-3" title={run.message}>
                  {run.message}
                </p>
              )}
              {run.sessionId !== null && (
                <Link
                  to="/sessions/$sessionId"
                  params={{ sessionId: run.sessionId }}
                  className="col-span-2 flex w-fit items-center rounded-control text-secondary underline mobile:min-h-10"
                >
                  Open session
                </Link>
              )}
            </li>
          ))}
        </ol>
      )}
      {query.hasNextPage && !query.isFetchNextPageError && (
        <Button
          className="mt-2 mobile:min-h-10"
          disabled={query.isFetching}
          onClick={() => void query.fetchNextPage()}
        >
          {query.isFetchingNextPage ? 'Loading older runs…' : 'Load older runs'}
        </Button>
      )}
    </Modal>
  );
}
