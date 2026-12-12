import { SSE_EVENT_NAMES } from '@app/protocol';
import { useQueryClient } from '@tanstack/react-query';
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
 * @param sessionId - Session of the page.
 */
export function useReviewLive(sessionId: string): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    const stopReviews = subscribeSessionFrames(sessionId, SSE_EVENT_NAMES.reviews, (data) => {
      const reviews = parseReviewsFrame(data);
      if (reviews !== null) queryClient.setQueryData(reviewKeys.reviews(sessionId), reviews);
    });
    const stopPullRequest = subscribeSessionFrames(
      sessionId,
      SSE_EVENT_NAMES.pullRequest,
      (data) => {
        const pullRequest = parsePullRequestFrame(data);
        if (pullRequest !== undefined) {
          queryClient.setQueryData(reviewKeys.pullRequest(sessionId), pullRequest);
        }
      },
    );
    return () => {
      stopReviews();
      stopPullRequest();
    };
  }, [queryClient, sessionId]);
}
