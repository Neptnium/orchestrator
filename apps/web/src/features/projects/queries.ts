import type { Project, ProjectScope } from '@app/protocol';
import { queryOptions, replaceEqualDeep } from '@tanstack/react-query';
import { fetchDrivers, fetchProject, fetchProjects, fetchScopeSessions } from './api';
import { sessionScope } from './project-stream';

/**
 * Refresh interval of a project's session list while its stream is not
 * open (the sidebar streams the selected project and `none` only), in
 * milliseconds.
 */
export const SCOPE_SESSIONS_REFRESH_MS = 5000;

/** Refresh interval of the archived session list, in milliseconds (streams also refresh it). */
export const ARCHIVED_SESSIONS_REFRESH_MS = 30_000;

/**
 * Refresh interval of the project list, in milliseconds: picks up projects
 * created, renamed or archived elsewhere (a project page's stream also
 * writes its project into the list at once).
 */
export const PROJECTS_REFRESH_MS = 30_000;

/** Query keys of the projects feature, in one place so cache updates and invalidations agree. */
export const projectKeys = {
  all: ['projects'] as const,
  list: ['projects', 'list'] as const,
  project: (projectId: string) => ['projects', 'detail', projectId] as const,
  sessions: (scope: ProjectScope) => ['projects', 'sessions', scope] as const,
  archived: ['projects', 'archived'] as const,
  drivers: ['projects', 'drivers'] as const,
};

/**
 * Picks the newer of two copies of a project, by `updatedAt` (the newer
 * one on a tie, so an equal update still applies).
 *
 * @param held - The cached copy, if any.
 * @param next - The copy that arrives (a fetch or a stream frame).
 * @returns The copy to keep.
 */
function newerProject(held: Project | undefined, next: Project): Project {
  if (held === undefined || held.id !== next.id) return next;
  return Date.parse(held.updatedAt) > Date.parse(next.updatedAt) ? held : next;
}

/**
 * Structural sharing of the project detail query: a fetch that answers after
 * a newer streamed copy (the project was archived meanwhile) keeps the
 * streamed one, and stream frames older than a fetch do not undo it.
 *
 * @param held - The cached data.
 * @param next - The arriving data.
 * @returns The data to keep, sharing unchanged parts.
 */
export function keepNewerProject(held: unknown, next: unknown): unknown {
  return replaceEqualDeep(held, newerProject(held as Project | undefined, next as Project));
}

/**
 * Structural sharing of the project list query: each project keeps its
 * newer copy, as in {@link keepNewerProject}.
 *
 * @param held - The cached list.
 * @param next - The arriving list.
 * @returns The list to keep, sharing unchanged parts.
 */
export function keepNewerProjects(held: unknown, next: unknown): unknown {
  const previous = new Map(
    ((held as Project[] | undefined) ?? []).map((project) => [project.id, project]),
  );
  const merged = (next as Project[]).map((project) =>
    newerProject(previous.get(project.id), project),
  );
  return replaceEqualDeep(held, merged);
}

/**
 * Query of the user's projects (archived ones included, by name), refreshed
 * every 30 s and on focus.
 *
 * @returns Query options for `GET /api/projects`.
 */
export function projectsQuery() {
  return queryOptions({
    queryKey: projectKeys.list,
    queryFn: fetchProjects,
    refetchInterval: PROJECTS_REFRESH_MS,
    structuralSharing: keepNewerProjects,
  });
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
    structuralSharing: keepNewerProject,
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
 * Query of the available agent drivers (changes only with server config).
 *
 * @returns Query options for `GET /api/drivers`.
 */
export function projectDriversQuery() {
  return queryOptions({ queryKey: projectKeys.drivers, queryFn: fetchDrivers, staleTime: 60_000 });
}
