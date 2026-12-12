import { queryOptions } from '@tanstack/react-query';
import { ApiRequestError } from '../../../../lib/http';
import { fetchPullRequest, fetchSessionReviews } from './api';

/*
 * Queries of the Review panel. The stream's `reviews` and `pull-request`
 * frames keep them current (`use-review-live.ts`), so they are not polled:
 * a fetch happens when the panel (or its switch's badge) first needs one,
 * and after a mutation settles.
 */

/** How long an answer is reused without asking again, in milliseconds (frames update it meanwhile). */
const REVIEWS_STALE_MS = 30_000;

/**
 * Query keys of the Review panel: a session's reviews, and its pull request
 * as the panel reads it (head commit and state).
 */
export const reviewKeys = {
  reviews: (sessionId: string) => ['reviews', sessionId] as const,
  pullRequest: (sessionId: string) => ['review-pull-request', sessionId] as const,
};

/**
 * Retries a read only when trying again can help: the server could not be
 * reached, or failed (5xx). A 4xx answer (route missing, session unknown) is
 * final.
 *
 * @param failureCount - Failures so far.
 * @param error - Last error.
 * @returns True to retry.
 */
export function retryReviewRead(failureCount: number, error: unknown): boolean {
  if (failureCount >= 2) return false;
  return error instanceof ApiRequestError && (error.status === 0 || error.status >= 500);
}

/**
 * Query of a session's reviews.
 *
 * @param sessionId - Worker or reviewer session.
 * @returns Query options for `GET /api/sessions/:id/reviews`.
 */
export function sessionReviewsQuery(sessionId: string) {
  return queryOptions({
    queryKey: reviewKeys.reviews(sessionId),
    queryFn: () => fetchSessionReviews(sessionId),
    staleTime: REVIEWS_STALE_MS,
    refetchOnWindowFocus: false,
    retry: retryReviewRead,
  });
}

/**
 * Query of a session's pull request (null when it has none, or the server
 * does not serve the route).
 *
 * @param sessionId - Worker session.
 * @param enabled - False for a session that cannot have one (a reviewer).
 * @returns Query options for `GET /api/sessions/:id/pull-request`.
 */
export function pullRequestQuery(sessionId: string, enabled = true) {
  return queryOptions({
    queryKey: reviewKeys.pullRequest(sessionId),
    queryFn: () => fetchPullRequest(sessionId),
    enabled,
    staleTime: REVIEWS_STALE_MS,
    refetchOnWindowFocus: false,
    retry: retryReviewRead,
  });
}
