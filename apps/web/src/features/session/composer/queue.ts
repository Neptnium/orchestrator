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
  /** Last visible sequence when this prompt was submitted. */
  afterSeq?: number;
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
  /** Original author, if recorded. */
  authorId?: string;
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
  let recoveredAt = 0;
  for (const event of events) {
    if (event.type === 'session.recovering') recoveredAt = event.seq;
    if (event.type === 'user.message' || event.type === 'prompt.cancelled') {
      echoed.add(event.payload.commandId);
    }
  }
  return [
    ...queuedPrompts(events).map(({ commandId, text, attachments, authorId }): QueueEntry => ({
      commandId,
      ...(authorId === undefined ? {} : { authorId }),
      text,
      attachments,
      state: 'queued',
    })),
    ...sent
      .filter((prompt) => !echoed.has(prompt.commandId) && (prompt.afterSeq ?? 0) >= recoveredAt)
      .map(({ commandId, text, attachments }): QueueEntry => ({
        commandId,
        text,
        attachments,
        state: 'sent',
      })),
  ];
}

/** A change made locally while waiting for the runner's event. */
export type QueueChange =
  | { kind: 'edit'; commandId: string; text: string }
  | { kind: 'reorder'; promptCommandIds: readonly string[] };

/**
 * Applies an optimistic change to the acknowledged rows only.
 * @param entries - The live fold, including any unacknowledged sends.
 * @param change - The edit or complete reorder to preview.
 * @returns The displayed queue.
 */
export function previewQueueChange(entries: QueueEntry[], change: QueueChange): QueueEntry[] {
  if (change.kind === 'edit')
    return entries.map((entry) =>
      entry.commandId === change.commandId && entry.state === 'queued'
        ? { ...entry, text: change.text }
        : entry,
    );
  const waiting = new Map(
    entries.filter((entry) => entry.state === 'queued').map((entry) => [entry.commandId, entry]),
  );
  const reordered = change.promptCommandIds.flatMap((id) => waiting.get(id) ?? []);
  return reordered.length === waiting.size && reordered.length === change.promptCommandIds.length
    ? [...reordered, ...entries.filter((entry) => entry.state === 'sent')]
    : entries;
}

/**
 * Command ids of the prompts whose turn has not started and those that never
 * will: still queued, cancelled (`prompt.cancelled`), or dropped when the
 * session was detached or ended with them still queued (a crash writes no
 * `prompt.cancelled`). Their `user.message` stays out of the conversation.
 *
 * @remarks
 * Follows the queue rules of `queuedPrompts`: a `turn.started` names its
 * prompt by `commandId`, or (older logs) starts the oldest queued one.
 *
 * @param events - The session's events, in seq order.
 * @returns The ids.
 */
export function unstartedPrompts(events: readonly SessionEvent[]): Set<string> {
  const never = new Set<string>();
  let queue: string[] = [];
  for (const event of events) {
    switch (event.type) {
      case 'user.message':
        queue.push(event.payload.commandId);
        break;
      case 'turn.started': {
        const { commandId } = event.payload;
        queue = commandId === undefined ? queue.slice(1) : queue.filter((id) => id !== commandId);
        break;
      }
      case 'prompts.reordered': {
        const ids = new Set(queue);
        const ordered = event.payload.promptCommandIds.filter((id) => ids.has(id));
        if (ordered.length === queue.length) queue = ordered;
        break;
      }
      case 'prompt.cancelled':
        never.add(event.payload.commandId);
        queue = queue.filter((id) => id !== event.payload.commandId);
        break;
      case 'session.recovering':
      case 'session.detached':
      case 'session.stopped':
      case 'session.crashed':
      case 'session.failed':
        for (const id of queue) never.add(id);
        queue = [];
        break;
      default:
        break;
    }
  }
  for (const id of queue) never.add(id);
  return never;
}

/**
 * Whether a prompt's turn has started, according to the events.
 *
 * @param events - The session's events, in seq order.
 * @param commandId - Command id of the prompt.
 * @returns True once the runner echoed it and started its turn (not when it
 *   is still queued, was cancelled or was dropped).
 */
export function promptStarted(events: readonly SessionEvent[], commandId: string): boolean {
  const echoed = events.some(
    (event) => event.type === 'user.message' && event.payload.commandId === commandId,
  );
  return echoed && !unstartedPrompts(events).has(commandId);
}
