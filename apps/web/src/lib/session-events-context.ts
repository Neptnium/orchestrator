import type { SessionEvent } from '@app/protocol';
import { createContext, useContext } from 'react';

/*
 * The events of the session a page follows, for the views drawn inside that
 * page without owning its stream (the side panel's Activity section). The
 * page already holds them for the chat (`useSessionStream`), so a view reads
 * them here instead of downloading the log a second time.
 */

/** What the session page provides: whose events, and the events. */
export interface SessionEventsValue {
  /** Session the events belong to. */
  sessionId: string;
  /** Every event received so far, in seq order, without duplicates. */
  events: readonly SessionEvent[];
}

/** Provided by the session page around its content, side panel and sheet. */
export const SessionEventsContext = createContext<SessionEventsValue | null>(null);

/**
 * The events the page's stream received for a session.
 *
 * @param sessionId - Session the caller shows.
 * @returns The events in seq order, or null when no page follows that
 *   session (the caller then shows what it can without them).
 */
export function useSessionEvents(sessionId: string): readonly SessionEvent[] | null {
  const value = useContext(SessionEventsContext);
  return value !== null && value.sessionId === sessionId ? value.events : null;
}
