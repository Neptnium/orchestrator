import type { ProjectScope, SessionSummary } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useParams, useRouter } from '@tanstack/react-router';
import { ApiRequestError } from '../../lib/http';
import { projectsQuery, scopeSessionsQuery, sessionProjectQuery } from './queries';
import { useProjectStream } from './use-project-stream';

/*
 * Where the sidebar's data comes from. It streams the selected project and
 * the project-less sessions only (docs/protocol.md "Project stream": each
 * stream holds a connection); the other projects' lists are polled.
 */

/**
 * Whether the server has the projects API (`/api/projects`, the project
 * streams, `PATCH /api/sessions/:id`): `unknown` until `GET /api/projects`
 * answers, `missing` when it answers 404 (a server older than the projects
 * routes), `available` once it lists projects.
 */
export type ProjectsApi = 'unknown' | 'available' | 'missing';

/**
 * Reads whether the server has the projects API, from the project list query
 * (refetched on focus, so a server upgrade shows up without a reload).
 *
 * @returns The API's state.
 */
export function useProjectsApi(): ProjectsApi {
  const { data, error } = useQuery(projectsQuery());
  if (data !== undefined) return 'available';
  if (error instanceof ApiRequestError && error.status === 404) return 'missing';
  return 'unknown';
}

/** The route parameters the sidebar reads (absent on pages without them). */
interface SidebarParams {
  /** On `/projects/$projectId` and the pages under it. */
  projectId?: string;
  /** On `/sessions/$sessionId`. */
  sessionId?: string;
}

/** What {@link useSidebarSelection} returns. */
export interface SidebarSelection {
  /** Project of the current route (`/projects/:projectId...`), drawn selected. */
  routeProjectId: string | null;
  /** Session of the current route, drawn selected. */
  sessionId: string | null;
  /** The project the sidebar streams: the route's, or the open session's. */
  liveProjectId: string | null;
}

/**
 * Reads what the current page selects: a project, a session, and so the
 * project whose stream the sidebar opens.
 *
 * @remarks
 * A session page's URL has no project; the session's project, which never
 * changes, is read once (`GET /api/sessions/:id`, cached for good).
 *
 * @returns The selection.
 */
export function useSidebarSelection(): SidebarSelection {
  const params: SidebarParams = useParams({ strict: false });
  const routeProjectId = params.projectId ?? null;
  const sessionId = params.sessionId ?? null;
  const lookup = useQuery({
    ...sessionProjectQuery(sessionId ?? ''),
    enabled: routeProjectId === null && sessionId !== null,
  });
  const liveProjectId = routeProjectId ?? (sessionId === null ? null : (lookup.data ?? null));
  return { routeProjectId, sessionId, liveProjectId };
}

/**
 * Tells whether a route path is registered (another feature's page, such as
 * the board or the orchestrator chat), so links to it are shown only when it
 * exists.
 *
 * @param path - Route path, for example `/projects/$projectId/board`.
 * @returns True when the router has that route.
 */
export function useRouteExists(path: string): boolean {
  const router = useRouter();
  return Object.hasOwn(router.routesByPath, path);
}

/** What {@link useScopeSessions} returns. */
export interface ScopeSessions {
  /** Active sessions (newest first), or undefined while loading. */
  sessions: readonly SessionSummary[] | undefined;
  /** Error of the polled list when there is nothing to show, else null. */
  error: unknown;
  /** Archived count from the stream, or null when not streamed. */
  archivedCount: number | null;
}

/**
 * A scope's active sessions: live from its project stream when `live`,
 * polled otherwise (and until the stream's first snapshot).
 *
 * @param scope - Project id, or `none`.
 * @param live - Open the scope's stream (the selected project, `none`).
 * @param enabled - False for a collapsed project: nothing is fetched.
 * @returns The sessions, error and archived count.
 */
export function useScopeSessions(
  scope: ProjectScope,
  live: boolean,
  enabled = true,
): ScopeSessions {
  const stream = useProjectStream(live && enabled ? scope : null);
  const streamed = stream?.data ?? null;
  const poll = useQuery({ ...scopeSessionsQuery(scope), enabled: enabled && streamed === null });
  if (streamed !== null) {
    return {
      sessions: streamed.sessions,
      error: null,
      archivedCount: streamed.archivedSessionCount,
    };
  }
  return {
    sessions: poll.data,
    error: poll.data === undefined ? poll.error : null,
    archivedCount: null,
  };
}
