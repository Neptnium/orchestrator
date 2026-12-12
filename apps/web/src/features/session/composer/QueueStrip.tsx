import { cx } from '../../../ui/cx';
import { Icon } from '../../../ui/Icon';
import { IconButton } from '../../../ui/IconButton';
import type { QueueEntry } from './queue';

/** Longest excerpt of a prompt in a cancel button's accessible name. */
const NAME_EXCERPT = 60;

/**
 * Shortens a prompt for an accessible name.
 *
 * @param text - Prompt text.
 * @returns The first line, cut at {@link NAME_EXCERPT} characters.
 */
function excerpt(text: string): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > NAME_EXCERPT ? `${line.slice(0, NAME_EXCERPT - 1)}…` : line;
}

/** Props of {@link QueueStrip}. */
export interface QueueStripProps {
  /** Prompts waiting for a turn, in the order they will run. */
  entries: readonly QueueEntry[];
  /** Command ids whose cancellation is on its way. */
  cancelling: ReadonlySet<string>;
  /** Cancels a queued prompt (`DELETE /prompts/:commandId`). */
  onCancel: (commandId: string) => void;
  /** Whether prompts can still be cancelled (false once the session ended). */
  canCancel?: boolean;
}

/**
 * The prompts waiting above the composer, in order, each with its cancel
 * button. Drawn like SPEC.md's "Background task strip" (the strip attached
 * to the composer's top edge): SPEC has no queue component, the strip is the
 * nearest one. Text on one line with an ellipsis; the full text in the
 * title. A prompt the runner has not echoed yet reads "Sending…" and cannot
 * be cancelled yet. The list is capped at a quarter of the viewport and
 * scrolls, so the composer and its Stop button stay on screen.
 *
 * @param props - Entries, cancelling ids and cancel handler.
 * @returns The strip, or nothing when the queue is empty.
 */
export function QueueStrip({ entries, cancelling, onCancel, canCancel = true }: QueueStripProps) {
  if (entries.length === 0) return null;
  const count = entries.length;
  return (
    <section
      aria-label={count === 1 ? '1 queued message' : `${count} queued messages`}
      // #1b1c20: the strip fill of SPEC.md "Background task strip" (not a token).
      className="mx-3.5 rounded-t-card border border-b-0 border-line bg-[#1b1c20] mobile:mx-3 mobile:flex mobile:min-h-0 mobile:flex-col"
    >
      {/* Bounded, scrolling on its own: many queued prompts never push the composer off screen. */}
      <ol className="m-0 flex max-h-[25dvh] list-none flex-col overflow-y-auto overscroll-contain p-0 mobile:max-h-[calc(var(--session-viewport-height,100dvh)*0.25)]">
        {entries.map((entry, index) => {
          const busy = cancelling.has(entry.commandId);
          // Until the runner echoes it the server cannot find it to cancel (it answers 409).
          const sending = entry.state === 'sent';
          const files = entry.attachments.length;
          return (
            <li
              key={entry.commandId}
              className={cx(
                'flex min-h-11 shrink-0 items-center gap-2.5 py-1.5 pr-2 pl-3.5',
                index > 0 && 'border-t border-line',
              )}
            >
              <span aria-hidden="true" className="num w-3 flex-none text-secondary text-ink-3">
                {index + 1}
              </span>
              <span className="clip min-w-0 flex-1 text-ui text-ink" title={entry.text}>
                {entry.text}
              </span>
              {files > 0 && (
                <span className="inline-flex flex-none items-center gap-1 text-secondary text-ink-3">
                  <Icon name="file" size={13} />
                  <span className="num">{files}</span>
                  <span className="v2-sr-only">{files === 1 ? 'file' : 'files'}</span>
                </span>
              )}
              <span className="flex-none text-secondary text-ink-3">
                {busy ? 'Cancelling…' : sending ? 'Sending…' : 'Queued'}
              </span>
              <IconButton
                icon="x"
                size={28}
                iconSize={14}
                muted
                label={`Cancel queued message: ${excerpt(entry.text)}`}
                title={
                  sending
                    ? 'It can be cancelled once the agent has queued it'
                    : 'Remove from the queue'
                }
                disabled={busy || sending || !canCancel}
                onClick={() => {
                  onCancel(entry.commandId);
                }}
                className="mobile:size-10"
              />
            </li>
          );
        })}
      </ol>
    </section>
  );
}
