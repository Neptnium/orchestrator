import { SSE_EVENT_NAMES } from '@app/protocol';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useEffect } from 'react';
import { subscribeSessionFrames } from '../../../../lib/session-frame-signal';
import { reviewKeys } from './queries';
import { parsePullRequestFrame, parseReviewsFrame } from './review-cache';

/**
 * Keeps the Review panel's queries current from the session stream: each
 * `reviews` frame replaces the cached `SessionReviews`, each `pull-request`
 * frame the cached pull request, so states change without a reload. Used by
 * the panel and by its switch's badge. Frames are not kept for later
 * subscribers (`lib/session-frame-signal.ts`), so the panel also reads its
 * queries again when it mounts (`ReviewTab`).
 *
 * @remarks
 * A frame is newer than any read still on its way for the same query (the
 * read captured the server's state before the frame was sent), so that read
 * is cancelled before the frame is applied: its late answer cannot bring an
 * older state back. Frames of one kind apply in the order received.
 *
 * @param sessionId - Session of the page.
 */
export function useReviewLive(sessionId: string): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    let active = true;
    // The last frame received per query; an earlier one still waiting is dropped.
    const newest = new Map<string, object>();
    const apply = (queryKey: QueryKey, data: unknown): void => {
      const id = JSON.stringify(queryKey);
      const token = {};
      newest.set(id, token);
      void queryClient.cancelQueries({ queryKey, exact: true }).then(() => {
        if (active && newest.get(id) === token) queryClient.setQueryData(queryKey, data);
      });
    };
    const stopReviews = subscribeSessionFrames(sessionId, SSE_EVENT_NAMES.reviews, (data) => {
      const reviews = parseReviewsFrame(data);
      if (reviews !== null) apply(reviewKeys.reviews(sessionId), reviews);
    });
    const stopPullRequest = subscribeSessionFrames(
      sessionId,
      SSE_EVENT_NAMES.pullRequest,
      (data) => {
        const pullRequest = parsePullRequestFrame(data);
        if (pullRequest !== undefined) apply(reviewKeys.pullRequest(sessionId), pullRequest);
      },
    );
    return () => {
      active = false;
      stopReviews();
      stopPullRequest();
    };
  }, [queryClient, sessionId]);
}
