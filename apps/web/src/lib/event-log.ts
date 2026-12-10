import type { SessionEvent } from '@app/protocol';

/**
 * Merges new events into a seq-ordered, duplicate-free event list.
 *
 * @remarks
 * The SSE stream replays history and may resend events after a reconnect, so
 * the same seq can arrive twice and batches can overlap. The first copy of a
 * seq wins (events are immutable). The common case, events strictly after the
 * last known seq and in order, is appended without sorting.
 *
 * @param existing - Current list, sorted by seq without duplicates.
 * @param incoming - New events, in any order, possibly duplicated.
 * @returns A new sorted list, or `existing` itself when nothing was added.
 */
export function mergeEvents(
  existing: readonly SessionEvent[],
  incoming: readonly SessionEvent[],
): readonly SessionEvent[] {
  if (incoming.length === 0) return existing;
  let lastSeq = existing.at(-1)?.seq ?? 0;
  const appended: SessionEvent[] = [];
  let ordered = true;
  for (const event of incoming) {
    if (event.seq <= lastSeq) {
      ordered = false;
      break;
    }
    appended.push(event);
    lastSeq = event.seq;
  }
  if (ordered) return [...existing, ...appended];

  const bySeq = new Map<number, SessionEvent>();
  for (const event of existing) bySeq.set(event.seq, event);
  let added = false;
  for (const event of incoming) {
    if (bySeq.has(event.seq)) continue;
    bySeq.set(event.seq, event);
    added = true;
  }
  if (!added) return existing;
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * Sorts events by seq and drops duplicates (first copy wins).
 *
 * @param events - Events in any order.
 * @returns A sorted list without duplicate seqs.
 */
export function normalizeEvents(events: readonly SessionEvent[]): readonly SessionEvent[] {
  return mergeEvents([], events);
}
