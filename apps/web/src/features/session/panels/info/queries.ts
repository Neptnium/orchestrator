import { queryOptions } from '@tanstack/react-query';
import { ApiRequestError } from '../../../../lib/http';
import { fetchPullRequest, fetchUsage } from './api';

/*
 * Queries of the Info panel. The pull request follows the session stream's
 * `pull-request` frames (use-pull-request.ts) and the usage the stream's
 * `usage.updated` events, so neither polls: they are read when the panel
 * opens, on window focus once stale, and after an error by the retry button.
 * The pull request is read again each time the tab opens: frames are not
 * replayed, so one sent while the panel was closed (the phone sheet, another
 * tab) is otherwise lost. The toggles and the activity need nothing of the
 * kind: the session page, always mounted, keeps the session and its events.
 */

/** Query keys of the Info panel. */
export const infoKeys = {
  pullRequest: (sessionId: string) => ['pull-request', sessionId] as const,
  usage: ['usage'] as const,
};

/**
 * Retries a request once, unless the server refused it (4xx): the git host
 * or the network may have hiccuped, a refusal will not change.
 *
 * @param failureCount - Failures so far.
 * @param error - Last error.
 * @returns True to retry.
 */
export function retryOnce(failureCount: number, error: unknown): boolean {
  if (failureCount >= 1) return false;
  return !(error instanceof ApiRequestError && error.status >= 400 && error.status < 500);
}

/**
 * Query of the session's pull request.
 *
 * @param sessionId - Session id.
 * @returns Query options for `GET /api/sessions/:id/pull-request`.
 */
export function pullRequestQuery(sessionId: string) {
  return queryOptions({
    queryKey: infoKeys.pullRequest(sessionId),
    queryFn: () => fetchPullRequest(sessionId),
    staleTime: 30_000,
    refetchOnMount: 'always',
    retry: retryOnce,
  });
}

/**
 * Query of the agent accounts' usage.
 *
 * @returns Query options for `GET /api/usage`.
 */
export function usageQuery() {
  return queryOptions({
    queryKey: infoKeys.usage,
    queryFn: fetchUsage,
    staleTime: 60_000,
    retry: retryOnce,
  });
}
