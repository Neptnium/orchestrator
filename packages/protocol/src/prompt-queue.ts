import { z } from 'zod';
import { IdSchema } from './common.js';
import type { AttachmentRef } from './attachments.js';
import type { PromptSource } from './automation.js';
import type { SessionEvent } from './events.js';

/** A complete queue order, with each prompt command id appearing once. */
export const PromptQueueOrderSchema = z
  .array(IdSchema)
  .refine((ids) => new Set(ids).size === ids.length, 'Duplicate prompt command id');

/** A prompt accepted by the runner whose turn has not started yet. */
export interface QueuedPromptView {
  /** Command id of the prompt (as in its `user.message`). */
  commandId: string;
  /** Original author, if recorded by the runner. */
  authorId?: string;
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
 * Lists the prompts still waiting in a session's queue, in execution order.
 *
 * @remarks
 * A prompt enters the queue with its `user.message` and leaves it with the
 * `turn.started` naming its `commandId`, or with a `prompt.cancelled`. A
 * `turn.started` without `commandId` (written before the field existed)
 * starts the oldest queued prompt: the runner always ran prompts in order.
 * `session.detached` and the terminal events empty the queue: the runner
 * drops what was still queued. Edits replace the text and files while a
 * reorder changes the order without changing prompt identities.
 *
 * @param events - The session's events, in seq order.
 * @returns The queued prompts, in the order they will run.
 */
export function queuedPrompts(events: readonly SessionEvent[]): QueuedPromptView[] {
  let queue: QueuedPromptView[] = [];
  for (const event of events) {
    switch (event.type) {
      case 'user.message': {
        const { commandId, authorId, text, attachments, source } = event.payload;
        queue.push({
          commandId,
          ...(authorId === undefined ? {} : { authorId }),
          text,
          attachments: attachments ?? [],
          source: source ?? null,
          seq: event.seq,
          ts: event.ts,
        });
        break;
      }
      case 'prompt.edited': {
        const { promptCommandId, text, attachments } = event.payload;
        queue = queue.map((prompt) =>
          prompt.commandId === promptCommandId ? { ...prompt, text, attachments } : prompt,
        );
        break;
      }
      case 'prompts.reordered': {
        const byId = new Map(queue.map((prompt) => [prompt.commandId, prompt]));
        const ordered = event.payload.promptCommandIds.flatMap((id) => byId.get(id) ?? []);
        if (ordered.length === queue.length) queue = ordered;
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
