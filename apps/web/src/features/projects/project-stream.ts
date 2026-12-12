import {
  NO_PROJECT,
  PROJECT_SSE_EVENT_NAMES,
  ProjectSchema,
  ProjectSessionFrameSchema,
  ProjectSessionRemovedFrameSchema,
  ProjectSnapshotSchema,
  buildBoard,
  type Board,
  type BoardSessionSource,
  type Project,
  type ProjectScope,
  type ProjectSessionFrame,
  type ProjectSessionRemovedFrame,
  type ProjectSnapshot,
  type SessionSummary,
} from '@app/protocol';

/*
 * The project stream's state, as a pure fold of its frames
 * (docs/protocol.md "Project stream"): the first frame of every connection
 * is a `snapshot`, then `project`, `session` (upsert by id; an archived one
 * leaves the active list) and `session-removed` frames. Unit tested; the
 * connection itself lives in project-stream-hub.ts.
 */

/** A decoded and validated frame of the project stream. */
export type ProjectStreamFrame =
  | { type: 'snapshot'; data: ProjectSnapshot }
  | { type: 'project'; data: Project }
  | { type: 'session'; data: ProjectSessionFrame }
  | { type: 'session-removed'; data: ProjectSessionRemovedFrame };

/** What a scope's stream holds once its first snapshot arrived. */
export interface ProjectStreamData {
  /** The project, or null for the `none` scope. */
  project: Project | null;
  /** The scope's sessions that are not archived, newest first ({@link compareNewestFirst}). */
  sessions: readonly SessionSummary[];
  /** How many archived sessions the scope has (the "Archived sessions" count). */
  archivedSessionCount: number;
}

/**
 * State of a scope's connection: `connecting` before the first snapshot,
 * `live` once a snapshot arrived on the current connection, `reconnecting`
 * after an error (the last data stays shown until the next snapshot).
 */
export type ProjectStreamConnection = 'connecting' | 'live' | 'reconnecting';

/** Everything a subscriber of a scope's stream sees. */
export interface ProjectStreamState {
  /** Project id, or `none`. */
  scope: ProjectScope;
  /** Connection state. */
  connection: ProjectStreamConnection;
  /** Null until the first snapshot; then the latest data, kept while reconnecting. */
  data: ProjectStreamData | null;
  /** Connection errors since the last snapshot (0 when live). */
  failures: number;
}

/** SSE event names of the project stream, in the order they are handled. */
export const PROJECT_STREAM_EVENTS = [
  PROJECT_SSE_EVENT_NAMES.snapshot,
  PROJECT_SSE_EVENT_NAMES.project,
  PROJECT_SSE_EVENT_NAMES.session,
  PROJECT_SSE_EVENT_NAMES.sessionRemoved,
] as const;

/**
 * The state of a scope before its first snapshot.
 *
 * @param scope - Project id, or `none`.
 * @returns A `connecting` state without data.
 */
export function initialProjectStreamState(scope: ProjectScope): ProjectStreamState {
  return { scope, connection: 'connecting', data: null, failures: 0 };
}

/**
 * Decodes and validates a frame of the project stream.
 *
 * @param event - SSE event name (`snapshot`, `project`, `session`, `session-removed`).
 * @param text - The frame's data (JSON).
 * @returns The frame, or null when the name is unknown or the data does not
 *   match the protocol (the caller logs and skips it).
 */
export function parseProjectFrame(event: string, text: string): ProjectStreamFrame | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  switch (event) {
    case PROJECT_SSE_EVENT_NAMES.snapshot: {
      const parsed = ProjectSnapshotSchema.safeParse(raw);
      return parsed.success ? { type: 'snapshot', data: parsed.data } : null;
    }
    case PROJECT_SSE_EVENT_NAMES.project: {
      const parsed = ProjectSchema.safeParse(raw);
      return parsed.success ? { type: 'project', data: parsed.data } : null;
    }
    case PROJECT_SSE_EVENT_NAMES.session: {
      const parsed = ProjectSessionFrameSchema.safeParse(raw);
      return parsed.success ? { type: 'session', data: parsed.data } : null;
    }
    case PROJECT_SSE_EVENT_NAMES.sessionRemoved: {
      const parsed = ProjectSessionRemovedFrameSchema.safeParse(raw);
      return parsed.success ? { type: 'session-removed', data: parsed.data } : null;
    }
    default:
      return null;
  }
}

/**
 * Orders sessions newest first: by creation time, then id, so rows do not
 * jump while sessions work.
 *
 * @param a - A session.
 * @param b - Another session.
 * @returns A negative number when `a` comes first.
 */
export function compareNewestFirst(
  a: Pick<SessionSummary, 'createdAt' | 'id'>,
  b: Pick<SessionSummary, 'createdAt' | 'id'>,
): number {
  return Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id);
}

