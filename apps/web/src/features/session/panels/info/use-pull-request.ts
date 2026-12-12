import { PullRequestDetailSchema, SSE_EVENT_NAMES } from '@app/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { subscribeSessionFrames } from '../../../../lib/session-frame-signal';
import type { PullRequestLookup } from './api';
import { infoKeys, pullRequestQuery } from './queries';

/** Accepts the data of a `pull-request` frame: the DTO, or null when the session has none. */
const PullRequestFrameSchema = PullRequestDetailSchema.nullable();

/**
 * The session's pull request: read once with `GET .../pull-request`, then
 * kept current by the session stream's `pull-request` frames (a snapshot on
 * connect and after each change), so the panel never polls.
 *
 * @param sessionId - Session id.
 * @returns The query of the lookup (found, none, not configured).
 */
export function usePullRequest(sessionId: string) {
  const queryClient = useQueryClient();
  const query = useQuery(pullRequestQuery(sessionId));
  useEffect(
    () =>
      subscribeSessionFrames(sessionId, SSE_EVENT_NAMES.pullRequest, (data) => {
        const parsed = PullRequestFrameSchema.safeParse(data);
        if (!parsed.success) {
          console.warn('Ignoring an invalid pull-request frame', data, parsed.error);
          return;
        }
        const key = infoKeys.pullRequest(sessionId);
        // A request still running would answer with an older reading.
        void queryClient.cancelQueries({ queryKey: key });
        queryClient.setQueryData<PullRequestLookup>(key, (current) =>
          parsed.data !== null
            ? { kind: 'found', pullRequest: parsed.data }
            : current?.kind === 'not_configured'
              ? current
              : { kind: 'none' },
        );
      }),
    [sessionId, queryClient],
  );
  return query;
}
