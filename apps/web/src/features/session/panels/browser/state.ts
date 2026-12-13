import {
  browserState,
  isTerminalEventType,
  isTerminalSessionStatus,
  type SessionEvent,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useSyncExternalStore } from 'react';
import { useSessionEvents } from '../../../../lib/session-events-context';
import { sessionQuery } from '../../queries';

const NO_EVENTS: readonly SessionEvent[] = [];

/**
 * Reads Browser state from the session's replay, keeping the previous address
 * available as context after the browser closes.
 *
 * @param events - The existing session event log in sequence order.
 * @returns The protocol's browser state and the last known address.
 */
export function browserPanelState(events: readonly SessionEvent[]) {
  const browser = browserState(events);
  if (browser.url !== null) return { browser, lastUrl: browser.url };

  // A close clears the protocol's current page. Project the latest earlier
  // navigation as well to ignore any navigated events received while closed.
  const cutoff = browser.open
    ? events.length
    : events.findLastIndex((event) => event.seq === browser.seq);
  const navigation = events.findLastIndex(
    (event, index) => index < cutoff && event.type === 'browser.navigated',
  );
  const lastUrl = navigation === -1 ? null : browserState(events.slice(0, navigation + 1)).url;
  return { browser, lastUrl };
}

/**
 * Reads the current session's Browser state without creating a second SSE connection.
 *
 * @param sessionId - Session whose page provides the replay and snapshot.
 * @returns The browser projection, session lifetime and runner connection hint.
 */
export function useBrowserPanelState(sessionId: string) {
  const events = useSessionEvents(sessionId) ?? NO_EVENTS;
  const { data: session } = useQuery({ ...sessionQuery(sessionId), enabled: false });
  const state = useMemo(() => {
    const boundary = events.findLast(
      (event) => event.type === 'session.restarted' || isTerminalEventType(event.type),
    );
    return {
      ...browserPanelState(events),
      ended: boundary !== undefined && isTerminalEventType(boundary.type),
    };
  }, [events]);
  return {
    ...state,
    ended: state.ended || (session !== undefined && isTerminalSessionStatus(session.status)),
    runnerDisconnected: session?.sandbox?.runnerConnected === false,
  };
}

function subscribeVisibility(notify: () => void): () => void {
  document.addEventListener('visibilitychange', notify);
  return () => {
    document.removeEventListener('visibilitychange', notify);
  };
}

function pageVisible(): boolean {
  return !document.hidden;
}

/**
 * Observes document visibility so a background tab never holds a viewer slot.
 *
 * @returns Whether this is a visible browser document.
 */
export function useBrowserPageVisible(): boolean {
  return useSyncExternalStore(subscribeVisibility, pageVisible, () => false);
}
