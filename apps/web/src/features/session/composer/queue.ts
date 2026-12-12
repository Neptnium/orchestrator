import { queuedPrompts, type AttachmentRef, type SessionEvent } from '@app/protocol';

/*
 * The prompts waiting above the composer: those the event log says are
 * queued (`queuedPrompts`, so they survive a reload), then those the server
 * accepted that the runner has not echoed yet.
 */

/** A prompt sent from this page whose `user.message` has not arrived yet. */
export interface SentPrompt {
  /** Command id returned by `POST /prompts`, echoed by `user.message`. */
  commandId: string;
  /** Prompt text. */
  text: string;
  /** Attached files. */
  attachments: AttachmentRef[];
}

/** One prompt waiting for its turn. */
export interface QueueEntry {
  /** Command id of the prompt. */
  commandId: string;
  /** Prompt text. */
  text: string;
  /** Attached files. */
  attachments: AttachmentRef[];
  /** `sent`: accepted by the server, not echoed by the runner yet; `queued`: in the runner's queue. */
  state: 'sent' | 'queued';
}

/**
 * Lists the prompts waiting for a turn, in the order they will run.
 *
 * @param events - The session's events, in seq order.
 * @param sent - Prompts sent from this page.
 * @returns Queued prompts (from the events), then sent ones neither echoed
 *   nor cancelled yet.
 */
export function promptQueue(
  events: readonly SessionEvent[],
  sent: readonly SentPrompt[],
): QueueEntry[] {
  // Echoed prompts are in the events; cancelled ones never run.
  const echoed = new Set<string>();
  for (const event of events) {
    if (event.type === 'user.message' || event.type === 'prompt.cancelled') {
      echoed.add(event.payload.commandId);
    }
  }
  return [
    ...queuedPrompts(events).map(({ commandId, text, attachments }): QueueEntry => ({
      commandId,
      text,
      attachments,
      state: 'queued',
    })),
    ...sent
      .filter((prompt) => !echoed.has(prompt.commandId))
      .map((prompt): QueueEntry => ({ ...prompt, state: 'sent' })),
  ];
}
