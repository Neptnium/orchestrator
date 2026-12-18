import type { DragEvent } from 'react';
import { reorderPins, setPin } from './api';
import type {
  Pin,
  Project,
  ProjectScope,
  ReorderPins,
  SessionSummary,
  SidebarPins,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMatchRoute, useParams, useRouter } from '@tanstack/react-router';
import { ApiRequestError } from '../../lib/http';
import { PROJECT_ORCHESTRATOR_PATH } from './paths';
import { useProjects, scopeSessionsQuery, useSidebarPins } from './queries';
import { useProjectStream } from './use-project-stream';

/*
 * Where the sidebar's data comes from. It follows the project stream of the
 * project page or board on screen (opened by the page, shared), and polls
 * every other list, so a tab holds at most one SSE connection.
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
  const { data, error } = useProjects();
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
  /** Project scope allowed to use the current route's project stream. */
  liveProjectId: string | null;
  /** Session of the current route, drawn selected. */
  sessionId: string | null;
}

/**
 * Reads what the current page selects: a project, or a session.
 *
 * @remarks
 * The sidebar opens no stream of its own: a tab keeps at most one SSE
 * connection (browsers allow six per origin over HTTP/1.1, and API requests
 * queue behind them). On a project's pages it follows the project stream
 * the page holds (the same connection); everything else is polled.
 *
 * @returns The selection.
 */
