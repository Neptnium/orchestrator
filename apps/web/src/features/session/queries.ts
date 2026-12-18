import { queryOptions } from '@tanstack/react-query';
import { fetchCollaboratorCandidates, fetchDrivers, fetchSession, fetchSessions } from './api';

/** Interval of the session list refresh, in milliseconds. */
const SESSION_LIST_REFRESH_MS = 5000;

/** Query keys of the session feature, in one place so cache updates and invalidations agree. */
export const sessionKeys = {
  drivers: ['drivers'] as const,
  sessions: ['sessions'] as const,
  session: (sessionId: string) => ['session', sessionId] as const,
  collaboratorCandidates: (sessionId: string) => ['collaborator-candidates', sessionId] as const,
};

/**
 * Query of the session list, refreshed every few seconds and on focus.
 *
 * @param organizationId - The selected organization, null for personal sessions only.
 * @returns Query options for `GET /api/sessions`.
 */
export function sessionsQuery(organizationId?: string | null) {
  return queryOptions({
    queryKey:
      organizationId === undefined
        ? sessionKeys.sessions
        : [...sessionKeys.sessions, organizationId],
    queryFn: () => fetchSessions(organizationId),
    refetchInterval: SESSION_LIST_REFRESH_MS,
    refetchOnWindowFocus: true,
  });
}

/**
 * Query of one session. The SSE stream keeps it current with `status` frames.
 *
 * @param sessionId - Session id.
 * @returns Query options for `GET /api/sessions/:id`.
 */
export function sessionQuery(sessionId: string) {
  return queryOptions({
    queryKey: sessionKeys.session(sessionId),
    queryFn: () => fetchSession(sessionId),
  });
}

/**
 * Query of the available agent drivers and their model catalogs.
 *
 * @param projectId - Project scope, when one is selected.
 * @param accountId - Optional account whose model catalog is requested.
 * @param organizationId - Organization in which a project-less caller is choosing an account.
 * @returns Query options for the scoped driver catalog.
 */
export function driversQuery(
  projectId?: string | null,
  accountId?: string,
  organizationId?: string | null,
) {
  const key = projectId == null ? sessionKeys.drivers : [...sessionKeys.drivers, projectId];
  return queryOptions({
    queryKey:
      accountId === undefined && (projectId != null || organizationId == null)
        ? key
        : [...key, organizationId, accountId],
    queryFn: () => fetchDrivers(projectId, accountId, organizationId),
    staleTime: 60_000,
  });
}

/**
 * Invite picker suggestions scoped to the current session.
 * @param sessionId - Session id.
 * @param search - Text to match.
 * @returns The project reader search query.
 */
export function collaboratorCandidatesQuery(sessionId: string, search: string) {
  return queryOptions({
    queryKey: [...sessionKeys.collaboratorCandidates(sessionId), search],
    queryFn: ({ signal }) => fetchCollaboratorCandidates(sessionId, search, signal),
  });
}
