import { promptSourceLabel, type PromptSource } from '@app/protocol';
import { Link } from '@tanstack/react-router';
import { Icon } from '../../ui/Icon';
import { IdleCircle } from '../../ui/IdleCircle';
import { formatClock } from './format';

/** Props of {@link WorkerWaitingLine}. */
export interface WorkerWaitingLineProps {
  /** Its source: the worker that waits, and why. */
  source: Extract<PromptSource, { kind: 'worker_waiting' }>;
  /** When the orchestrator's runner accepted the notice. */
  ts: string;
}

/**
 * The line of an orchestrator's chat that says a worker it created waits
 * (docs/protocol.md "A worker waits"): "speed-trap needs your input" with
 * the orange message icon, "… is waiting for instructions" with the idle
 * circle, "… failed" in red; the line links to the worker. A collapsed line
 * of SPEC.md "Chat blocks", never the user's bubble.
 *
 * @param props - Source and time.
 * @returns The line.
 */
export function WorkerWaitingLine({ source, ts }: WorkerWaitingLineProps) {
  const icon =
    source.reason === 'needs_input' ? (
      <Icon name="message" size={15} className="flex-none text-orange" />
    ) : source.reason === 'failed' ? (
      <Icon name="x" size={15} className="flex-none text-red" />
    ) : (
      <IdleCircle size={15} className="flex-none text-ink-3" />
    );
  return (
    <div className="flex min-h-7 max-w-full min-w-0 items-center gap-2 text-ui text-ink-3 mobile:min-h-10">
      {icon}
      <Link
        to="/sessions/$sessionId"
        params={{ sessionId: source.sessionId }}
        className="clip min-w-0 text-ink-2 no-underline hover:underline"
      >
        {promptSourceLabel(source)}
      </Link>
      <time dateTime={ts} className="num flex-none text-meta text-ink-3">
        {formatClock(ts)}
      </time>
    </div>
  );
}
