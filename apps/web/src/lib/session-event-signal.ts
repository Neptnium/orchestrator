import type { SessionEvent } from '@app/protocol';

/*
 * A signal of the events the open session's stream receives, for views that
 * react to them without owning the stream (the files panel refreshes when a
 * turn completes). In memory only: it carries what just arrived, never state;
 * the stream hook (`use-session-stream.ts`) publishes, views subscribe.
 */

/** Receives a batch of events of one session, in seq order (history replayed first, then live). */
export type SessionEventsListener = (events: readonly SessionEvent[]) => void;

/** Listeners by session id. */
const listeners = new Map<string, Set<SessionEventsListener>>();

/**
 * Listens to the events the stream of a session receives.
 *
 * @param sessionId - Session to follow.
 * @param listener - Called with each batch.
 * @returns A function that stops listening.
 */
export function subscribeSessionEvents(
  sessionId: string,
  listener: SessionEventsListener,
): () => void {
  let set = listeners.get(sessionId);
  if (set === undefined) {
    set = new Set();
    listeners.set(sessionId, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0 && listeners.get(sessionId) === set) listeners.delete(sessionId);
  };
}

/**
 * Hands a batch of received events to the session's listeners.
 *
 * @param sessionId - Session the events belong to.
 * @param events - The batch, in seq order; nothing happens when it is empty.
 */
export function publishSessionEvents(sessionId: string, events: readonly SessionEvent[]): void {
  if (events.length === 0) return;
  for (const listener of [...(listeners.get(sessionId) ?? [])]) listener(events);
}
