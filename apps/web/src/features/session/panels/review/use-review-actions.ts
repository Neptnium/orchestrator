import type {
  CommandAccepted,
  ReviewRun,
  ReviewerAgent,
  SessionDetail,
  SessionReviews,
} from '@app/protocol';
import {
  useMutation,
  useMutationState,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { errorMessage } from '../../../../lib/http';
import { sessionKeys } from '../../queries';
import {
  archiveReview,
  cancelReview,
  deliverReview,
  requestReview,
  reviewErrorCode,
  reviewsUnavailable,
  setAutoReview,
} from './api';
import { reviewKeys } from './queries';
import { patchRun, revertRun, withRun } from './review-cache';
import { REVIEW_ERROR_MESSAGES } from './review-state';

/*
 * The Review panel's actions. Each one changes the cache the way the server
 * will (optimistic), undoes that change for its own run when the server
 * refuses, and asks for the reviews again once it settles; the stream's
 * frames correct whatever differs meanwhile. A component shows its action's
 * error with {@link reviewActionError}.
 */

/** Message when the review routes do not exist on the server yet. */
export const REVIEWS_UNAVAILABLE_MESSAGE = 'Reviews are not available on this server yet.';

/** Message when the server answers the "Auto review" change but does not keep it. */
export const AUTO_REVIEW_NOT_KEPT_MESSAGE = 'This server does not keep Auto review yet.';

/**
 * The message to show for a failed review action.
 *
 * @param error - What the mutation threw.
 * @returns The refusal's short message, or the request's error message.
 */
export function reviewActionError(error: unknown): string {
  const code = reviewErrorCode(error);
  if (code !== null) return REVIEW_ERROR_MESSAGES[code];
  if (reviewsUnavailable(error)) return REVIEWS_UNAVAILABLE_MESSAGE;
  return errorMessage(error);
}

/**
 * Applies an optimistic change to one cached run.
 *
 * @param queryClient - Query client.
 * @param sessionId - Session whose reviews are cached.
 * @param run - The run before the change.
 * @param patch - Fields to change.
 * @returns What undoing needs: the run before and after.
 */
async function changeRun(
  queryClient: QueryClient,
  sessionId: string,
  run: ReviewRun,
  patch: Partial<ReviewRun>,
): Promise<{ previous: ReviewRun; optimistic: ReviewRun | undefined }> {
  const key = reviewKeys.reviews(sessionId);
  await queryClient.cancelQueries({ queryKey: key });
  const next = queryClient.setQueryData<SessionReviews>(key, (reviews) =>
    patchRun(reviews, run.id, patch),
  );
  return { previous: run, optimistic: next?.runs.find((candidate) => candidate.id === run.id) };
}

/**
 * Undoes {@link changeRun} for its run alone.
 *
 * @param queryClient - Query client.
 * @param sessionId - Session whose reviews are cached.
 * @param context - What `changeRun` returned, if it ran.
 */
function undoRun(
  queryClient: QueryClient,
  sessionId: string,
  context: { previous: ReviewRun; optimistic: ReviewRun | undefined } | undefined,
): void {
  const optimistic = context?.optimistic;
  if (context === undefined || optimistic === undefined) return;
  queryClient.setQueryData<SessionReviews>(reviewKeys.reviews(sessionId), (reviews) =>
    revertRun(reviews, optimistic, context.previous),
  );
}

/**
 * Asks for the reviews again (after an action, whatever its outcome).
 *
 * @param queryClient - Query client.
 * @param sessionId - Session whose reviews are cached.
 * @returns Resolves when the refetch is done.
 */
function refreshReviews(queryClient: QueryClient, sessionId: string): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: reviewKeys.reviews(sessionId) });
}

/** What "Trigger review" and "Re-run review" send. */
export interface TriggerReviewInput {
  /** Review a head commit that already has a completed run again. */
  rerun: boolean;
  /** Reviewer for this run; null for the session's reviewer. */
  agent: ReviewerAgent | null;
}

