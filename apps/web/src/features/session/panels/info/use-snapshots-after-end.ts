import {
  SSE_EVENT_NAMES,
  SessionDetailSchema,
  type SessionDetail,
  type SessionSummary,
} from '@app/protocol';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { publishSessionFrame } from '../../../../lib/session-frame-signal';
import { sessionStreamPath } from '../../api';
import { sessionKeys } from '../../queries';

/**
 * Decodes the data of an SSE frame.
 *
 * @param message - SSE message.
 * @returns The decoded JSON, or undefined when it is not JSON.
 */
function decode(message: MessageEvent<string>): unknown {
  try {
    return JSON.parse(message.data);
  } catch {
    return undefined;
  }
}

/**
 * Follows the session stream's snapshot frames once the session has ended.
 *
 * @remarks
 * The page closes its stream after the terminal event, but the session and
 * its pull request live on: the pull request is reviewed or merged on the
 * git host, and "Archive on merge" archives the session. While `active`,
 * this opens a stream of its own from the session's last seq, so no event is
 * replayed: only snapshot frames come. `status` frames update the session's
 * cache and its entry in the session list, as the page's stream does;
 * `pull-request` frames go through `session-frame-signal.ts`. The browser
 * reconnects it by itself after a network error; once it gives up (a non-200
 * answer), it is closed and not retried.
 *
 * @param sessionId - Session id.
 * @param lastSeq - The session's last seq, where the stream starts.
 * @param active - True while the session has ended and the tab shows it.
 */
export function useSnapshotsAfterEnd(sessionId: string, lastSeq: number, active: boolean): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!active) return;
    const source = new EventSource(sessionStreamPath(sessionId, lastSeq));
    source.addEventListener(SSE_EVENT_NAMES.status, (message: MessageEvent<string>) => {
      const parsed = SessionDetailSchema.safeParse(decode(message));
      if (!parsed.success) return;
      const detail: SessionDetail = parsed.data;
      queryClient.setQueryData(sessionKeys.session(sessionId), detail);
      const { sandbox: _sandbox, ...summary } = detail;
      queryClient.setQueriesData<SessionSummary[]>({ queryKey: sessionKeys.sessions }, (list) =>
        list?.map((entry) => (entry.id === summary.id ? summary : entry)),
      );
    });
    source.addEventListener(SSE_EVENT_NAMES.pullRequest, (message: MessageEvent<string>) => {
      const data = decode(message);
      if (data !== undefined) publishSessionFrame(sessionId, SSE_EVENT_NAMES.pullRequest, data);
    });
    source.addEventListener('error', () => {
      if (source.readyState === EventSource.CLOSED) source.close();
    });
    return () => {
      source.close();
    };
  }, [queryClient, sessionId, lastSeq, active]);
}
