import { queryOptions } from '@tanstack/react-query';
import { ApiRequestError } from '../../../../lib/http';
import { fetchPullRequest, fetchSessionReviews } from './api';

/*
 * Queries of the Review panel. The stream's `reviews` and `pull-request`
 * frames keep them current (`use-review-live.ts`), so they are not polled
 * while the session runs: a fetch happens when the panel opens, when the
 * switch's badge first needs one, and after a mutation settles. Once the
 * session has ended its stream is closed, and the open panel polls
 * ({@link endedSessionRefresh}).
 */

/** How long an answer is reused without asking again, in milliseconds (frames update it meanwhile). */
const REVIEWS_STALE_MS = 30_000;

/**
 * How often the open panel reads its queries again once the session has
 * ended, in milliseconds: its stream is closed, so no frame comes, while the
 * pull request can still be merged or reviewed on the git host.
 */
export const ENDED_REFRESH_MS = 30_000;

/**
 * Extra query options of the open panel for a session that has ended: read
 * every {@link ENDED_REFRESH_MS} and whenever the window gets focus. While
 * the session runs, its stream's frames keep the queries current instead.
 *
 * @param ended - Whether the session has ended (`isTerminalSessionStatus`).
 * @returns The options to spread into `useQuery`.
 */
export function endedSessionRefresh(ended: boolean): {
  refetchInterval?: number;
  refetchOnWindowFocus?: 'always';
} {
  return ended ? { refetchInterval: ENDED_REFRESH_MS, refetchOnWindowFocus: 'always' } : {};
}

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
