import type { RunningTaskView, TaskKind } from '@app/protocol';
import { formatDuration } from '../../../lib/format';
import { useNow } from '../../../lib/use-now';
import { Icon, type IconName } from '../../../ui/Icon';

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
  /** Running background tasks, oldest first. */
  tasks: readonly RunningTaskView[];
}

/**
 * Background tasks running now, in a strip just above the composer (SPEC.md
 * "Background task strip"): kind icon, title and latest progress line,
 * duration since the task started. Nothing while no task runs.
 *
 * @remarks
 * No "Stop task" button yet: `POST /api/sessions/:id/tasks/:taskId/stop` is
 * a planned route the server does not serve (see `api.ts`).
 *
 * @param props - The tasks.
 * @returns The strip, or nothing.
 */
export function TaskStrip({ tasks }: TaskStripProps) {
  if (tasks.length === 0) return null;
  const shown = tasks.slice(-MAX_STRIP_TASKS);
  const more = tasks.length - shown.length;
  return (
    <section
      aria-label="Background tasks"
      // SPEC's strip ground (#1b1c20) is not a token: it sits between panel and surface.
      className="mx-3.5 flex flex-col rounded-t-card border border-b-0 border-line bg-[#1b1c20] text-ui mobile:mx-2"
    >
      {more > 0 && (
        <p className="m-0 px-3.5 pt-2.5 text-secondary text-ink-3">
          {more} more {more === 1 ? 'task' : 'tasks'} running
        </p>
      )}
      <ul className="m-0 list-none p-0">
        {shown.map((task) => (
          <li
            key={task.taskId}
            title={task.command ?? task.title}
            className="flex min-h-10 items-center gap-2.5 px-3.5 py-2.5 [&+&]:border-t [&+&]:border-line"
          >
            <Icon name={TASK_ICONS[task.kind]} className="flex-none text-ink-2" />
            <span className="clip min-w-0 flex-1 text-ink">
              {task.title}
              {task.summary !== null && task.summary !== '' && (
                <span className="text-ink-3"> · {task.summary}</span>
              )}
            </span>
            <Elapsed startedAt={task.startedAt} />
          </li>
        ))}
      </ul>
    </section>
  );
}
