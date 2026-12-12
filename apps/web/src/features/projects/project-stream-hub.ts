import type { Project, ProjectScope, SessionSummary } from '@app/protocol';
import { projectStreamPath } from './api';
import {
  PROJECT_STREAM_EVENTS,
  applyLocalSession,
  applyProjectFrame,
  initialProjectStreamState,
  isStaleAnswer,
  removeActiveSession,
  sessionScope,
  parseProjectFrame,
  type ProjectStreamFrame,
  type ProjectStreamState,
} from './project-stream';

/** Reconnection delays of a {@link ProjectStreamHub}. */
export interface ProjectStreamBackoff {
  /** Delay after the first error, in milliseconds. */
  initialMs: number;
  /** Longest delay, in milliseconds. */
  maxMs: number;
  /** Growth of the delay after each consecutive error. */
  factor: number;
  /** Random spread around the delay, as a fraction (0.2: ±20%). */
  jitter: number;
}

/** Defaults: 1 s, 2 s, 4 s … up to 30 s, ±20%. */
export const DEFAULT_PROJECT_STREAM_BACKOFF: ProjectStreamBackoff = {
  initialMs: 1000,
  maxMs: 30_000,
  factor: 2,
  jitter: 0.2,
};

/**
 * Time a connection stays open after its last subscriber left, in
 * milliseconds, so a route change that unmounts and remounts a subscriber
 * (or React's development double mount) keeps the same connection.
 */
export const PROJECT_STREAM_LINGER_MS = 1000;

/** Options of {@link ProjectStreamHub}. */
export interface ProjectStreamHubOptions {
  /** Opens a stream; `new EventSource(url)` by default. */
  open?: (url: string) => EventSource;
  /**
   * Called after each connection error, before the reconnection is
   * scheduled. The server ends the stream at logout and when the login
   * expires, so this is where the caller re-checks the login.
   */
  onError?: (scope: ProjectScope) => void;
  /**
   * Called when a frame changes a scope's archived session count (not on
   * the first snapshot), so the caller can refresh its archived list.
   */
  onArchivedCount?: (scope: ProjectScope, count: number) => void;
  /**
   * Called with the project of every snapshot and `project` frame, so the
   * caller can update its other copies of it (project list and detail).
   */
  onProject?: (project: Project) => void;
  /** Reconnection delays; {@link DEFAULT_PROJECT_STREAM_BACKOFF} by default. */
  backoff?: ProjectStreamBackoff;
  /** Time a connection outlives its last subscriber; {@link PROJECT_STREAM_LINGER_MS} by default. */
  lingerMs?: number;
  /** Random source of the jitter, in [0, 1); `Math.random` by default. */
  random?: () => number;
}

/** One followed scope. */
interface Entry {
  state: ProjectStreamState;
  listeners: Set<() => void>;
  source: EventSource | null;
  /** Version (`updatedAt` in ms) of the sessions the stream archived; `Infinity` once deleted. */
  gone: Map<string, number>;
  /** {@link ProjectStreamHub.mark} value of the scope's latest snapshot (0 before any). */
  snapshotMark: number;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
  lingerTimer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Computes the delay before the next connection attempt.
 *
 * @param failures - Consecutive errors so far (1 after the first).
 * @param backoff - Delays.
 * @param random - Random source in [0, 1).
 * @returns Milliseconds to wait.
 */
export function reconnectDelay(
  failures: number,
  backoff: ProjectStreamBackoff,
  random: () => number,
): number {
  const base = Math.min(backoff.maxMs, backoff.initialMs * backoff.factor ** (failures - 1));
  const spread = 1 + backoff.jitter * (2 * random() - 1);
  return Math.round(base * spread);
}

/**
 * Records the version of a session that leaves (archived) or rejoins the
 * active list, for {@link isStaleAnswer}.
 *
 * @param gone - Versions of the archived and deleted sessions.
 * @param session - The session's latest state.
 */
function noteVersion(gone: Map<string, number>, session: SessionSummary): void {
  if (session.archivedAt === null) gone.delete(session.id);
  else gone.set(session.id, Date.parse(session.updatedAt));
}

/**
 * Records what a frame says about archived and deleted sessions.
 *
 * @param gone - Versions of the archived and deleted sessions.
 * @param frame - The frame.
 */
function noteFrame(gone: Map<string, number>, frame: ProjectStreamFrame): void {
  if (frame.type === 'snapshot') {
    for (const session of frame.data.sessions) gone.delete(session.id);
  } else if (frame.type === 'session') {
    noteVersion(gone, frame.data.session);
  } else if (frame.type === 'session-removed') {
    gone.set(frame.data.sessionId, Infinity);
  }
}

/**
 * Keeps one project stream connection per scope, shared by every
 * subscriber, and folds its frames into a {@link ProjectStreamState}.
 *
 * @remarks
 * The first subscriber of a scope opens `GET /api/projects/:scope/stream`;
 * the connection closes {@link PROJECT_STREAM_LINGER_MS} after the last one
 * left. On an error the hub closes the `EventSource` (so the browser does
 * not retry at its own pace), keeps the last data, and reconnects with
 * exponential backoff and jitter; the server answers every connection with
 * a fresh `snapshot`, which resets the backoff. Mutation answers can be
 * applied ahead of the stream with {@link ProjectStreamHub.applySession}.
 * States are immutable: a new object on every change, so it suits
 * `useSyncExternalStore`.
 */
export class ProjectStreamHub {
  private readonly entries = new Map<ProjectScope, Entry>();
  private readonly idle = new Map<ProjectScope, ProjectStreamState>();
  /** Snapshots received so far, every scope included. */
  private snapshots = 0;
  private readonly open: (url: string) => EventSource;
  private readonly onError: (scope: ProjectScope) => void;
  private readonly onArchivedCount: (scope: ProjectScope, count: number) => void;
  private readonly onProject: (project: Project) => void;
  private readonly backoff: ProjectStreamBackoff;
  private readonly lingerMs: number;
  private readonly random: () => number;

