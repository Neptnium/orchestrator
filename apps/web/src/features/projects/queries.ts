import { meQuery } from '../auth/queries';
import type { AuthorizationAction, Project, ProjectScope } from '@app/protocol';
import { queryOptions, replaceEqualDeep, useIsMutating, useQuery } from '@tanstack/react-query';
import { fetchDrivers, fetchPins, fetchProject, fetchProjects, fetchScopeSessions } from './api';
import { useCurrentOrganization, useOrganizationAccess } from '../organizations/access';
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
  listFor: (id: string | null | undefined) =>
    id === undefined ? (['projects', 'list'] as const) : (['projects', 'list', id] as const),
  project: (projectId: string) => ['projects', 'detail', projectId] as const,
  repositories: (projectId: string) => ['projects', 'repositories', projectId] as const,
  sessions: (scope: ProjectScope) => ['projects', 'sessions', scope] as const,
  archived: (scope: ProjectScope) => ['projects', 'archived', scope] as const,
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
 * @param organizationId - The selected organization, null when no membership exists.
 * @returns Query options for `GET /api/projects`.
 */
export function projectsQuery(organizationId?: string | null) {
  return queryOptions({
    queryKey: projectKeys.listFor(organizationId),
    queryFn: () =>
      organizationId === null ? Promise.resolve([] as Project[]) : fetchProjects(organizationId),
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
 * Query of one scope's archive, refreshed by writes and project stream updates.
 *
 * @param scope - Project id, or `none` for personal sessions.
 * @returns Query options for the scoped archived session list.
 */
export function archivedSessionsQuery(scope: ProjectScope) {
  return queryOptions({
    queryKey: projectKeys.archived(scope),
    queryFn: async () =>
      (await fetchScopeSessions(scope, true)).filter(
        (session) => session.archivedAt !== null && sessionScope(session) === scope,
      ),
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

/**
 * Reads the current tab's project list.
 *
 * @returns The project query result.
 */
export function useProjects() {
  const org = useCurrentOrganization();
  return useQuery(projectsQuery(org === null ? null : org?.id));
}

/**
 * Gets project access by resource id, withholding actions until an organization-aware project loads.
 *
 * @param projectId - The resource project or null for a personal session.
 * @returns A permission check returning a refusal reason or null.
 */
export function useProjectAccess(projectId: string | null | undefined) {
  const org = useCurrentOrganization();
  const project = useQuery({
    ...projectQuery(projectId ?? ''),
    enabled: org !== undefined && projectId != null,
  });
  const reason = useOrganizationAccess(projectId === null ? null : project.data?.organizationId);
  return (action: AuthorizationAction): string | null =>
    org !== undefined && projectId !== null && project.data?.organizationId === undefined
      ? 'Project access is unavailable.'
      : reason(action);
}

/**
 * Reads sidebar pins under a key scoped to the current account and organization.
 *
 * @returns The query, its cache key and mutation status.
 */
export function useSidebarPins() {
  const { data: me } = useQuery(meQuery());
  const organizationId = me?.currentOrganization?.id;
  const key = ['sidebar-pins', me?.id, organizationId] as const;
  const updating = useIsMutating({ mutationKey: key }) > 0;
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => fetchPins(organizationId, signal),
    enabled: me !== undefined && me.currentOrganization !== null,
    staleTime: SCOPE_SESSIONS_REFRESH_MS,
    refetchInterval: updating ? false : SCOPE_SESSIONS_REFRESH_MS,
    refetchOnWindowFocus: !updating,
    retry: false,
  });
  return { ...query, key, organizationId, updating };
}