/**
 * "Trigger review" / "Re-run review" (`POST /api/sessions/:id/reviews`). The
 * new run is put in the cache as soon as the server answers (Queued), before
 * the stream's frame; the reviews and the pull request are read again after.
 *
 * @param sessionId - Worker session.
 * @returns The mutation.
 */
export function useTriggerReview(sessionId: string) {
  const queryClient = useQueryClient();
  return useMutation<ReviewRun, Error, TriggerReviewInput>({
    mutationFn: ({ rerun, agent }) => requestReview(sessionId, { rerun, agent }),
    onSuccess: (run) => {
      queryClient.setQueryData<SessionReviews>(reviewKeys.reviews(sessionId), (reviews) =>
        withRun(reviews, run),
      );
    },
    // A refusal can mean the pull request changed (closed, merged, gone): read it too.
    onSettled: () =>
      Promise.all([
        refreshReviews(queryClient, sessionId),
        queryClient.invalidateQueries({ queryKey: reviewKeys.pullRequest(sessionId) }),
      ]),
  });
}

/**
 * "Cancel" (`POST /api/reviews/:id/cancel`): the run shows Cancelled at once.
 *
 * @param sessionId - Session whose reviews show the run.
 * @returns The mutation; its variable is the run.
 */
export function useCancelReview(sessionId: string) {
  const queryClient = useQueryClient();
  return useMutation<
    ReviewRun,
    Error,
    ReviewRun,
    { previous: ReviewRun; optimistic: ReviewRun | undefined }
  >({
    mutationFn: (run) => cancelReview(run.id),
    onMutate: (run) =>
      changeRun(queryClient, sessionId, run, {
        status: 'cancelled',
        endedAt: new Date().toISOString(),
      }),
    onSuccess: (run) => {
      queryClient.setQueryData<SessionReviews>(reviewKeys.reviews(sessionId), (reviews) =>
        withRun(reviews, run),
      );
    },
    onError: (_error, _run, context) => {
      undoRun(queryClient, sessionId, context);
    },
    onSettled: () => refreshReviews(queryClient, sessionId),
  });
}

/**
 * "Send to agent" (`POST /api/reviews/:id/deliver`): the run reads "sent to
 * the agent" at once, with the prompt's id once the server answers.
 *
 * @param sessionId - Worker session.
 * @returns The mutation; its variable is the run.
 */
export function useDeliverReview(sessionId: string) {
  const queryClient = useQueryClient();
  return useMutation<
    CommandAccepted,
    Error,
    ReviewRun,
    { previous: ReviewRun; optimistic: ReviewRun | undefined }
  >({
    mutationFn: (run) => deliverReview(run.id),
    onMutate: (run) =>
      changeRun(queryClient, sessionId, run, {
        delivery: { commandId: PENDING_COMMAND_ID, deliveredAt: new Date().toISOString() },
      }),
    onSuccess: ({ commandId }, run) => {
      queryClient.setQueryData<SessionReviews>(reviewKeys.reviews(sessionId), (reviews) =>
        patchRun(reviews, run.id, {
          delivery: { commandId, deliveredAt: new Date().toISOString() },
        }),
      );
    },
    onError: (_error, _run, context) => {
      undoRun(queryClient, sessionId, context);
    },
    onSettled: () => refreshReviews(queryClient, sessionId),
  });
}

/**
 * Command id of a delivery the server has not answered yet (the run reads
 * "sent" meanwhile); replaced by the real one.
 */
export const PENDING_COMMAND_ID = '00000000-0000-4000-8000-000000000000';

/**
 * Mutation keys of the Review panel: every "Archive review" / "Restore" of
 * a session shares one, so any button can tell a run's request is pending
 * ({@link usePendingArchives}).
 */
export const reviewMutationKeys = {
  archive: (sessionId: string) => ['review-archive', sessionId] as const,
};

/** What "Archive review" and "Restore" send. */
export interface ArchiveReviewInput {
  /** The run. */
  run: ReviewRun;
  /** True to archive, false to bring it back. */
  archived: boolean;
}

