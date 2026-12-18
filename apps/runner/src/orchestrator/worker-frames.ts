import { planEventFrames, type RunnerMessage, type SessionEvent } from '@app/protocol';

/**
 * Preserves event sequence while sending explicit worker updates in their own frames.
 * @param sessionId - Session that owns the events.
 * @param events - Consecutive durable events.
 * @returns Normal replay frames and single worker updates in sequence order.
 */
export function* workerEventFrames(
  sessionId: string,
  events: readonly SessionEvent[],
): Generator<RunnerMessage> {
  let start = 0;
  for (const [index, event] of events.entries()) {
    if (event.type !== 'worker.activity' && event.type !== 'worker.report') continue;
    yield* planEventFrames(sessionId, events.slice(start, index));
    yield { type: 'worker.update', sessionId, event };
    start = index + 1;
  }
  yield* planEventFrames(sessionId, events.slice(start));
}
