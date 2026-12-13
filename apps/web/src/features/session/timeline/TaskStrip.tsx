import { useSessionAccess } from '../../../lib/session-access';
import {
  isTerminalSessionStatus,
  type RunningTaskView,
  type SessionStatus,
  type TaskKind,
} from '@app/protocol';
import { useMutation } from '@tanstack/react-query';
import { useRef } from 'react';
import { formatDuration } from '../../../lib/format';
import { errorMessage } from '../../../lib/http';
import { useNow } from '../../../lib/use-now';
import { Icon, type IconName } from '../../../ui/Icon';
import { stopTask } from './api';

/** Icon of each kind of background task. */
const TASK_ICONS: Record<TaskKind, IconName> = {
  shell: 'terminal',
  agent: 'fork',
  monitor: 'monitor',
  workflow: 'route',
  other: 'wrench',
};

/** Rows the strip shows; the others are counted on a last line. */
export const MAX_STRIP_TASKS = 3;

/**
 * Time since a task started, from the shared clock ("9m"). The runner's
 * clock may be ahead of the browser's: a negative time shows as 0s.
 *
 * @param props - When the task started.
 * @returns The duration.
 */
function Elapsed({ startedAt }: { startedAt: string }) {
  const now = useNow();
  const started = Date.parse(startedAt);
  if (Number.isNaN(started)) return null;
  return (
    <span className="num flex-none text-ink-3">
      <span className="sr-only">, running for </span>
      {formatDuration(now - started)}
    </span>
  );
}

/** Props of {@link TaskStrip}. */
export interface TaskStripProps {
  /** Session that owns the tasks. */
  sessionId: string;
  /**
   * Current session status, which may end before the final events arrive;
   * the page passes `stopping` from the user's stop request on.
   */
  status: SessionStatus;
  /** Running background tasks, oldest first. */
  tasks: readonly RunningTaskView[];
}

/**
 * Shows one running task and keeps its stop request and error local to the row.
 *
 * @param props - Task, owning session and whether the stop action is available.
 * @returns The row.
 */
function TaskRow({
  sessionId,
  task,
  canStop,
}: {
  sessionId: string;
  task: RunningTaskView;
  canStop: boolean;
}) {
  const requested = useRef(false);
  const stop = useMutation({
    mutationFn: () => stopTask(sessionId, task.taskId),
    onSettled: () => {
      requested.current = false;
    },
  });
  return (
    <li className="px-3.5 py-2.5 mobile:py-0 [&+&]:border-t [&+&]:border-line">
      <div
        title={task.command ?? task.title}
        className="flex min-h-5 items-center gap-2.5 mobile:min-h-10"
      >
        <Icon name={TASK_ICONS[task.kind]} className="flex-none text-ink-2" />
        <span className="clip min-w-0 flex-1 text-ink">
          {task.title}
          {task.summary !== null && task.summary !== '' && (
            <span className="text-ink-3"> · {task.summary}</span>
          )}
        </span>
        <Elapsed startedAt={task.startedAt} />
        {canStop && (
          <button
            type="button"
            aria-label="Stop task"
            title="Stop task"
            disabled={stop.isPending}
            onClick={() => {
              if (requested.current) return;
              requested.current = true;
              stop.mutate();
            }}
            className="hov inline-flex size-6 flex-none items-center justify-center rounded-control border-0 bg-transparent text-ink-2 disabled:text-ink-4 mobile:size-10"
          >
            <span aria-hidden="true" className="size-3.5 rounded-[3px] bg-current" />
          </button>
        )}
      </div>
      {stop.isError && (
        <p role="alert" className="m-0 pb-1 text-secondary break-words text-red">
          {errorMessage(stop.error)}
        </p>
      )}
    </li>
  );
}

/**
 * Background tasks running now, in a strip just above the composer (SPEC.md
 * "Background task strip"): kind icon, title and latest progress line,
 * duration and a stop action when the runner reports the task can be stopped.
 *
 * @param props - Session and its tasks.
 * @returns The strip, or nothing.
 */
export function TaskStrip({ sessionId, status, tasks }: TaskStripProps) {
  const mayStop = useSessionAccess()('session.prompt') === null;
  if (tasks.length === 0) return null;
  const shown = tasks.slice(-MAX_STRIP_TASKS);
  const more = tasks.length - shown.length;
  return (
    <section
      aria-label="Background tasks"
      // SPEC's strip ground (#1b1c20) is not a token: it sits between panel and surface.
      className="mx-3.5 flex flex-col rounded-t-card border border-b-0 border-line bg-[#1b1c20] text-ui mobile:mx-2 mobile:min-h-0 mobile:overflow-y-auto mobile:overscroll-contain"
    >
      {more > 0 && (
        <p className="m-0 px-3.5 pt-2.5 text-secondary text-ink-3">
          {more} more {more === 1 ? 'task' : 'tasks'} running
        </p>
      )}
      <ul className="m-0 list-none p-0">
        {shown.map((task) => (
          <TaskRow
            key={task.seq}
            sessionId={sessionId}
            task={task}
            canStop={
              mayStop && task.canStop && !isTerminalSessionStatus(status) && status !== 'stopping'
            }
          />
        ))}
      </ul>
    </section>
  );
}
