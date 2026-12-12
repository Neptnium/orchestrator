import type { ProjectScope } from '@app/protocol';
import { queryOptions } from '@tanstack/react-query';
import { fetchDrivers, fetchProject, fetchProjects, fetchScopeSessions, fetchSession } from './api';
import { sessionScope } from './project-stream';

/**
 * Refresh interval of a project's session list while its stream is not
 * open (the sidebar streams the selected project and `none` only), in
 * milliseconds.
 */
export const SCOPE_SESSIONS_REFRESH_MS = 5000;

/** Refresh interval of the archived session list, in milliseconds (streams also refresh it). */
export const ARCHIVED_SESSIONS_REFRESH_MS = 30_000;

/** Query keys of the projects feature, in one place so cache updates and invalidations agree. */
export const projectKeys = {
  all: ['projects'] as const,
  list: ['projects', 'list'] as const,
  project: (projectId: string) => ['projects', 'detail', projectId] as const,
  sessions: (scope: ProjectScope) => ['projects', 'sessions', scope] as const,
  archived: ['projects', 'archived'] as const,
  sessionProject: (sessionId: string) => ['projects', 'session-project', sessionId] as const,
  drivers: ['projects', 'drivers'] as const,
};

/**
 * Query of the user's projects (archived ones included, by name).
 *
 * @returns Query options for `GET /api/projects`.
 */
export function projectsQuery() {
  return queryOptions({ queryKey: projectKeys.list, queryFn: fetchProjects });
}

/**
 * Query of one project. Its stream's `project` frames keep it current.
 *
 * @param projectId - Project id.
 * @returns Query options for `GET /api/projects/:id`.
 */
export function projectQuery(projectId: string) {
  return queryOptions({
    queryKey: projectKeys.project(projectId),
    queryFn: () => fetchProject(projectId),
  });
}

/**
 * Query of a scope's active sessions, for a project whose stream is not
 * open: refreshed every few seconds and on focus.
 *
 * @param scope - Project id, or `none`.
 * @returns Query options for `GET /api/sessions?projectId=`.
 */
export function scopeSessionsQuery(scope: ProjectScope) {
  return queryOptions({
    queryKey: projectKeys.sessions(scope),
    // A server without the projects API ignores `projectId`: keep the scope's own.
    queryFn: async () =>
      (await fetchScopeSessions(scope)).filter((session) => sessionScope(session) === scope),
    refetchInterval: SCOPE_SESSIONS_REFRESH_MS,
  });
}

/**
 * Query of every archived session (all scopes), for the "Archived sessions"
 * entry and page. Archiving, unarchiving and the streams' archived counts
 * invalidate it.
 *
 * @returns Query options for `GET /api/sessions?archived=true`.
 */
export function archivedSessionsQuery() {
  return queryOptions({
    queryKey: projectKeys.archived,
    // A server without the projects API ignores `archived`: keep archived ones only.
    queryFn: async () =>
      (await fetchScopeSessions(null, true)).filter((session) => session.archivedAt !== null),
    refetchInterval: ARCHIVED_SESSIONS_REFRESH_MS,
  });
}

/**
 * Query of the project a session belongs to, which never changes: the
 * sidebar uses it to select (and stream) the project of the open session.
 *
 * @param sessionId - Session id.
 * @returns Query options resolving to the project id, or null.
 */
export function sessionProjectQuery(sessionId: string) {
  return queryOptions({
    queryKey: projectKeys.sessionProject(sessionId),
    queryFn: async () => (await fetchSession(sessionId)).projectId,
    staleTime: Infinity,
  });
}

/**
 * Query of the available agent drivers (changes only with server config).
 *
 * @returns Query options for `GET /api/drivers`.
 */
export function projectDriversQuery() {
  return queryOptions({ queryKey: projectKeys.drivers, queryFn: fetchDrivers, staleTime: 60_000 });
}