/**
 * Puts a session's latest state into an active-session list: replaces it by
 * id, drops it when it is archived, keeps the list newest first.
 *
 * @param list - Active sessions, newest first.
 * @param session - The session's latest state.
 * @returns A new list (the same one when nothing changes).
 */
export function upsertActiveSession(
  list: readonly SessionSummary[],
  session: SessionSummary,
): readonly SessionSummary[] {
  const rest = list.filter((entry) => entry.id !== session.id);
  if (session.archivedAt !== null) return rest.length === list.length ? list : rest;
  return [...rest, session].sort(compareNewestFirst);
}

/**
 * Removes a session from an active-session list.
 *
 * @param list - Active sessions.
 * @param sessionId - Session to remove.
 * @returns A new list (the same one when the session was not in it).
 */
export function removeActiveSession(
  list: readonly SessionSummary[],
  sessionId: string,
): readonly SessionSummary[] {
  const rest = list.filter((entry) => entry.id !== sessionId);
  return rest.length === list.length ? list : rest;
}

/**
 * Folds one frame into a scope's data.
 *
 * @remarks
 * The server sends a `snapshot` first on every connection, so other frames
 * before it are ignored. Every frame after it carries the archived count,
 * which replaces the held one.
 *
 * @param data - Data so far, or null before the first snapshot.
 * @param frame - The frame.
 * @returns The new data (a new object whenever something changed).
 */
export function applyProjectFrame(
  data: ProjectStreamData | null,
  frame: ProjectStreamFrame,
): ProjectStreamData | null {
  if (frame.type === 'snapshot') {
    return {
      project: frame.data.project,
      sessions: [...frame.data.sessions].sort(compareNewestFirst),
      archivedSessionCount: frame.data.archivedSessionCount,
    };
  }
  if (data === null) return null;
  switch (frame.type) {
    case 'project':
      return { ...data, project: frame.data };
    case 'session':
      return {
        ...data,
        sessions: upsertActiveSession(data.sessions, frame.data.session),
        archivedSessionCount: frame.data.archivedSessionCount,
      };
    case 'session-removed':
      return {
        ...data,
        sessions: removeActiveSession(data.sessions, frame.data.sessionId),
        archivedSessionCount: frame.data.archivedSessionCount,
      };
  }
}

/**
 * Applies the answer of a mutation (pin, archive, create) to a scope's data
 * before the stream echoes it, so the list reacts at once.
 *
 * @remarks
 * The archived count is left alone: the stream's next frame for that
 * session (at most a second later) carries the server's count.
 *
 * @param data - Data so far, or null before the first snapshot.
 * @param session - The session as the API returned it.
 * @returns The new data, or the same object when it does not apply.
 */
export function applyLocalSession(
  data: ProjectStreamData | null,
  session: SessionSummary,
): ProjectStreamData | null {
  if (data === null) return null;
  const sessions = upsertActiveSession(data.sessions, session);
  return sessions === data.sessions ? data : { ...data, sessions };
}

/**
 * Tells whether a mutation's answer is older than what the stream already
 * sent for that session, so applying it would undo a newer change (another
 * client archived the session while this client's pin was in flight).
 *
 * @param sessions - Active sessions held.
 * @param gone - Version (`updatedAt`, in ms) of the sessions the stream
 *   archived, `Infinity` for deleted ones.
 * @param session - The answer.
 * @returns True when the held row, or the archived or deleted record, is newer.
 */
export function isStaleAnswer(
  sessions: readonly SessionSummary[],
  gone: ReadonlyMap<string, number>,
  session: SessionSummary,
): boolean {
  const version = Date.parse(session.updatedAt);
  const held = sessions.find((entry) => entry.id === session.id);
  if (held !== undefined) return Date.parse(held.updatedAt) > version;
  const goneAt = gone.get(session.id);
  return goneAt !== undefined && goneAt >= version;
}

/**
 * The scope a session belongs to.
 *
 * @param session - The session's project.
 * @returns Its project id, or `none` for a project-less session.
 */
export function sessionScope(session: Pick<SessionSummary, 'projectId'>): ProjectScope {
  return session.projectId ?? NO_PROJECT;
}

/**
 * The input of `buildBoard` held by a project's stream: its active sessions
 * (archived sessions are never on the board).
 *
 * @param state - The project's stream state.
 * @returns The sessions, or an empty list before the first snapshot.
 */
export function boardInputOf(state: ProjectStreamState): readonly BoardSessionSource[] {
  return state.data?.sessions ?? [];
}

/**
 * Builds a project's board from its stream, the same way the server builds
 * `GET /api/projects/:id/board`.
 *
 * @param state - The project's stream state (scope: a project id).
 * @returns The board, or null for the `none` scope or before the first snapshot.
 */
export function projectBoardOf(state: ProjectStreamState): Board | null {
  if (state.scope === NO_PROJECT || state.data === null) return null;
  return buildBoard(state.scope, boardInputOf(state));
}
