import { isTerminalSessionStatus, type SessionDetail, type SessionEvent } from '@app/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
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
 * Follows the session and refreshes its workspace queries when it may have
 * changed: a turn completed or listed changed files, the workspace became
 * ready, or the runner connected again.
 *
 * @remarks
 * The stream replays the whole history before the live events, so only
 * events after the snapshot's `lastSeq` when the hook first saw it count.
 * The panel and the top-bar badge both call it: their refreshes of one batch
 * share the same requests (`cancelRefetch: false`). Queries nobody shows are
 * only marked stale.
 *
 * @param sessionId - Session id.
 * @returns The snapshot and whether the workspace can be read.
 */
export function useWorkspaceSession(sessionId: string): WorkspaceSession {
  const queryClient = useQueryClient();
  const { data: session } = useQuery(sessionQuery(sessionId));
  const ended = session !== undefined && isTerminalSessionStatus(session.status);
  const connected = session?.sandbox?.runnerConnected ?? false;

  // Seq up to which events are history, set once the snapshot is known.
  const [historyEnd, setHistoryEnd] = useState<number | null>(session?.lastSeq ?? null);
  if (historyEnd === null && session !== undefined) setHistoryEnd(session.lastSeq);
  const [wasConnected, setWasConnected] = useState(connected);
  const [reconnects, setReconnects] = useState(0);
  if (wasConnected !== connected) {
    setWasConnected(connected);
    if (connected) setReconnects(reconnects + 1);
  }

  const refresh = useEffectEvent(() => {
    void queryClient.invalidateQueries(
      { queryKey: workspaceKeys.all(sessionId) },
      { cancelRefetch: false },
    );
  });
  const onEvents = useEffectEvent((events: readonly SessionEvent[]) => {
    if (historyEnd === null) return;
    if (events.some((event) => event.seq > historyEnd && REFRESH_EVENTS.has(event.type))) refresh();
  });
  useEffect(() => subscribeSessionEvents(sessionId, onEvents), [sessionId]);
  useEffect(() => {
    if (reconnects > 0) refresh();
  }, [reconnects]);

  return { session, readable: session !== undefined && !ended, ended };
}
