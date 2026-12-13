import type { TrackerIssueSummary } from '@app/protocol';

/** A provider issue with its current description. */
export interface TrackerIssue extends TrackerIssueSummary {
  /** Plain text or Markdown description. */
  body: string;
}

/** Operations scoped to one repository, project or team. */
export interface IssueTrackerProvider {
  /** Returns recent issues or searches the linked scope, up to 20 results. */
  search(query: string, signal: AbortSignal): Promise<TrackerIssueSummary[]>;
  /** Reads the issue in the linked scope, or returns null when it is absent. */
  get(id: string, signal: AbortSignal): Promise<TrackerIssue | null>;
  /** Creates or updates the session's status comment and returns its provider id. */
  writeComment(
    issueId: string,
    commentId: string | null,
    text: string,
    signal: AbortSignal,
  ): Promise<string>;
}

/** Failure of a tracker HTTP request. Contains no provider response text or credentials. */
export class TrackerRequestError extends Error {
  /**
   * Creates a tracker failure without exposing the upstream response.
   *
   * @param status - Upstream HTTP status, when one was available.
   */
  constructor(readonly status?: number) {
    super('Issue tracker request failed');
  }
}

/**
 * Sends an authenticated request to a fixed tracker API, without following redirects.
 *
 * @param url - Provider endpoint.
 * @param authorization - Provider credential header.
 * @param signal - Bounds the entire request, including reading the body.
 * @param request - HTTP method and JSON body, for a mutation or a POST search.
 * @returns The decoded JSON body.
 * @throws TrackerRequestError if the request fails.
 */
export async function trackerJson(
  url: string,
  authorization: string,
  signal: AbortSignal,
  request?: { method: 'POST' | 'PUT'; body: unknown },
): Promise<unknown> {
  const response = await fetch(url, {
    headers: {
      Authorization: authorization,
      Accept: 'application/json',
      ...(request === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    method: request?.method,
    body: request === undefined ? undefined : JSON.stringify(request.body),
    signal,
    redirect: 'error',
    cache: 'no-store',
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new TrackerRequestError(response.status);
  }
  return response.json();
}

/**
 * Removes the full description from a normalized issue.
 *
 * @param issue - Issue with context.
 * @returns Only the fields used in the composer.
 */
export function issueSummary({ body: _body, ...summary }: TrackerIssue): TrackerIssueSummary {
  return summary;
}
