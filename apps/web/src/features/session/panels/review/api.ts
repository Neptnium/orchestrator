import {
  CommandAcceptedSchema,
  PullRequestDetailSchema,
  ReviewApiErrorSchema,
  ReviewRunSchema,
  SessionDetailSchema,
  SessionReviewsSchema,
  type CommandAccepted,
  type PullRequestDetail,
  type RequestReviewRequest,
  type ReviewErrorCode,
  type ReviewRun,
  type SessionDetail,
  type SessionReviews,
} from '@app/protocol';
import { ApiRequestError, apiJson } from '../../../../lib/http';

/*
 * Review routes of the REST API (docs/protocol.md, "Review" and "Planned
 * routes"), the pull request they act on, and the "Auto review" toggle
 * (`PATCH /api/sessions/:id`, "Session automation"). Responses are parsed
 * with the protocol schemas; a refusal is a 409 whose body carries a
 * `ReviewErrorCode` ({@link reviewErrorCode}).
 */

/**
 * Builds the path of a session sub-resource.
 *
 * @param sessionId - Session id.
 * @param suffix - Path after the session id, starting with `/`, or empty.
 * @returns The path.
 */
function sessionPath(sessionId: string, suffix = ''): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}${suffix}`;
}

/**
 * Builds the path of a review run sub-resource.
 *
 * @param reviewId - Review run id.
 * @param suffix - Path after the id, starting with `/`, or empty.
 * @returns The path.
 */
function reviewPath(reviewId: string, suffix = ''): string {
  return `/api/reviews/${encodeURIComponent(reviewId)}${suffix}`;
}

/**
 * `GET /api/sessions/:id/reviews`: the reviewer agent and the runs, newest first.
 *
 * @param sessionId - Worker or reviewer session.
 * @returns The session's reviews.
 * @throws ApiRequestError when the request fails ({@link reviewsUnavailable}
 *   tells a server without the route).
 */
export function fetchSessionReviews(sessionId: string): Promise<SessionReviews> {
  return apiJson('GET', sessionPath(sessionId, '/reviews'), SessionReviewsSchema);
}

/**
 * `GET /api/sessions/:id/pull-request`: the session's pull request, for its
 * state and head commit.
 *
 * @param sessionId - Worker session.
 * @returns The pull request, or null when the session has none or the server
 *   does not serve the route (both answer 404).
 * @throws ApiRequestError for any other failure.
 */
export async function fetchPullRequest(sessionId: string): Promise<PullRequestDetail | null> {
  try {
    return await apiJson('GET', sessionPath(sessionId, '/pull-request'), PullRequestDetailSchema);
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 404) return null;
    throw error;
  }
}

/**
 * `POST /api/sessions/:id/reviews`: starts a review of the head commit
 * ("Trigger review", "Re-run review").
 *
 * @param sessionId - Worker session.
 * @param request - `rerun`, and `agent` for this run (null: the session's reviewer).
 * @returns The new run (201).
 * @throws ApiRequestError, with a {@link reviewErrorCode} when refused (409).
 */
export function requestReview(
  sessionId: string,
  request: RequestReviewRequest,
): Promise<ReviewRun> {
  return apiJson('POST', sessionPath(sessionId, '/reviews'), ReviewRunSchema, request);
}

/**
 * `POST /api/reviews/:id/cancel`: cancels a run that is not final.
 *
 * @param reviewId - Review run id.
 * @returns The run, cancelled.
 * @throws ApiRequestError, with `already_finished` when the run is final.
 */
export function cancelReview(reviewId: string): Promise<ReviewRun> {
  return apiJson('POST', reviewPath(reviewId, '/cancel'), ReviewRunSchema);
}

/**
 * `POST /api/reviews/:id/deliver`: sends the run's comments to the worker now.
 *
 * @param reviewId - Review run id.
 * @returns The id of the prompt carrying them (202).
 * @throws ApiRequestError, with `not_completed`, `already_delivered` or
 *   `session_closed` when refused.
 */
export function deliverReview(reviewId: string): Promise<CommandAccepted> {
  return apiJson('POST', reviewPath(reviewId, '/deliver'), CommandAcceptedSchema);
}

/**
 * `PATCH /api/reviews/:id`: archives a final run ("Archive review") or
 * brings it back.
 *
 * @param reviewId - Review run id.
 * @param archived - True to archive, false to restore.
 * @returns The run.
 * @throws ApiRequestError, with `not_finished` when the run is not final.
 */
export function archiveReview(reviewId: string, archived: boolean): Promise<ReviewRun> {
  return apiJson('PATCH', reviewPath(reviewId), ReviewRunSchema, { archived });
}

/**
 * `PATCH /api/sessions/:id` with `{ automation: { autoReview } }`: the
 * "Auto review" toggle.
 *
 * @param sessionId - Worker session.
 * @param autoReview - New value.
 * @returns The session as the server answers it (a server that does not
 *   store automation yet answers every toggle off).
 * @throws ApiRequestError when the request fails.
 */
export function setAutoReview(sessionId: string, autoReview: boolean): Promise<SessionDetail> {
  return apiJson('PATCH', sessionPath(sessionId), SessionDetailSchema, {
    automation: { autoReview },
  });
}

/**
 * The review error code of a refused request (`ReviewApiError.code`).
 *
 * @param error - Any thrown value.
 * @returns The code, or null when the error is not a review route's refusal.
 */
export function reviewErrorCode(error: unknown): ReviewErrorCode | null {
  if (!(error instanceof ApiRequestError)) return null;
  const parsed = ReviewApiErrorSchema.safeParse(error.body);
  return parsed.success ? parsed.data.code : null;
}

/**
 * Tells whether a failure means the server has no review routes (404 from a
 * server that predates them, 501 when reviews are not configured), as
 * opposed to a failure worth retrying.
 *
 * @param error - Any thrown value.
 * @returns True for a 404 or 501 answer.
 */
export function reviewsUnavailable(error: unknown): boolean {
  return error instanceof ApiRequestError && (error.status === 404 || error.status === 501);
}
