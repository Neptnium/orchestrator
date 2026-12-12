import type { WorkspacePath } from '@app/protocol';
import { queryOptions } from '@tanstack/react-query';
import { ApiRequestError } from '../../../../lib/http';
import {
  fetchWorkspaceFile,
  fetchWorkspaceGit,
  fetchWorkspaceTree,
  workspaceErrorCode,
} from './api';

/*
 * Queries of the files panel. Their keys start with `workspace`, not the
 * session's key, so refreshing the session snapshot never asks the runner
 * again. They stay fresh until a refresh: the files change when the agent
 * works, and the session page refreshes them when a turn completes.
 */

/** How long a listing or preview is reused without asking the runner again, in milliseconds. */
const WORKSPACE_STALE_MS = 30_000;

/**
 * Query keys of the files panel, in one place so refreshes and cache reads
 * agree: everything about a session's workspace (`all`), its listings
 * (`trees`, one `tree` per directory), one `file` preview, the `git` summary.
 */
export const workspaceKeys = {
  all: (sessionId: string) => ['workspace', sessionId] as const,
  trees: (sessionId: string) => ['workspace', sessionId, 'tree'] as const,
  tree: (sessionId: string, path: WorkspacePath) => ['workspace', sessionId, 'tree', path] as const,
  file: (sessionId: string, path: WorkspacePath) => ['workspace', sessionId, 'file', path] as const,
  git: (sessionId: string) => ['workspace', sessionId, 'git'] as const,
};

/**
 * Retries a workspace request only when trying again soon can help: the
 * runner had too many requests waiting (`busy`), or the server could not be
 * reached. Other answers (no runner, timeout after 10 s, unsupported) are
 * shown with a retry button instead.
 *
 * @param failureCount - Failures so far.
 * @param error - Last error.
 * @returns True to retry.
 */
export function retryWorkspaceRequest(failureCount: number, error: unknown): boolean {
  if (failureCount >= 3) return false;
  if (workspaceErrorCode(error) === 'busy') return true;
  return error instanceof ApiRequestError && error.status === 0;
}

/**
 * Delay before retrying a workspace request.
 *
 * @param failureCount - Failures so far.
 * @returns Milliseconds: 400, 800, 1200.
 */
function retryDelay(failureCount: number): number {
  return 400 * failureCount;
}

/**
 * Query of one directory listing.
 *
 * @param sessionId - Session id.
 * @param path - Directory, `''` for the root.
 * @param enabled - False while the workspace cannot be read (session ended or loading).
 * @returns Query options for `GET .../workspace/tree`.
 */
export function workspaceTreeQuery(sessionId: string, path: WorkspacePath, enabled = true) {
  return queryOptions({
    queryKey: workspaceKeys.tree(sessionId, path),
    queryFn: () => fetchWorkspaceTree(sessionId, path),
    enabled,
    staleTime: WORKSPACE_STALE_MS,
    refetchOnWindowFocus: false,
    retry: retryWorkspaceRequest,
    retryDelay,
  });
}

/**
 * Query of one file preview.
 *
 * @param sessionId - Session id.
 * @param path - The file.
 * @param enabled - False while the workspace cannot be read.
 * @returns Query options for `GET .../workspace/file`.
 */
export function workspaceFileQuery(sessionId: string, path: WorkspacePath, enabled = true) {
  return queryOptions({
    queryKey: workspaceKeys.file(sessionId, path),
    queryFn: () => fetchWorkspaceFile(sessionId, path),
    enabled,
    staleTime: WORKSPACE_STALE_MS,
    refetchOnWindowFocus: false,
    retry: retryWorkspaceRequest,
    retryDelay,
  });
}

/**
 * Query of the workspace's git summary (the footer and the switch's badge).
 *
 * @param sessionId - Session id.
 * @param enabled - False while the workspace cannot be read.
 * @returns Query options for `GET .../workspace/git`.
 */
export function workspaceGitQuery(sessionId: string, enabled = true) {
  return queryOptions({
    queryKey: workspaceKeys.git(sessionId),
    queryFn: () => fetchWorkspaceGit(sessionId),
    enabled,
    staleTime: WORKSPACE_STALE_MS,
    refetchOnWindowFocus: false,
    retry: retryWorkspaceRequest,
    retryDelay,
  });
}
