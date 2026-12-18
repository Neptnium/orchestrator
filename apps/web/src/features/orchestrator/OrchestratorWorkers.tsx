import { sessionDisplayTitle } from '@app/protocol';
import { Link } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Popover } from '../../ui/Popover';
import { useScopeSessions } from '../projects/use-sidebar';
import { SessionActivityIcon } from '../session/SessionActivityIcon';
import { WorkerReportDetails } from '../session/panels/info/WorkerReport';

/**
 * Lists a conversation's live workers with their latest coordination reports.
 * @param props - Project and parent orchestrator session.
 * @returns The Workers button and list popover.
 */
export function OrchestratorWorkers({
  projectId,
  parentId,
}: {
  projectId: string;
  parentId: string;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const { sessions, error } = useScopeSessions(projectId, false, open);
  const workers = sessions?.filter((session) => session.parentSessionId === parentId);
  return (
    <>
      <Button
        ref={anchor}
        aria-label="Workers"
        aria-haspopup="dialog"
        aria-expanded={open}
        touchTarget
        onClick={() => {
          setOpen(!open);
        }}
      >
        <Icon name="fork" size={16} className="hidden mobile:block" />
        <span className="mobile:sr-only">Workers</span>
      </Button>
      <Popover
        open={open}
        onClose={() => {
          setOpen(false);
        }}
        anchorRef={anchor}
        label="Workers"
        placement="bottom-end"
        className="w-[min(400px,calc(100vw-16px))] gap-2 p-3"
      >
        <h2 className="m-0 px-2 text-ui font-semibold">Workers</h2>
        {error !== null ? (
          <p role="alert" className="m-0 text-secondary text-ink-2">
            Could not load workers. {errorMessage(error)}
          </p>
        ) : workers === undefined ? (
          <p role="status" className="m-0 text-secondary text-ink-3">
            Loading workers…
          </p>
        ) : workers.length === 0 ? (
          <p className="m-0 text-secondary text-ink-3">No workers yet</p>
        ) : (
          <ul className="m-0 max-h-[60dvh] list-none divide-y divide-line overflow-y-auto p-0">
            {workers.map((worker) => (
              <li key={worker.id} className="py-2">
                <Link
                  to="/sessions/$sessionId"
                  params={{ sessionId: worker.id }}
                  className="hov flex min-h-8 items-center gap-2 rounded-control px-2 text-ui text-ink mobile:min-h-10"
                >
                  <SessionActivityIcon activity={worker.activity} size={14} labelled />
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {sessionDisplayTitle(worker)}
                  </span>
                </Link>
                {worker.latestWorkerReport !== undefined && (
                  <div className="px-2 pt-1 pl-[30px]">
                    <WorkerReportDetails report={worker.latestWorkerReport} />
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        <Button
          className="self-end"
          touchTarget
          onClick={() => {
            setOpen(false);
          }}
        >
          Cancel
        </Button>
      </Popover>
    </>
  );
}
