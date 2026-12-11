import type { SessionStatus } from '@app/protocol';
import { formatDuration } from '../../../lib/format';
import type { Timeline } from '../../../lib/timeline';
import { useNow } from '../../../lib/use-now';
import { cx } from '../../../ui/cx';
import { ThinkingIndicator } from '../../../ui/ThinkingIndicator';
import { TimelineItemView } from './TimelineItemView';

/** A prompt the server accepted but the runner has not echoed yet. */
export interface QueuedPrompt {
  /** Command id returned by `POST /prompts`, echoed by `user.message`. */
  commandId: string;
  /** Prompt text. */
  text: string;
}

/**
 * Thinking indicator of a running turn, with the time since the turn
 * started. The elapsed time sits outside the indicator's live region so
 * screen readers do not hear it every second.
 *
 * @param props - Whether the agent waits for a permission answer, and when the turn started.
 * @returns The indicator.
 */
function TurnActivity({ waiting, startedAt }: { waiting: boolean; startedAt: string | null }) {
  const now = useNow();
  const started = startedAt === null ? Number.NaN : Date.parse(startedAt);
  return (
    <div className="flex items-center gap-2.5">
      <ThinkingIndicator label={waiting ? 'Waiting for your answer' : 'Thinking'} />
      {!Number.isNaN(started) && (
        <span aria-hidden="true" className="num text-[15px] text-ink-3">
          · {formatDuration(now - started)}
        </span>
      )}
    </div>
  );
}

/**
 * A prompt waiting for the runner: a dashed bubble with a "Queued" note.
 *
 * @param props - The prompt text.
 * @returns The bubble.
 */
function QueuedBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end">
      <div className="flex max-w-[80%] flex-col gap-1 rounded-panel border border-dashed border-line-strong px-4 py-2.5 text-chat break-words whitespace-pre-wrap text-ink-2 mobile:max-w-[88%]">
        {text}
        <span className="text-meta text-ink-3">Queued, waiting for the agent…</span>
      </div>
    </div>
  );
}

/** Props of {@link ChatTimeline}. */
export interface ChatTimelineProps {
  /** Session id, for permission answers and output links. */
  sessionId: string;
  /** The folded events. */
  timeline: Timeline;
  /** Prompts sent but not echoed yet. */
  queued: readonly QueuedPrompt[];
  /** Current session status. */
  status: SessionStatus;
}

/**
 * The conversation: every timeline item as its V2 chat block, the queued
 * prompts, and the thinking indicator while a turn runs.
 *
 * @param props - Session id, timeline, queued prompts and status.
 * @returns The list.
 */
export function ChatTimeline({ sessionId, timeline, queued, status }: ChatTimelineProps) {
  return (
    <ol className="m-0 flex list-none flex-col gap-3 p-0">
      {timeline.items.map((item, index) => (
        <li
          key={item.key}
          className={cx('min-w-0', item.kind === 'user-message' && index > 0 && 'pt-3')}
        >
          <TimelineItemView sessionId={sessionId} item={item} />
        </li>
      ))}
      {queued.map((prompt) => (
        <li key={prompt.commandId} className="min-w-0 pt-3">
          <QueuedBubble text={prompt.text} />
        </li>
      ))}
      {timeline.activeTurnId !== null && (
        <li className="min-w-0 pt-1">
          <TurnActivity
            waiting={status === 'waiting_permission'}
            startedAt={timeline.activeTurnStartedAt}
          />
        </li>
      )}
    </ol>
  );
}
