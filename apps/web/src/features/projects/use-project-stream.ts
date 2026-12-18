import type { Board, BoardSessionSource, Project, ProjectScope } from '@app/protocol';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { meQuery } from '../auth/queries';
import {
  boardInputOf,
  initialProjectStreamState,
  projectBoardOf,
  type ProjectStreamState,
} from './project-stream';
import { ProjectStreamHub, type ProjectStreamHubOptions } from './project-stream-hub';
import { projectKeys } from './queries';

/*
 * The React side of the project stream: one ProjectStreamHub per query
 * client (so a test's client gets its own connections), shared by every
 * component that follows a scope.
 */

/** Hubs by query client. */
const hubs = new WeakMap<QueryClient, ProjectStreamHub>();

/**
 * The hub of a query client, created on first use.
 *
 * @remarks
 * After a stream error the hub re-checks the login (a 401 sends the app to
 * the login page, which unmounts every subscriber and so closes the
 * streams); a changed archived count refreshes the archived session list;
 * the project of each snapshot and `project` frame replaces the cached
 * project list entry and detail and refreshes the repository list.
 *
 * @param queryClient - The app's query client.
 * @param options - Hub options, used only when the hub is created (tests).
 * @returns The hub.
 */
export function projectStreamHub(
  queryClient: QueryClient,
  options: ProjectStreamHubOptions = {},
): ProjectStreamHub {
  let hub = hubs.get(queryClient);
  if (hub === undefined) {
    hub = new ProjectStreamHub({
      onError: () => {
        // Often an expired login. Fetch it even when nothing observes the query
        // (invalidating only refetches observed ones): a 401 reaches the query
        // cache's error handler, which opens the login page.
        void queryClient.query({ ...meQuery(), staleTime: 0 }).catch(() => undefined);
      },
      onArchivedCount: (scope) => {
        void queryClient.invalidateQueries({ queryKey: projectKeys.archived(scope) });
      },
      onProject: (project) => {
        // One project, one truth: the page's banner, the sidebar's list and
        // the top bar's "+ Task" read different queries.
        queryClient.setQueryData(projectKeys.project(project.id), project);
        queryClient.setQueriesData<Project[]>({ queryKey: projectKeys.list }, (list) =>
          list?.map((entry) => (entry.id === project.id ? project : entry)),
        );
        const repositories = projectKeys.repositories(project.id);
        if (queryClient.getQueryState(repositories) !== undefined) {
          void queryClient.invalidateQueries({ queryKey: repositories });
        }
      },
      ...options,
    });
    hubs.set(queryClient, hub);
  }
  return hub;
}

/**
 * The project stream hub of the current query client.
 *
 * @returns The hub.
 */
export function useProjectStreamHub(): ProjectStreamHub {
  return projectStreamHub(useQueryClient());
}

/** Does nothing; the unsubscribe of a null scope. */
function noop(): void {
  // Nothing to stop.
}

/**
 * Follows a scope's project stream: its project, active sessions and
 * archived count, live.
 *
 * @remarks
 * Every component following the same scope shares one connection
 * ({@link ProjectStreamHub}); the stream closes shortly after the last one
 * unmounts. The data survives reconnections (the next snapshot replaces
 * it). Pass null to follow nothing.
 *
 * @param scope - Project id, `none` for the project-less sessions, or null.
 * @returns The scope's state, or null for a null scope.
 */
export function useProjectStream(scope: ProjectScope | null): ProjectStreamState | null {
  const hub = useProjectStreamHub();
  const subscribe = useCallback(
    (listener: () => void) => (scope === null ? noop : hub.subscribe(scope, listener)),
    [hub, scope],
  );
  const getSnapshot = (): ProjectStreamState | null =>
    scope === null ? null : hub.getState(scope);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** What {@link useProjectBoard} returns. */
export interface ProjectBoardStream {
  /** The project's stream state. */
  stream: ProjectStreamState;
  /** The `buildBoard` input: the project's active sessions (empty before the first snapshot). */
  sessions: readonly BoardSessionSource[];
  /** The board built from them, or null before the first snapshot. */
  board: Board | null;
}

/**
 * Follows a project's stream and builds its board from it, the way the
 * server builds `GET /api/projects/:id/board` (for the board view).
 *
 * @param projectId - Project id.
 * @returns The stream state, the board input and the board.
 */
export function useProjectBoard(projectId: string): ProjectBoardStream {
  // Never null for a project id; the fallback only satisfies the type.
  const stream = useProjectStream(projectId) ?? initialProjectStreamState(projectId);
  const board = useMemo(() => projectBoardOf(stream), [stream]);
  return { stream, sessions: boardInputOf(stream), board };
}
