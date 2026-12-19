import type { TrackerIssueSummary } from '@app/protocol';

/** A provider issue with its current description. */
export interface TrackerIssue extends TrackerIssueSummary {
  /** Plain text or Markdown description. */
  body: string;
}

/** A comment of a provider issue. */
export interface TrackerIssueCommentEntry {
  /** Provider comment id. */
  id: string;
  /** Display name or login; null when unknown. */
  author: string | null;
  /** Plain text or Markdown. */
  body: string;
  /** When it was written (ISO 8601). */
  createdAt: string;
}

/** A provider issue with what its view shows besides the description. */
export interface TrackerIssueDetail extends TrackerIssue {
  /** Label names. */
  labels: string[];
  /** Display names or logins of the assignees. */
  assignees: string[];
  /** Who opened it; null when unknown. */
  author: string | null;
  /** When it was opened (ISO 8601); null when unknown. */
  createdAt: string | null;
  /** Last change (ISO 8601); null when unknown. */
  updatedAt: string | null;
  /** Oldest comments first, at most `MAX_ISSUE_DOCUMENT_COMMENTS`. */
  comments: TrackerIssueCommentEntry[];
  /** Comments the issue has in all; null when unknown. */
  commentCount: number | null;
}

/** Operations scoped to one repository, project or team. */
export interface IssueTrackerProvider {
  /** Returns recent issues or searches the linked scope, up to 20 results. */
  search(query: string, signal: AbortSignal): Promise<TrackerIssueSummary[]>;
  /** Reads the issue in the linked scope, or returns null when it is absent. */
  get(id: string, signal: AbortSignal): Promise<TrackerIssue | null>;
  /**
   * Reads the issue with its labels, assignees and first comments, for the
   * session's issue view; null when it is absent. Optional: without it the
   * view shows what {@link IssueTrackerProvider.get} returns.
   */
  detail?(id: string, signal: AbortSignal): Promise<TrackerIssueDetail | null>;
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
