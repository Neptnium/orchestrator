import {
  WorkspaceApiErrorSchema,
  WorkspaceFileSchema,
  WorkspaceGitSummarySchema,
  WorkspaceListingSchema,
  type WorkspaceErrorCode,
  type WorkspaceFile,
  type WorkspaceGitSummary,
  type WorkspaceListing,
  type WorkspacePath,
} from '@app/protocol';
import { ApiRequestError, apiJson } from '../../../../lib/http';

/*
 * Workspace routes of the REST API (docs/protocol.md, "Workspace RPC"): one
 * directory listing, one file preview, the git summary. Each is answered by
 * the session's runner, so requests are few and bounded: at most
 * MAX_REQUESTS_IN_FLIGHT per session at a time, the rest wait their turn.
 */

/**
 * Most workspace requests the panel keeps waiting per session. The server
 * answers `busy` beyond 8 per runner connection; half of it leaves room for
 * another tab or window on the same session.
 */
export const MAX_REQUESTS_IN_FLIGHT = 4;

/** Requests running and waiting, by session. */
const lanes = new Map<string, { running: number; waiting: (() => void)[] }>();

/**
 * Runs a request once fewer than {@link MAX_REQUESTS_IN_FLIGHT} of the
 * session's are running.
 *
 * @typeParam T - Result type.
 * @param sessionId - Session the request is for.
 * @param run - Sends the request.
 * @returns What `run` resolves to.
 * @throws Whatever `run` throws.
 */
async function inLane<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
  let lane = lanes.get(sessionId);
  if (lane === undefined) {
    lane = { running: 0, waiting: [] };
    lanes.set(sessionId, lane);
  }
  const current = lane;
  if (current.running >= MAX_REQUESTS_IN_FLIGHT) {
    await new Promise<void>((resolve) => {
      current.waiting.push(resolve);
    });
  }
  current.running += 1;
  try {
    return await run();
  } finally {
    current.running -= 1;
    const next = current.waiting.shift();
    if (next !== undefined) next();
    else if (current.running === 0) lanes.delete(sessionId);
  }
}

/**
 * Builds the path of a workspace route.
 *
 * @param sessionId - Session id.
 * @param route - `tree`, `file` or `git`.
 * @param query - Query parameters, if any.
 * @returns The path.
 */
function workspaceRoute(
  sessionId: string,
  route: 'tree' | 'file' | 'git',
  query?: Record<string, string>,
): string {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/workspace/${route}`;
  const search = new URLSearchParams(query).toString();
  return search === '' ? path : `${path}?${search}`;
}

/**
 * `GET /api/sessions/:id/workspace/tree`: the entries of one directory.
 *
 * @param sessionId - Session id.
 * @param path - Directory, `''` for the workspace root.
 * @returns The listing.
 * @throws ApiRequestError when the request fails; {@link workspaceErrorCode} tells why.
 */
export function fetchWorkspaceTree(
  sessionId: string,
  path: WorkspacePath,
): Promise<WorkspaceListing> {
  const query = path === '' ? undefined : { path };
  return inLane(sessionId, () =>
    apiJson('GET', workspaceRoute(sessionId, 'tree', query), WorkspaceListingSchema),
  );
}

/**
 * `GET /api/sessions/:id/workspace/file`: the start of one file (at most the
 * server's default of 512 KiB), or its size and kind when it is binary.
 *
 * @param sessionId - Session id.
 * @param path - The file (not the root).
 * @returns The preview.
 * @throws ApiRequestError when the request fails; {@link workspaceErrorCode} tells why.
 */
export function fetchWorkspaceFile(sessionId: string, path: WorkspacePath): Promise<WorkspaceFile> {
  return inLane(sessionId, () =>
    apiJson('GET', workspaceRoute(sessionId, 'file', { path }), WorkspaceFileSchema),
  );
}

/**
 * `GET /api/sessions/:id/workspace/git`: branch, upstream distance and change counts.
 *
 * @param sessionId - Session id.
 * @returns The summary.
 * @throws ApiRequestError when the request fails; {@link workspaceErrorCode} tells why.
 */
export function fetchWorkspaceGit(sessionId: string): Promise<WorkspaceGitSummary> {
  return inLane(sessionId, () =>
    apiJson('GET', workspaceRoute(sessionId, 'git'), WorkspaceGitSummarySchema),
  );
}

/**
 * The workspace error code of a failed request (`WorkspaceApiError.code`).
 *
 * @param error - Any thrown value.
 * @returns The code, or null when the error is not a workspace route's answer
 *   (network failure, unexpected body, unknown session).
 */
export function workspaceErrorCode(error: unknown): WorkspaceErrorCode | null {
  if (!(error instanceof ApiRequestError)) return null;
  const parsed = WorkspaceApiErrorSchema.safeParse(error.body);
  return parsed.success ? parsed.data.code : null;
}
