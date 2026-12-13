import { isTerminalSessionStatus, type SessionDetail, type SessionEvent } from '@app/protocol';
import { useQuery, useQueryClient, type Query, type QueryClient } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useState } from 'react';
import { subscribeSessionEvents } from '../../../../lib/session-event-signal';
import { sessionQuery } from '../../queries';
import { workspaceKeys } from './queries';

/** Events after which the workspace may have changed or become readable. */
const REFRESH_EVENTS: ReadonlySet<SessionEvent['type']> = new Set([
  'files.changed',
  'turn.completed',
  'workspace.ready',
  'session.ready',
]);

/** Refresh bookkeeping of one session's workspace queries. */
interface RefreshState {
  /** A refresh is scheduled for the end of the current task: later calls join it. */
  scheduled: boolean;
  /** Queries that were being read when a refresh came: read once more when they settle. */
  readAgain: Set<Query>;
  /** Stops watching the query cache for them, or null when not watching. */
  stopWatching: (() => void) | null;
}

/** Refresh states by query client, then by session id. */
const refreshStates = new WeakMap<QueryClient, Map<string, RefreshState>>();

/**
 * The refresh state of a session, created on first use.
 *
 * @param queryClient - The app's query client.
 * @param sessionId - Session id.
 * @returns The state.
 */
function refreshStateOf(queryClient: QueryClient, sessionId: string): RefreshState {
  let bySession = refreshStates.get(queryClient);
  if (bySession === undefined) {
    bySession = new Map();
    refreshStates.set(queryClient, bySession);
  }
  let state = bySession.get(sessionId);
  if (state === undefined) {
    state = { scheduled: false, readAgain: new Set(), stopWatching: null };
    bySession.set(sessionId, state);
  }
  return state;
}

/**
 * Reads a session's workspace again: its shown listings, preview and git
 * summary are refetched, the others marked stale.
 *
 * @remarks
 * Calls in the same task are one refresh (an event and the Refresh button,
 * say). A read already on its way when the refresh
 * comes may have looked at the workspace before the change, so it is not
 * trusted: the request is reused, then the query is read once more when it
 * settles.
 *
 * @param queryClient - The app's query client.
 * @param sessionId - Session id.
 */
export function refreshWorkspace(queryClient: QueryClient, sessionId: string): void {
  const state = refreshStateOf(queryClient, sessionId);
  if (state.scheduled) return;
  state.scheduled = true;
  queueMicrotask(() => {
    state.scheduled = false;
    const queryKey = workspaceKeys.all(sessionId);
    const cache = queryClient.getQueryCache();
    for (const query of cache.findAll({ queryKey, fetchStatus: 'fetching' })) {
      state.readAgain.add(query);
    }
    void queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
    if (state.readAgain.size === 0 || state.stopWatching !== null) return;
    const stopWhenDone = (): void => {
      if (state.readAgain.size > 0) return;
      state.stopWatching?.();
      state.stopWatching = null;
    };
    state.stopWatching = cache.subscribe((event) => {
      // A removed query (the cache cleared at logout) is cancelled without
      // settling: let it go rather than keep it, and its data, alive.
      if (event.type === 'removed') {
        // The event types its query with `any` parameters.
        state.readAgain.delete(event.query as Query);
        stopWhenDone();
        return;
      }
      const settled = [...state.readAgain].filter((q) => q.state.fetchStatus !== 'fetching');
      if (settled.length === 0) return;
      for (const query of settled) state.readAgain.delete(query);
      stopWhenDone();
      // Outside the cache's notification.
      queueMicrotask(() => {
        void queryClient.invalidateQueries(
          { predicate: (query) => settled.includes(query) },
          { cancelRefetch: false },
        );
      });
    });
  });
}

/** What the files panel and its badge know about the session. */
export interface WorkspaceSession {
  /** The session snapshot, undefined while loading. */
  session: SessionDetail | undefined;
  /** Whether the workspace can be asked for: the session is loaded and has not ended. */
  readable: boolean;
  /** Whether the session has ended (its runner is gone with it). */
  ended: boolean;
}

/**
 * Whether a session's workspace can be read, for the panel and its badge.
 *
 * @param sessionId - Session id.
 * @returns The snapshot and whether the workspace can be read.
 */
export function useWorkspaceSession(sessionId: string): WorkspaceSession {
  const { data: session } = useQuery(sessionQuery(sessionId));
  const ended = session !== undefined && isTerminalSessionStatus(session.status);
  return { session, readable: session !== undefined && !ended, ended };
}

/**
 * Keeps a session's workspace queries current: refreshes them when the
 * workspace may have changed (a turn completed or listed changed files, the
 * workspace became ready) or the runner connected again.
 *
 * @remarks
 * Mounted once by the session page, so changes are seen while no files view
 * is shown (the phone sheet closed): queries nobody shows are marked stale
 * and read again when they are shown. The stream replays the whole history
 * before the live events, so only events after the snapshot's `lastSeq` when
 * the hook first saw it count; the first snapshot is no reconnection.
 *
 * @param sessionId - Session of the page.
 */
export function useWorkspaceAutoRefresh(sessionId: string): void {
  const queryClient = useQueryClient();
  const { data: session } = useQuery(sessionQuery(sessionId));
  // Null until the snapshot is known: its first value is no reconnection.
  const connected =
    session === undefined
      ? null
      : session.sandbox?.runnerConnected === true && session.sandbox.status !== 'starting';

  // Seq up to which events are history, set once the snapshot is known.
  const [historyEnd, setHistoryEnd] = useState<number | null>(session?.lastSeq ?? null);
  if (historyEnd === null && session !== undefined) setHistoryEnd(session.lastSeq);
  const [wasConnected, setWasConnected] = useState<boolean | null>(connected);
  const [reconnects, setReconnects] = useState(0);
  if (connected !== null && wasConnected !== connected) {
    setWasConnected(connected);
    if (connected && wasConnected === false) setReconnects(reconnects + 1);
  }

  const refresh = useEffectEvent(() => {
    refreshWorkspace(queryClient, sessionId);
  });
  const onEvents = useEffectEvent((events: readonly SessionEvent[]) => {
    if (historyEnd === null) return;
    if (events.some((event) => event.seq > historyEnd && REFRESH_EVENTS.has(event.type))) refresh();
  });
  useEffect(() => subscribeSessionEvents(sessionId, onEvents), [sessionId]);
  useEffect(() => {
    if (reconnects > 0) refresh();
  }, [reconnects]);
}
