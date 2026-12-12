import type { SessionEvent } from '@app/protocol';
import { useEffect, useRef } from 'react';
import type { AttachmentDraft } from './attachments';
import { promptStarted, type QueueEntry } from './queue';

/** Props of {@link ComposerStatus}. */
interface ComposerStatusProps {
  /** Prompts waiting for a turn. */
  queue: readonly QueueEntry[];
  /** Session events confirming when messages were cancelled or started. */
  events: readonly SessionEvent[];
  /** Queued prompts whose cancellation is in flight. */
  cancelling: ReadonlySet<string>;
  /** Whether a new message is being submitted. */
  sending: boolean;
  /** Files attached to the draft, with their upload states. */
  drafts: readonly AttachmentDraft[];
}

/**
 * Announces queue and upload transitions. Errors and percentage updates are
 * already exposed through the alert and the per-file progress bars.
 *
 * @param props - Queue and attachment state.
 * @returns A persistent polite live region.
 */
export function ComposerStatus({
  queue,
  events,
  cancelling,
  sending,
  drafts,
}: ComposerStatusProps) {
  const region = useRef<HTMLDivElement>(null);
  const previous = useRef({ queue, cancelling, sending, drafts });

  useEffect(() => {
    const before = previous.current;
    previous.current = { queue, cancelling, sending, drafts };
    const messages: string[] = [];

    if (sending && !before.sending) messages.push('Sending message…');
    if (queue !== before.queue || cancelling !== before.cancelling) {
      const previousQueue = new Map(before.queue.map((entry) => [entry.commandId, entry.state]));
      const nowQueued = new Set(queue.map((entry) => entry.commandId));
      const queued = queue.filter(
        ({ commandId, state }) => state === 'queued' && previousQueue.get(commandId) !== 'queued',
      ).length;
      if (queued > 0)
        messages.push(queued === 1 ? 'Message queued.' : `${queued} messages queued.`);
      if (
        queue.some(
          ({ commandId }) => cancelling.has(commandId) && !before.cancelling.has(commandId),
        )
      )
        messages.push('Cancelling queued message…');

      const departed = before.queue.filter(({ commandId }) => !nowQueued.has(commandId));
      const cancelled = departed.filter(({ commandId }) =>
        events.some(
          (event) => event.type === 'prompt.cancelled' && event.payload.commandId === commandId,
        ),
      ).length;
      if (cancelled > 0)
        messages.push(
          cancelled === 1 ? 'Queued message cancelled.' : `${cancelled} queued messages cancelled.`,
        );
      const started = departed.filter(
        ({ commandId, state }) => state === 'queued' && promptStarted(events, commandId),
      ).length;
      if (started > 0)
        messages.push(
          started === 1 ? 'Queued message started.' : `${started} queued messages started.`,
        );
    }

    if (drafts !== before.drafts) {
      const previousDrafts = new Map(before.drafts.map((draft) => [draft.key, draft.status]));
      const added: string[] = [];
      const uploaded: string[] = [];
      for (const draft of drafts) {
        const from = previousDrafts.get(draft.key);
        if (from === draft.status) continue;
        if (draft.status === 'uploaded') uploaded.push(draft.name);
        else if (draft.status === 'uploading') {
          if (from === 'failed') messages.push(`Retrying upload of ${draft.name}.`);
          else added.push(draft.name);
        }
      }
      if (added.length > 0)
        messages.push(
          added.length === 1 ? `Uploading ${added[0]}.` : `Uploading ${added.length} files.`,
        );
      if (uploaded.length > 0)
        messages.push(
          uploaded.length === 1 ? `Uploaded ${uploaded[0]}.` : `Uploaded ${uploaded.length} files.`,
        );
    }

    // Replace the text node so two consecutive identical announcements
    // still update the live region. Leave it untouched on progress ticks.
    if (messages.length > 0) region.current?.replaceChildren(messages.join(' '));
  }, [queue, events, cancelling, sending, drafts]);

  return <div ref={region} role="status" aria-label="Composer" className="sr-only" />;
}
