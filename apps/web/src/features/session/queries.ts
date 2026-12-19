import type { SessionDetail, SessionSummary, SidebarPins } from '@app/protocol';
import { queryOptions, replaceEqualDeep, type QueryClient } from '@tanstack/react-query';
import { sessionScope } from '../projects/project-stream';
import { projectKeys } from '../projects/queries';
import { fetchCollaboratorCandidates, fetchDrivers, fetchSession, fetchSessions } from './api';

/** Interval of the session list refresh, in milliseconds. */
const SESSION_LIST_REFRESH_MS = 5000;

/** Query keys of the session feature, in one place so cache updates and invalidations agree. */
export const sessionKeys = {
  drivers: ['drivers'] as const,
  sessions: ['sessions'] as const,
  session: (sessionId: string) => ['session', sessionId] as const,
  rename: (sessionId: string | undefined) => ['session-rename', sessionId] as const,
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
    queryFn: async ({ client }) =>
      (await fetchSessions(organizationId)).map((item) => previewTitle(client, item)),
    refetchInterval: SESSION_LIST_REFRESH_MS,
    refetchOnWindowFocus: true,
    structuralSharing: (previous, incoming) => {
      const byId = new Map(
        (previous as CachedSession[] | undefined)?.map((item) => [item.id, item]),
      );
      return replaceEqualDeep(
        previous,
        (incoming as CachedSession[]).map((item) => shareTitle(byId.get(item.id), item)),
      );
    },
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
    queryFn: async ({ client }) => previewTitle(client, await fetchSession(sessionId)),
    structuralSharing: (previous, incoming) =>
      replaceEqualDeep(
        previous,
        shareTitle(previous as CachedSession | undefined, incoming as CachedSession),
      ),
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

type TitlePreview = { title: string; previous: string | null };
type CachedSession = SessionSummary & { titlePreview?: TitlePreview | null };
type TitleChange =
  | { kind: 'preview'; title: string }
  | { kind: 'saved'; session: SessionDetail }
  | { kind: 'rollback' };

function previewTitle<T extends SessionSummary>(cache: QueryClient, incoming: T): T {
  const title: unknown = cache.getMutationCache().find({
    mutationKey: sessionKeys.rename(incoming.id),
    exact: true,
    status: 'pending',
  })?.state.variables;
  return typeof title === 'string'
    ? { ...incoming, title, titlePreview: { title, previous: incoming.title } }
    : incoming;
}

function shareTitle(previous: CachedSession | undefined, incoming: CachedSession): CachedSession {
  if (previous === undefined || incoming.titlePreview === null) return incoming;
  const older = Date.parse(previous.updatedAt) > Date.parse(incoming.updatedAt);
  const preview = previous.titlePreview;
  if (preview === null && older) {
    return {
      ...incoming,
      title: previous.title,
      updatedAt: previous.updatedAt,
      titlePreview: null,
    };
  }
  if (preview == null || (!older && incoming.titlePreview !== undefined)) return incoming;
  return {
    ...incoming,
    title: preview.title,
    updatedAt: older ? previous.updatedAt : incoming.updatedAt,
    titlePreview: { ...preview, previous: older ? preview.previous : incoming.title },
  };
}

/**
 * Updates only the titled session in the caches that already display it.
 * The optimistic marker lets detail and list queries accept fresh snapshots
 * while keeping the preview until the PATCH settles.
 *
 * @param cache - Application query client.
 * @param target - Session to rename and its project scope.
 * @param change - Preview, authoritative answer, or rollback.
 */
export function writeSessionTitle(
  cache: QueryClient,
  target: SessionSummary,
  change: TitleChange,
): void {
  const update = <T extends CachedSession>(held: T): T => {
    if (held.id !== target.id) return held;
    if (change.kind === 'preview') {
      return {
        ...held,
        title: change.title,
        titlePreview: { title: change.title, previous: held.title },
      };
    }
    const preview = held.titlePreview;
    if (
      change.kind === 'saved' &&
      Date.parse(held.updatedAt) <= Date.parse(change.session.updatedAt)
    ) {
      return {
        ...held,
        title: change.session.title,
        updatedAt: change.session.updatedAt,
        titlePreview: null,
      };
    }
    return preview == null ? held : { ...held, title: preview.previous, titlePreview: null };
  };
  const updateList = (list: readonly SessionSummary[] | undefined) => list?.map(update);
  const scope = sessionScope(target);
  cache.setQueryData<SessionDetail>(sessionKeys.session(target.id), (held) =>
    held === undefined ? held : update(held),
  );
  cache.setQueriesData<SessionSummary[]>({ queryKey: sessionKeys.sessions }, (list) =>
    list?.map(update),
  );
  cache.setQueryData<readonly SessionSummary[]>(projectKeys.sessions(scope), updateList);
  cache.setQueryData<readonly SessionSummary[]>(projectKeys.archived(scope), updateList);
  cache.setQueriesData<SidebarPins>({ queryKey: ['sidebar-pins'] }, (held) =>
    held === undefined ? held : { ...held, sessions: held.sessions.map(update) },
  );
}
