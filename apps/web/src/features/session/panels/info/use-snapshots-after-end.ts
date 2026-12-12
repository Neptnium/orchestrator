import { SSE_EVENT_NAMES } from '@app/protocol';
import { useEffect } from 'react';
import { publishSessionFrame } from '../../../../lib/session-frame-signal';
import { sessionStreamPath } from '../../api';

/**
 * Follows the session stream's `pull-request` frames once the session has
 * ended.
 *
 * @remarks
 * The page closes its stream after the terminal event, but the pull request
 * lives on (reviewed, merged on the git host). While `active`, this opens a
 * stream of its own from the session's last seq, so no event is replayed:
 * only snapshot frames come, and they go through `session-frame-signal.ts`
 * like the page stream's. The browser reconnects it by itself after a network
 * error; once it gives up (a non-200 answer), it is closed and not retried.
 *
 * @param sessionId - Session id.
 * @param lastSeq - The session's last seq, where the stream starts.
 * @param active - True while the session has ended and its pull request can still change.
 */
export function useSnapshotsAfterEnd(sessionId: string, lastSeq: number, active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const source = new EventSource(sessionStreamPath(sessionId, lastSeq));
    source.addEventListener(SSE_EVENT_NAMES.pullRequest, (message: MessageEvent<string>) => {
      let data: unknown;
      try {
        data = JSON.parse(message.data);
      } catch {
        return;
      }
      publishSessionFrame(sessionId, SSE_EVENT_NAMES.pullRequest, data);
    });
    source.addEventListener('error', () => {
      if (source.readyState === EventSource.CLOSED) source.close();
    });
    return () => {
      source.close();
    };
  }, [sessionId, lastSeq, active]);
}
