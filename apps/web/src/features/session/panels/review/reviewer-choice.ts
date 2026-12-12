import { useCallback, useSyncExternalStore } from 'react';
import { DEFAULT_REVIEWER_KEY } from './review-state';

/*
 * The Reviewer chosen in the panel for a session's next runs (a key of
 * `reviewerChoices`), kept while the panel is closed or switched, in memory
 * only: the request's `agent` applies to one run, and the session's
 * reviewer stays the server's (`SessionReviews.reviewer`).
 */

/** Chosen keys, by session id. */
const choices = new Map<string, string>();

/** Called whenever a choice changes. */
const listeners = new Set<() => void>();

/**
 * Subscribes to choice changes (for `useSyncExternalStore`).
 *
 * @param listener - Called after each change.
 * @returns A function that unsubscribes.
 */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The Reviewer chosen for a session, and a function to change it.
 *
 * @param sessionId - Worker session.
 * @returns The chosen key (`default` until the user picks one) and its setter.
 */
export function useReviewerChoice(sessionId: string): [string, (key: string) => void] {
  const getSnapshot = useCallback(
    () => choices.get(sessionId) ?? DEFAULT_REVIEWER_KEY,
    [sessionId],
  );
  const key = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const choose = useCallback(
    (next: string) => {
      if (next === DEFAULT_REVIEWER_KEY) choices.delete(sessionId);
      else choices.set(sessionId, next);
      for (const listener of [...listeners]) listener();
    },
    [sessionId],
  );
  return [key, choose];
}

/** Forgets every choice (tests start from the default). */
export function resetReviewerChoices(): void {
  choices.clear();
}
