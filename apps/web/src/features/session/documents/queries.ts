import {
  PullRequestDocumentSchema,
  SessionIssueDocumentSchema,
  type PullRequestDocument,
  type SessionIssueDocument,
} from '@app/protocol';
import { queryOptions } from '@tanstack/react-query';
import { ApiRequestError, apiJson } from '../../../lib/http';
import { retryOnce } from '../panels/info/queries';

/** Query keys of the center pane's documents. */
export const documentKeys = {
  pullRequest: (sessionId: string, number?: number) =>
    number === undefined
      ? (['pull-request-document', sessionId] as const)
      : (['pull-request-document', sessionId, number] as const),
  issue: (sessionId: string, ref?: string) =>
    ref === undefined
      ? (['session-issue', sessionId] as const)
      : (['session-issue', sessionId, ref] as const),
};

/**
 * `GET /api/sessions/:id/pull-request/document`: the description and changed
 * files of the session's pull request, read live from the git host.
 *
 * @param sessionId - Session id.
 * @param number - Another pull request in the session's repository.
 * @returns Query options; the data is the document.
 */
export function pullRequestDocumentQuery(sessionId: string, number?: number) {
  const search = number === undefined ? '' : `?number=${String(number)}`;
  return queryOptions({
    queryKey: documentKeys.pullRequest(sessionId, number),
    queryFn: (): Promise<PullRequestDocument> =>
      apiJson(
        'GET',
        `/api/sessions/${encodeURIComponent(sessionId)}/pull-request/document${search}`,
        PullRequestDocumentSchema,
      ),
    // The server caches the host read for 30 s: reading sooner gains nothing.
    staleTime: 30_000,
    retry: retryOnce,
  });
}

/**
 * `GET /api/sessions/:id/issue`: the issue the session was started from.
 *
 * @param sessionId - Session id.
 * @param enabled - False to skip the read.
 * @param ref - The repository issue number or linked tracker issue key to read.
 * @returns Query options; the data is the issue, or null when the session
 *   has none (404).
 */
export function sessionIssueQuery(sessionId: string, enabled = true, ref?: string) {
  const search = ref === undefined ? '' : `?ref=${encodeURIComponent(ref)}`;
  return queryOptions({
    queryKey: documentKeys.issue(sessionId, ref),
    queryFn: async (): Promise<SessionIssueDocument | null> => {
      try {
        return await apiJson(
          'GET',
          `/api/sessions/${encodeURIComponent(sessionId)}/issue${search}`,
          SessionIssueDocumentSchema,
        );
      } catch (error) {
        if (
          error instanceof ApiRequestError &&
          error.status === 404 &&
          (ref !== undefined || isNoIssue(error))
        ) {
          return null;
        }
        throw error;
      }
    },
    enabled,
    staleTime: ref === undefined ? 60_000 : 30_000,
    retry: retryOnce,
  });
}

/**
 * Tells a session without a linked issue from an issue the tracker lost:
 * both are 404, only the second names the tracker.
 *
 * @param error - A 404.
 * @returns True when the session has no linked issue.
 */
function isNoIssue(error: ApiRequestError): boolean {
  const body = error.body as { message?: unknown } | undefined;
  return typeof body?.message !== 'string' || body.message === 'This session has no linked issue';
}
