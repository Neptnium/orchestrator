import {
  MAX_SESSION_REVIEW_RUNS,
  PullRequestDetailSchema,
  SessionReviewsSchema,
  type PullRequestDetail,
  type ReviewRun,
  type SessionReviews,
} from '@app/protocol';
import { newestFirst } from './review-state';

/*
 * How the cached `SessionReviews` changes: a `reviews` frame replaces it, a
 * mutation's answer puts one run in place, an optimistic change patches one
 * run and is undone for that run alone (a frame may have replaced the rest
 * meanwhile). Pure functions on the cached value.
 */

/**
 * Parses the data of a `reviews` frame.
 *
 * @param data - Decoded JSON of the frame.
 * @returns The reviews, or null when the frame does not match the protocol.
 */
export function parseReviewsFrame(data: unknown): SessionReviews | null {
  const parsed = SessionReviewsSchema.safeParse(data);
  if (parsed.success) return parsed.data;
  console.warn('Ignoring an invalid reviews frame', parsed.error);
  return null;
}

/**
 * Parses the data of a `pull-request` frame.
 *
 * @param data - Decoded JSON of the frame.
 * @returns The pull request, null when the session has none, or undefined
 *   when the frame does not match the protocol.
 */
export function parsePullRequestFrame(data: unknown): PullRequestDetail | null | undefined {
  const parsed = PullRequestDetailSchema.nullable().safeParse(data);
  if (parsed.success) return parsed.data;
  console.warn('Ignoring an invalid pull-request frame', parsed.error);
  return undefined;
}

/**
 * Puts a run the server returned in place: replaces the run with its id, or
 * adds it (a new run), keeping the list newest first and within the API's
 * limit.
 *
 * @param reviews - Cached reviews, undefined when nothing is cached.
 * @param run - The run.
 * @returns The new value, or undefined when nothing was cached.
 */
export function withRun(
  reviews: SessionReviews | undefined,
  run: ReviewRun,
): SessionReviews | undefined {
  if (reviews === undefined) return undefined;
  const others = reviews.runs.filter((candidate) => candidate.id !== run.id);
  return { ...reviews, runs: newestFirst([run, ...others]).slice(0, MAX_SESSION_REVIEW_RUNS) };
}

/**
 * Changes some fields of one run.
 *
 * @param reviews - Cached reviews, undefined when nothing is cached.
 * @param reviewId - The run.
 * @param patch - Fields to change.
 * @returns The new value; the same object when the run is not cached.
 */
export function patchRun(
  reviews: SessionReviews | undefined,
  reviewId: string,
  patch: Partial<ReviewRun>,
): SessionReviews | undefined {
  if (reviews?.runs.some((run) => run.id === reviewId) !== true) return reviews;
  return {
    ...reviews,
    runs: reviews.runs.map((run) => (run.id === reviewId ? { ...run, ...patch } : run)),
  };
}

/**
 * Undoes an optimistic change of one run, unless something newer (a frame,
 * another answer) replaced that run since.
 *
 * @param reviews - Cached reviews.
 * @param optimistic - The run as the optimistic change left it.
 * @param previous - The run before the change.
 * @returns The new value.
 */
export function revertRun(
  reviews: SessionReviews | undefined,
  optimistic: ReviewRun,
  previous: ReviewRun,
): SessionReviews | undefined {
  if (reviews?.runs.some((run) => run === optimistic) !== true) return reviews;
  return { ...reviews, runs: reviews.runs.map((run) => (run === optimistic ? previous : run)) };
}

/**
 * Finds a cached run.
 *
 * @param reviews - Cached reviews.
 * @param reviewId - The run.
 * @returns The run, or undefined.
 */
export function cachedRun(
  reviews: SessionReviews | undefined,
  reviewId: string,
): ReviewRun | undefined {
  return reviews?.runs.find((run) => run.id === reviewId);
}
