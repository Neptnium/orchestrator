import {
  foldSessionActivity,
  type SessionActivity,
  type SessionDetail,
  type SessionStatus,
  type SessionSummary,
} from '@app/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { buildTimeline, type Timeline } from '../../lib/timeline';
import { useSessionStream, type StreamState } from '../../lib/use-session-stream';
import { authKeys } from '../auth/queries';
import { sessionStreamPath } from './api';
import { sessionKeys, sessionQuery } from './queries';

/** Value of {@link useLiveSession}. */
export interface LiveSession {
  /** Latest snapshot, undefined while loading. */
  session: SessionDetail | undefined;
  /** Error of the snapshot query, or null. */
  error: unknown;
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
 * browser gave up on re-checks the login.
 *
 * @param sessionId - Session to follow; mount the caller with `key={sessionId}`.
 * @returns Snapshot, timeline, status, activity and stream state.
 */
export function useLiveSession(sessionId: string): LiveSession {
  const queryClient = useQueryClient();
  const { data: session, error } = useQuery(sessionQuery(sessionId));
  const stream = useSessionStream(sessionId, {
    url: (after) => sessionStreamPath(sessionId, after),
    onStatus: (detail) => {
      queryClient.setQueryData(sessionKeys.session(sessionId), detail);
      queryClient.setQueryData<SessionSummary[]>(sessionKeys.sessions, (list) =>
        patchList(list, detail),
      );
    },
    onEnded: () => {
      void queryClient.invalidateQueries({ queryKey: sessionKeys.session(sessionId) });
      void queryClient.invalidateQueries({ queryKey: sessionKeys.sessions });
    },
    onClosed: () => {
      void queryClient.invalidateQueries({ queryKey: authKeys.me });
    },
  });
  const timeline = useMemo(() => buildTimeline(stream.events), [stream.events]);
  const folded = useMemo(() => foldSessionActivity(stream.events).activity, [stream.events]);
  return {
    session,
    error,
    timeline,
    status: session?.status ?? timeline.status,
    activity: session?.activity ?? folded,
    streamState: stream.state,
  };
}
