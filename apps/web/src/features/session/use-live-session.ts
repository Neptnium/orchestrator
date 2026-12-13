import {
  foldSessionActivity,
  type SessionActivity,
  type SessionDetail,
  type SessionEvent,
  type SessionStatus,
  type SessionSummary,
} from '@app/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useSessionStream, type StreamState } from '../../lib/use-session-stream';
import { meQuery } from '../auth/queries';
import { sessionStreamPath } from './api';
import { sessionKeys, sessionQuery } from './queries';
import type { Timeline } from './timeline/items';
import { useTimeline } from './timeline/use-timeline';

/** Value of {@link useLiveSession}. */
export interface LiveSession {
  /** Latest snapshot, undefined while loading. */
  session: SessionDetail | undefined;
  /** Error of the snapshot query, or null. */
  error: unknown;
  /** The events received so far, in seq order. */
  events: readonly SessionEvent[];
  /** Last stored seq in the first stream snapshot, or null until it arrives. */
  replayThrough: number | null;
  /** The folded events. */
  timeline: Timeline;
  /** Status to show: the snapshot's, or the one recomputed from events while loading. */
  status: SessionStatus;
  /** Activity state (icon and sidebar label): the snapshot's, or folded from the events. */
  activity: SessionActivity;
  /** State of the SSE connection. */
  streamState: StreamState;
}

/**
 * Replaces a session's entry in the cached session list with a newer
 * snapshot, so the sidebar agrees with the open page without waiting for its
 * next refresh.
 *
 * @param list - Cached list, if any.
 * @param detail - New snapshot.
 * @returns The updated list.
 */
function patchList(
  list: SessionSummary[] | undefined,
  detail: SessionDetail,
): SessionSummary[] | undefined {
  const { sandbox: _sandbox, ...summary } = detail;
  return list?.map((entry) => (entry.id === summary.id ? summary : entry));
}

/**
 * Follows one session live: its snapshot query and its SSE stream (replay,
 * then live, with resume). `status` frames update the snapshot and the
 * sidebar list; the end of the stream refreshes the snapshot; a stream the
 * browser gave up on re-checks the login with a request of its own.
 *
 * @param sessionId - Session to follow; mount the caller with `key={sessionId}`.
 * @returns Snapshot, events, timeline, status, activity and stream state.
 */
export function useLiveSession(sessionId: string): LiveSession {
  const queryClient = useQueryClient();
  const { data: session, error } = useQuery(sessionQuery(sessionId));
  const [replayThrough, setReplayThrough] = useState<number | null>(null);
  const stream = useSessionStream(sessionId, {
    url: (after) => sessionStreamPath(sessionId, after),
    onStatus: (detail) => {
      // The server sends the initial snapshot before replay, including when
      // history spans several event batches. Later snapshots can race live events.
      setReplayThrough((first) => first ?? detail.lastSeq);
      queryClient.setQueryData(sessionKeys.session(sessionId), detail);
      queryClient.setQueriesData<SessionSummary[]>({ queryKey: sessionKeys.sessions }, (list) =>
        patchList(list, detail),
      );
    },
    onEnded: () => {
      void queryClient.invalidateQueries({ queryKey: sessionKeys.session(sessionId) });
      void queryClient.invalidateQueries({ queryKey: sessionKeys.sessions });
    },
    onClosed: () => {
      // Often an expired login. Fetch it even when nothing observes the query
      // (the account footer is in a sidebar that may be hidden, and invalidating
      // only refetches observed queries): a 401 then reaches the query cache's
      // error handler, which opens the login page.
      void queryClient.query({ ...meQuery(), staleTime: 0 }).catch(() => undefined);
    },
  });
  const timeline = useTimeline(stream.events);
  const folded = useMemo(() => foldSessionActivity(stream.events).activity, [stream.events]);
  return {
    session,
    error,
    events: stream.events,
    replayThrough,
    timeline,
    status: session?.status ?? timeline.status,
    activity: session?.activity ?? folded,
    streamState: stream.state,
  };
}
