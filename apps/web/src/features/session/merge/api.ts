import {
  type CreateMergeRequest,
  MergeOptionsSchema,
  type MergePullRequestRequest,
  type MergeRequest,
  type MergeRequestDecision,
  MergeRequestSchema,
  type MergeResult,
  MergeResultSchema,
} from '@app/protocol';
import { queryOptions } from '@tanstack/react-query';
import { apiJson } from '../../../lib/http';

/*
 * REST calls of the merge control and the merge request card
 * (docs/protocol.md, "Merging a pull request").
 */

function sessionPath(sessionId: string, suffix: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}${suffix}`;
}

/** Query keys of this folder. */
export const mergeKeys = {
  options: (sessionId: string, state?: { headSha: string; reviews: string }) =>
    state === undefined
      ? (['merge-options', sessionId] as const)
      : (['merge-options', sessionId, state.headSha, state.reviews] as const),
};

/**
 * What the merge control offers the viewer: write access, allowed methods,
 * default, and the approvals the head has.
 * @param sessionId - Session.
 * @param state - The head and a fingerprint of the reviews shown: a new
 *   commit or review asks again, so the count follows the pull request.
 * @returns The query options.
 */
export function mergeOptionsQuery(sessionId: string, state?: { headSha: string; reviews: string }) {
  return queryOptions({
    queryKey: mergeKeys.options(sessionId, state),
    queryFn: () =>
      apiJson('GET', sessionPath(sessionId, '/pull-request/merge'), MergeOptionsSchema),
    staleTime: 60_000,
    retry: false,
  });
}

/**
 * Merges the session's pull request at the head the viewer saw.
 * @param sessionId - Session.
 * @param input - Method and expected head.
 * @returns The merge.
 * @throws ApiRequestError with the server's refusal.
 */
export function mergePullRequest(
  sessionId: string,
  input: MergePullRequestRequest,
): Promise<MergeResult> {
  return apiJson('POST', sessionPath(sessionId, '/pull-request/merge'), MergeResultSchema, input);
}

/**
 * Asks the people who can merge to merge the session's pull request.
 * @param sessionId - Session.
 * @param input - Method, expected head, optional note.
 * @returns The request card.
 * @throws ApiRequestError with the server's refusal.
 */
export function requestMerge(sessionId: string, input: CreateMergeRequest): Promise<MergeRequest> {
  return apiJson('POST', sessionPath(sessionId, '/merge-requests'), MergeRequestSchema, input);
}

/**
 * Approves (merges) or declines a pending merge request.
 * @param sessionId - Session.
 * @param requestId - Request.
 * @param decision - The decision.
 * @returns The request after it.
 * @throws ApiRequestError with the server's refusal.
 */
export function decideMergeRequest(
  sessionId: string,
  requestId: string,
  decision: MergeRequestDecision,
): Promise<MergeRequest> {
  return apiJson(
    'POST',
    sessionPath(sessionId, `/merge-requests/${encodeURIComponent(requestId)}`),
    MergeRequestSchema,
    decision,
  );
}