/**
 * "Archive review" and "Restore" (`PATCH /api/reviews/:id`): the run moves
 * between the history and the archived list at once.
 *
 * @param sessionId - Session whose reviews show the run.
 * @param onFailure - Called for every failed request, even one whose
 *   mutation state was replaced by a later request (the history keeps its
 *   own message: the row that asked has moved away and back).
 * @returns The mutation.
 */
export function useArchiveReview(
  sessionId: string,
  onFailure?: (error: Error, input: ArchiveReviewInput) => void,
) {
  const queryClient = useQueryClient();
  return useMutation<
    ReviewRun,
    Error,
    ArchiveReviewInput,
    { previous: ReviewRun; optimistic: ReviewRun | undefined }
  >({
    mutationKey: reviewMutationKeys.archive(sessionId),
    mutationFn: ({ run, archived }) => archiveReview(run.id, archived),
    onMutate: ({ run, archived }) =>
      changeRun(queryClient, sessionId, run, {
        archivedAt: archived ? new Date().toISOString() : null,
      }),
    onSuccess: (run) => {
      queryClient.setQueryData<SessionReviews>(reviewKeys.reviews(sessionId), (reviews) =>
        withRun(reviews, run),
      );
    },
    onError: (error, input, context) => {
      undoRun(queryClient, sessionId, context);
      onFailure?.(error, input);
    },
    onSettled: () => refreshReviews(queryClient, sessionId),
  });
}

/**
 * The runs whose "Archive review" or "Restore" is on its way, from any
 * button: the controls archive the latest run and the history restores it,
 * through two mutations. Until the request settles, both refuse a new one
 * for that run (an opposite request could otherwise reach the server first
 * and be undone by the earlier one).
 *
 * @param sessionId - Session whose reviews show the runs.
 * @returns The ids of those runs.
 */
export function usePendingArchives(sessionId: string): ReadonlySet<string> {
  const ids = useMutationState({
    filters: { mutationKey: reviewMutationKeys.archive(sessionId), status: 'pending' },
    select: (mutation) => (mutation.state.variables as ArchiveReviewInput | undefined)?.run.id,
  });
  return new Set(ids.filter((id): id is string => id !== undefined));
}

/**
 * Sets `automation.autoReview` of a session in the cached snapshot.
 *
 * @param detail - Cached session.
 * @param autoReview - Value.
 * @returns The new snapshot.
 */
function withAutoReview(
  detail: SessionDetail | undefined,
  autoReview: boolean,
): SessionDetail | undefined {
  return detail === undefined
    ? undefined
    : { ...detail, automation: { ...detail.automation, autoReview } };
}

/**
 * "Auto review" toggle (`PATCH /api/sessions/:id`): flips at once, takes the
 * server's answer, and fails with {@link AUTO_REVIEW_NOT_KEPT_MESSAGE} when
 * the server answers without keeping it (automation not stored yet).
 *
 * @param sessionId - Worker session.
 * @returns The mutation; its variable is the new value.
 */
export function useAutoReview(sessionId: string) {
  const queryClient = useQueryClient();
  const key = sessionKeys.session(sessionId);
  return useMutation<SessionDetail, Error, boolean, { previous: boolean | undefined }>({
    mutationFn: async (autoReview) => {
      const detail = await setAutoReview(sessionId, autoReview);
      queryClient.setQueryData(key, detail);
      if (detail.automation.autoReview !== autoReview) {
        throw new Error(AUTO_REVIEW_NOT_KEPT_MESSAGE);
      }
      return detail;
    },
    onMutate: async (autoReview) => {
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<SessionDetail>(key)?.automation.autoReview;
      queryClient.setQueryData<SessionDetail>(key, (detail) => withAutoReview(detail, autoReview));
      return { previous };
    },
    onError: (error, autoReview, context) => {
      // The server's answer is already in the cache when it did not keep the value.
      if (error.message === AUTO_REVIEW_NOT_KEPT_MESSAGE || context?.previous === undefined) return;
      const previous = context.previous;
      queryClient.setQueryData<SessionDetail>(key, (detail) =>
        detail?.automation.autoReview === autoReview ? withAutoReview(detail, previous) : detail,
      );
    },
  });
}
