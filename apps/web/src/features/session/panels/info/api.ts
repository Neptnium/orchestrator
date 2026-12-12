import {
  PullRequestApiErrorSchema,
  PullRequestDetailSchema,
  SessionDetailSchema,
  UsageReportSchema,
  type PullRequestDetail,
  type SessionAutomationPatch,
  type SessionDetail,
  type UsageReport,
} from '@app/protocol';
import { ApiRequestError, apiJson } from '../../../../lib/http';

/*
 * Routes of the Info panel (docs/protocol.md "Planned routes", "Session
 * automation"): the session's pull request, the agent accounts' usage, and
 * the automation toggles. The first two are planned: a server that does not
 * have them yet answers 404, which reads as "nothing to show".
 */

/**
 * What the server says about a session's pull request.
 *
 * @remarks
 * `found`: the full DTO. `none`: the session has none (404, also the answer
 * of a server without the route). `not_configured`: the server has no git
 * host for the repository, so it follows no pull request.
 */
export type PullRequestLookup =
  { kind: 'found'; pullRequest: PullRequestDetail } | { kind: 'none' } | { kind: 'not_configured' };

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
 * Tells whether a failed request means "the server has no git host for this
 * repository" (`PullRequestApiError` with the code `not_configured`).
 *
 * @param error - Any thrown value.
 * @returns True for that answer.
 */
export function isNotConfigured(error: unknown): boolean {
  if (!(error instanceof ApiRequestError)) return false;
  const parsed = PullRequestApiErrorSchema.safeParse(error.body);
  return parsed.success && parsed.data.code === 'not_configured';
}

/**
 * `GET /api/sessions/:id/pull-request`: the session's pull request.
 *
 * @param sessionId - Session id.
 * @returns The lookup: found, none (404) or not configured.
 * @throws ApiRequestError for any other failure (the git host or the server failed).
 */
export async function fetchPullRequest(sessionId: string): Promise<PullRequestLookup> {
  try {
    const pullRequest = await apiJson(
      'GET',
      sessionPath(sessionId, '/pull-request'),
      PullRequestDetailSchema,
    );
    return { kind: 'found', pullRequest };
  } catch (error) {
    if (isNotConfigured(error)) return { kind: 'not_configured' };
    if (error instanceof ApiRequestError && error.status === 404) return { kind: 'none' };
    throw error;
  }
}

/** Schema of `GET /api/usage`. */
const UsageReportListSchema = UsageReportSchema.array();

/**
 * `GET /api/usage`: the last usage report of each driver.
 *
 * @returns The reports, or null when the server does not have the route yet (404).
 * @throws ApiRequestError for any other failure.
 */
export async function fetchUsage(): Promise<UsageReport[] | null> {
  try {
    return await apiJson('GET', '/api/usage', UsageReportListSchema);
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 404) return null;
    throw error;
  }
}

/**
 * `PATCH /api/sessions/:id` with `{ automation }`: changes some toggles.
 *
 * @param sessionId - Session id.
 * @param automation - The toggles to change; the others keep their value.
 * @returns The session as the server has it now.
 * @throws ApiRequestError when the request fails.
 */
export function updateAutomation(
  sessionId: string,
  automation: SessionAutomationPatch,
): Promise<SessionDetail> {
  return apiJson('PATCH', sessionPath(sessionId), SessionDetailSchema, { automation });
}