export function useSidebarSelection(): SidebarSelection {
  const params: SidebarParams = useParams({ strict: false });
  const matchRoute = useMatchRoute();
  const routeProjectId = params.projectId ?? null;
  // The orchestrator chat already holds a session stream.
  const onOrchestrator = matchRoute({ to: PROJECT_ORCHESTRATOR_PATH }) !== false;
  return {
    routeProjectId,
    liveProjectId: onOrchestrator ? null : routeProjectId,
    sessionId: params.sessionId ?? null,
  };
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

/**
 * Orders pinned projects ahead of other projects, preserving the original order
 * until the caller manually moves pinned rows.
 *
 * @param projects - Active projects in the sidebar's original order.
 * @param pins - Personal pins.
 * @returns Ordered projects.
 */
export function orderSidebarProjects(
  projects: readonly Project[],
  pins: readonly Pin[],
): Project[] {
  const byId = new Map(pins.filter(({ kind }) => kind === 'project').map((pin) => [pin.id, pin]));
  return [...projects].sort((a, b) => pinOrder(byId.get(a.id), byId.get(b.id)));
}

/**
 * Compares two rows by their pin state and explicit pin position.
 *
 * @param a - First row's personal pin.
 * @param b - Second row's personal pin.
 * @returns Sort order, zero when fallback ordering should be kept.
 */
export function pinOrder(a: Pin | undefined, b: Pin | undefined): number {
  if (a === undefined) return b === undefined ? 0 : 1;
  if (b === undefined) return -1;
  return (a.position ?? -1) - (b.position ?? -1);
}

type PinTarget = { kind: 'project'; id: string } | { kind: 'session'; session: SessionSummary };
type PinRequest = { pinned: boolean } | { order: ReorderPins };

const PIN_DRAG_TYPE = 'application/x-sidebar-pin';

/**
 * Pin state and accessible actions shared by sidebar project and session rows.
 *
 * @param target - The row identified by its project id or session summary.
 * @returns Pin state, available moves, drag handlers and any update error.
 */
export function usePinRow(target: PinTarget) {
  const cache = useQueryClient();
  const { data, key, organizationId, updating } = useSidebarPins();
  const { data: projects } = useProjects();
  const id = target.kind === 'project' ? target.id : target.session.id;
  const kind = target.kind;
  const projectId = target.kind === 'session' ? target.session.projectId : null;
  const pin = data?.pins.find((entry) => entry.kind === kind && entry.id === id);
  const scopeSessions = new Map(data?.sessions.map((session) => [session.id, session]));
  const projectIds = new Set(
    projects?.filter((project) => project.archivedAt === null).map((project) => project.id),
  );
  const groupPins =
    data?.pins.filter(
      (entry) =>
        entry.kind === kind &&
        (kind === 'project'
          ? projectIds.has(entry.id)
          : scopeSessions.get(entry.id)?.projectId === projectId),
    ) ?? [];
  const group =
    kind === 'project'
      ? orderSidebarProjects(
          projects?.filter(({ id }) => groupPins.some((entry) => entry.id === id)) ?? [],
          groupPins,
        ).map((project) => project.id)
      : groupPins
          .sort(
            (a, b) =>
              pinOrder(a, b) ||
              Date.parse(b.pinnedAt) - Date.parse(a.pinnedAt) ||
              Date.parse(scopeSessions.get(b.id)?.createdAt ?? '') -
                Date.parse(scopeSessions.get(a.id)?.createdAt ?? '') ||
              b.id.localeCompare(a.id),
          )
          .map((entry) => entry.id);
  const index = group.indexOf(id);
  const change = useMutation({
    mutationKey: key,
    mutationFn: (request: PinRequest) =>
      'order' in request
        ? reorderPins(organizationId, request.order)
        : setPin(organizationId, kind, id, request.pinned),
    onMutate: async (request) => {
      await cache.cancelQueries({ queryKey: key, exact: true });
      const previous = cache.getQueryData<SidebarPins>(key);
      if (previous === undefined) return previous;
      if ('order' in request) {
        const positions = new Map(
          request.order.ids.map((resource, position) => [resource, position]),
        );
        cache.setQueryData<SidebarPins>(key, {
          ...previous,
          pins: previous.pins.map((entry) => {
            const position = positions.get(entry.id);
            return entry.kind === kind && position !== undefined ? { ...entry, position } : entry;
          }),
        });
      } else {
        const pins = previous.pins.filter((entry) => entry.id !== id || entry.kind !== kind);
        const sessions =
          kind === 'session'
            ? previous.sessions.filter((session) => session.id !== id)
            : previous.sessions;
        if (request.pinned) {
          const pinnedAt = new Date().toISOString();
          pins.push({ kind, id, pinnedAt, position: null });
          if (target.kind === 'session') sessions.push({ ...target.session, pinnedAt });
        }
        cache.setQueryData<SidebarPins>(key, { pins, sessions });
      }
      return previous;
    },
    onError: (_error, _request, previous) => {
      if (previous !== undefined) cache.setQueryData(key, previous);
    },
    onSettled: async () => {
      await cache.invalidateQueries({ queryKey: key, exact: true });
    },
  });
  const submit = (request: PinRequest): void => {
    if (data !== undefined && cache.isMutating({ mutationKey: key, exact: true }) === 0) {
      change.mutate(request);
    }
  };
  const move = (from: number, to: number): void => {
    const moved = group[from];
    if (moved === undefined || to < 0 || to >= group.length || from === to) return;
    const ids = [...group];
    ids.splice(from, 1);
    ids.splice(to, 0, moved);
    submit({ order: kind === 'project' ? { kind, ids } : { kind, projectId, ids } });
  };
  const canDrag = index >= 0 && group.length > 1 && !updating;
  return {
    pinned: pin !== undefined,
    available: data !== undefined,
    updating,
    error: change.error,
    toggle: () => {
      submit({ pinned: pin === undefined });
    },
    canMoveUp: index > 0,
    canMoveDown: index >= 0 && index < group.length - 1,
    moveUp: () => {
      move(index, index - 1);
    },
    moveDown: () => {
      move(index, index + 1);
    },
    drag: {
      draggable: canDrag,
      onDragStart: (event: DragEvent) => {
        if (!canDrag) return;
        event.dataTransfer.setData(PIN_DRAG_TYPE, id);
        event.dataTransfer.effectAllowed = 'move';
        event.stopPropagation();
      },
      onDragOver: (event: DragEvent) => {
        if (canDrag && event.dataTransfer.types.includes(PIN_DRAG_TYPE)) event.preventDefault();
      },
      onDrop: (event: DragEvent) => {
        if (!canDrag || !event.dataTransfer.types.includes(PIN_DRAG_TYPE)) return;
        event.preventDefault();
        event.stopPropagation();
        move(group.indexOf(event.dataTransfer.getData(PIN_DRAG_TYPE)), index);
      },
    },
  };
}
