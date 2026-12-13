import {
  IssueSearchResultSchema,
  IssueTrackerSettingsSchema,
  type PutIssueTrackerRequest,
} from '@app/protocol';
import { queryOptions } from '@tanstack/react-query';
import { apiJson, apiVoid } from '../../lib/http';

/**
 * Builds the protected project tracker settings query.
 *
 * @param projectId - Project id.
 * @returns Settings query options for callers that may read the integration.
 */
export function issueTrackerQuery(projectId: string) {
  return queryOptions({
    queryKey: ['issue-tracker', projectId],
    queryFn: ({ signal }) =>
      apiJson(
        'GET',
        `/api/projects/${projectId}/issue-tracker`,
        IssueTrackerSettingsSchema,
        undefined,
        signal,
      ),
    retry: false,
  });
}

/**
 * Builds the composer query for the live issues of a project.
 *
 * @param projectId - Project id.
 * @param trackerId - Active tracker link if known, used to isolate cached results.
 * @param term - Search term, or empty for recent issues.
 * @returns Search query options, polling while the picker is in use.
 */
export function trackerIssuesQuery(projectId: string, trackerId: string | undefined, term: string) {
  return queryOptions({
    queryKey: ['tracker-issues', projectId, trackerId, term],
    queryFn: ({ signal }) =>
      apiJson(
        'GET',
        `/api/projects/${projectId}/issues?${new URLSearchParams({ q: term }).toString()}`,
        IssueSearchResultSchema,
        undefined,
        signal,
      ),
    refetchInterval: 30_000,
    retry: false,
  });
}

/**
 * Links a tracker or replaces its credentials.
 *
 * @param projectId - Project id.
 * @param request - Scope and write-only credentials.
 * @returns Public tracker settings.
 */
export function putIssueTracker(projectId: string, request: PutIssueTrackerRequest) {
  return apiJson(
    'PUT',
    `/api/projects/${projectId}/issue-tracker`,
    IssueTrackerSettingsSchema,
    request,
  );
}

/**
 * Disconnects a project's tracker.
 *
 * @param projectId - Project id.
 * @returns When the link is removed.
 */
export function removeIssueTracker(projectId: string): Promise<void> {
  return apiVoid('DELETE', `/api/projects/${projectId}/issue-tracker`);
}