  /**
   * Creates a hub; it opens nothing until a scope gets a subscriber.
   *
   * @param options - Stream factory, error callback, delays, random source.
   */
  constructor(options: ProjectStreamHubOptions = {}) {
    this.open = options.open ?? ((url) => new EventSource(url));
    this.onError = options.onError ?? (() => undefined);
    this.onArchivedCount = options.onArchivedCount ?? (() => undefined);
    this.onProject = options.onProject ?? (() => undefined);
    this.backoff = options.backoff ?? DEFAULT_PROJECT_STREAM_BACKOFF;
    this.lingerMs = options.lingerMs ?? PROJECT_STREAM_LINGER_MS;
    this.random = options.random ?? Math.random;
  }

  /**
   * Follows a scope: opens its stream if nobody follows it yet.
   *
   * @param scope - Project id, or `none`.
   * @param listener - Called after every state change of the scope.
   * @returns Stops following; the last one to stop closes the stream.
   */
  subscribe(scope: ProjectScope, listener: () => void): () => void {
    let entry = this.entries.get(scope);
    if (entry === undefined) {
      entry = {
        state: this.getState(scope),
        listeners: new Set(),
        source: null,
        gone: new Map(),
        snapshotMark: 0,
        retryTimer: undefined,
        lingerTimer: undefined,
      };
      this.entries.set(scope, entry);
      this.connect(scope, entry);
    }
    clearTimeout(entry.lingerTimer);
    entry.lingerTimer = undefined;
    entry.listeners.add(listener);
    const followed = entry;
    return () => {
      followed.listeners.delete(listener);
      if (followed.listeners.size > 0 || followed.lingerTimer !== undefined) return;
      followed.lingerTimer = setTimeout(() => {
        if (followed.listeners.size === 0) this.drop(scope, followed);
      }, this.lingerMs);
    };
  }

  /**
   * The current state of a scope.
   *
   * @param scope - Project id, or `none`.
   * @returns The state; the same object until it changes.
   */
  getState(scope: ProjectScope): ProjectStreamState {
    const entry = this.entries.get(scope);
    if (entry !== undefined) return entry.state;
    let state = this.idle.get(scope);
    if (state === undefined) {
      state = initialProjectStreamState(scope);
      this.idle.set(scope, state);
    }
    return state;
  }

  /**
   * Marks the start of a mutation, for {@link ProjectStreamHub.applySession}.
   *
   * @returns The number of snapshots received so far.
   */
  mark(): number {
    return this.snapshots;
  }

