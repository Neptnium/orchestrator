import type { AttachmentRef } from './attachments.js';
import type { PromptSource } from './automation.js';
import type { SessionEvent } from './events.js';

/** A prompt accepted by the runner whose turn has not started yet. */
export interface QueuedPromptView {
  /** Command id of the prompt (as in its `user.message`). */
  commandId: string;
  /** Prompt text. */
  text: string;
  /** Attached files; empty when none. */
  attachments: AttachmentRef[];
  /** Where the prompt comes from when the user did not type it; null: the user typed it. */
  source: PromptSource | null;
  /** Seq of the `user.message` event. */
  seq: number;
  /** When the runner accepted the prompt. */
  ts: string;
}

/**
 * Lists the prompts still waiting in a session's queue, oldest first.
 *
 * @remarks
 * A prompt enters the queue with its `user.message` and leaves it with the
 * `turn.started` naming its `commandId`, or with a `prompt.cancelled`. A
 * `turn.started` without `commandId` (written before the field existed)
 * starts the oldest queued prompt: the runner always ran prompts in order.
 * `session.detached` and the terminal events empty the queue: the runner
 * drops what was still queued.
 *
 * @param events - The session's events, in seq order.
 * @returns The queued prompts, in the order they will run.
 */
export function queuedPrompts(events: readonly SessionEvent[]): QueuedPromptView[] {
  let queue: QueuedPromptView[] = [];
  for (const event of events) {
    switch (event.type) {
      case 'user.message': {
        const { commandId, text, attachments, source } = event.payload;
        queue.push({
          commandId,
          text,
          attachments: attachments ?? [],
          source: source ?? null,
          seq: event.seq,
          ts: event.ts,
        });
        break;
      }
      case 'turn.started': {
        const { commandId } = event.payload;
        queue =
          commandId === undefined
            ? queue.slice(1)
            : queue.filter((prompt) => prompt.commandId !== commandId);
        break;
      }
      case 'prompt.cancelled': {
        const { commandId } = event.payload;
        queue = queue.filter((prompt) => prompt.commandId !== commandId);
        break;
      }
      case 'session.recovering':
      case 'session.detached':
      case 'session.stopped':
      case 'session.crashed':
      case 'session.failed':
        queue = [];
        break;
      default:
        break;
    }
  }
  return queue;
}