  /**
   * Applies a mutation's answer (pin, archive, title, create) to its scope,
   * ahead of the stream's own frame.
   *
   * @remarks
   * Ignored when the stream already sent something newer for that session
   * (another client archived it meanwhile), for a deleted session, and when
   * it would bring back a session that a snapshot newer than the mutation
   * left out: that snapshot knew of the change, and the server does not send
   * a row again to a client it believes left it out, so the stream decides
   * (it sends the session if it is active).
   *
   * @param session - The session as the API returned it.
   * @param since - {@link ProjectStreamHub.mark} when the mutation started;
   *   omitted, no snapshot check.
   */
  applySession(session: SessionSummary, since?: number): void {
    const entry = this.entries.get(sessionScope(session));
    const current = entry?.state.data;
    if (entry === undefined || current === null || current === undefined) return;
    if (isStaleAnswer(current.sessions, entry.gone, session)) return;
    const reinserts =
      session.archivedAt === null && !current.sessions.some((held) => held.id === session.id);
    if (reinserts && since !== undefined && entry.snapshotMark > since) return;
    noteVersion(entry.gone, session);
    const data = applyLocalSession(current, session);
    if (data !== current) this.update(entry, { ...entry.state, data });
  }

  /**
   * Removes a deleted session from its scope, ahead of the stream's own frame.
   *
   * @param scope - The session's scope.
   * @param sessionId - Session id.
   */
  removeSession(scope: ProjectScope, sessionId: string): void {
    const entry = this.entries.get(scope);
    const data = entry?.state.data;
    if (entry === undefined || data === null || data === undefined) return;
    entry.gone.set(sessionId, Infinity);
    const sessions = removeActiveSession(data.sessions, sessionId);
    if (sessions !== data.sessions)
      this.update(entry, { ...entry.state, data: { ...data, sessions } });
  }

  /** Closes every stream and forgets every scope (logout, tests). */
  close(): void {
    for (const [scope, entry] of [...this.entries]) this.drop(scope, entry);
  }

  /**
   * Opens a scope's stream and wires its frames.
   *
   * @param scope - Project id, or `none`.
   * @param entry - The scope's entry.
   */
  private connect(scope: ProjectScope, entry: Entry): void {
    entry.retryTimer = undefined;
    const source = this.open(projectStreamPath(scope));
    entry.source = source;
    for (const name of PROJECT_STREAM_EVENTS) {
      source.addEventListener(name, (message) => {
        if (entry.source !== source) return;
        const text = (message as MessageEvent<unknown>).data;
        const frame = typeof text === 'string' ? parseProjectFrame(name, text) : null;
        if (frame === null) {
          console.warn(`Ignoring an invalid ${name} frame of the project stream`, text);
          return;
        }
        const previous = entry.state.data;
        const data = applyProjectFrame(previous, frame);
        noteFrame(entry.gone, frame);
        const project = frame.type === 'snapshot' ? frame.data.project : null;
        if (frame.type === 'project') this.onProject(frame.data);
        else if (project !== null) this.onProject(project);
        if (frame.type === 'snapshot') {
          this.snapshots += 1;
          entry.snapshotMark = this.snapshots;
          this.update(entry, { ...entry.state, connection: 'live', data, failures: 0 });
        } else if (data !== entry.state.data) {
          this.update(entry, { ...entry.state, data });
        }
        if (previous !== null && data !== null) {
          if (data.archivedSessionCount !== previous.archivedSessionCount) {
            this.onArchivedCount(scope, data.archivedSessionCount);
          }
        }
      });
    }
    source.addEventListener('error', () => {
      if (entry.source !== source) return;
      source.close();
      entry.source = null;
      const failures = entry.state.failures + 1;
      this.update(entry, { ...entry.state, connection: 'reconnecting', failures });
      this.onError(scope);
      if (this.entries.get(scope) !== entry) return;
      entry.retryTimer = setTimeout(
        () => {
          // Nobody follows the scope any more (it lingers): do not reconnect for nobody.
          if (entry.listeners.size === 0) this.drop(scope, entry);
          else this.connect(scope, entry);
        },
        reconnectDelay(failures, this.backoff, this.random),
      );
    });
  }

  /**
   * Closes a scope's stream and forgets it.
   *
   * @param scope - Project id, or `none`.
   * @param entry - The scope's entry.
   */
  private drop(scope: ProjectScope, entry: Entry): void {
    if (this.entries.get(scope) !== entry) return;
    this.entries.delete(scope);
    entry.source?.close();
    entry.source = null;
    clearTimeout(entry.retryTimer);
    clearTimeout(entry.lingerTimer);
    this.idle.delete(scope);
    for (const listener of entry.listeners) listener();
  }

  /**
   * Replaces a scope's state and notifies its subscribers.
   *
   * @param entry - The scope's entry.
   * @param state - New state.
   */
  private update(entry: Entry, state: ProjectStreamState): void {
    entry.state = state;
    for (const listener of entry.listeners) listener();
  }
}
