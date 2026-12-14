import {
  type Project,
  PROJECT_SSE_EVENT_NAMES,
  PROJECT_STREAM_COALESCE_MS,
  type ProjectSessionFrame,
  type ProjectSessionRemovedFrame,
  type ProjectSnapshot,
  type SessionSummary,
} from '@app/protocol';

/** A project scope read in one database snapshot. */
export interface ScopeRead {
  /** The project, or null for the `none` scope. */
  project: Project | null;
  /** Sessions that are not archived, newest first (bounded, see `MAX_LISTED_SESSIONS`). */
  sessions: SessionSummary[];
  /** Exact archived count, and the ids of the newest archived sessions (bounded). */
  archived: { count: number; ids: string[] };
  /** The other sessions the stream asked for, as they are in the same snapshot. */
  others: SessionSummary[];
}

/**
 * Chooses the other sessions a scope read must include, from the active
 * and archived ids it just read.
 */
export type PickSessions = (
  active: ReadonlySet<string>,
  archived: readonly string[],
) => readonly string[];

/**
 * Where a project stream reads its data: always fresh from Postgres, each
 * read in one snapshot so its parts agree with each other.
 */
export interface ProjectStreamSource {
  /**
   * Reads the scope.
   *
   * @param pick - Chooses the other sessions to read with it.
   * @returns The read, or undefined when the project is gone or no longer
   *   the user's (the stream then ends).
   */
  readScope(pick: PickSessions): Promise<ScopeRead | undefined>;
  /**
   * Reads sessions of the scope by id (archived or not) and its archived count.
   *
   * @param ids - Session ids.
   * @returns The sessions that exist in the scope, and the count.
   */
  readSessions(
    ids: readonly string[],
  ): Promise<{ sessions: SessionSummary[]; archivedCount: number }>;
  /**
   * Checks the login session that opened the stream.
   *
   * @returns False after logout or expiry.
   */
  authorized(): Promise<boolean>;
}

/** Where a project stream writes: the HTTP response. */
export interface ProjectStreamSink {
  /**
   * Writes a chunk (the response keeps it even when its buffer is full).
   *
   * @param chunk - Text to send.
   * @returns False when the client reads too slowly: write nothing more until
   *   {@link ProjectStream.onDrain}.
   */
  write(chunk: string): boolean;
  /** Ends the response after the data already written. */
  end(): void;
  /** Aborts the response at once, dropping what is still queued. */
  destroy(): void;
}

/** Timings of a project stream, in milliseconds. */
export interface ProjectStreamTimings {
  /** Shortest interval between two `session` frames for one session. */
  coalesceMs: number;
  /** Interval of keep-alive comments. */
  heartbeatMs: number;
  /** Interval of the full re-read that recovers lost signals. */
  safetyPollMs: number;
  /** Interval of the login check while idle; a check still running at the next tick ends the stream. */
  authPollMs: number;
  /** Longest wait for a full response buffer to drain before the stream ends. */
  drainTimeoutMs: number;
}

/** Timings of production streams (the session stream's, and the protocol's coalescing). */
export const PROJECT_STREAM_TIMINGS: ProjectStreamTimings = {
  coalesceMs: PROJECT_STREAM_COALESCE_MS,
  heartbeatMs: 15_000,
  safetyPollMs: 30_000,
  authPollMs: 1_000,
  drainTimeoutMs: 30_000,
};

/** A session the client holds in its active list. */
interface HeldSession {
  /** Its JSON as last sent. */
  json: string;
  /** When its last `session` frame was written (-Infinity: only in the snapshot). */
  frameAt: number;
}

/**
 * One connection of `GET /api/projects/:scope/stream`.
 *
 * @remarks
 * The stream holds what the client holds, and nothing else: the JSON of
 * each active session it sent, the ids of the archived ones, the project.
 * Every frame comes from a fresh read: a signal (or the safety timer)
 * triggers a re-read, which is compared with that state, and only the
 * differences are sent. So a lost signal costs latency only.
 *
 * - `onProjectChanged` (creation, removal, metadata, project edits) and
 *   the safety timer re-read the whole scope.
 * - `onSessionChanged` (status and activity) re-reads one session the
 *   client holds; unknown ids are ignored (new sessions come with
 *   `project.changed`).
 * - A changed session waits until {@link ProjectStreamTimings.coalesceMs}
 *   after its last `session` frame, and is then read again, so the frame
 *   carries the last state.
 * - When the client reads too slowly, frames are skipped (the state keeps
 *   what was really written) until the response drains; a full re-read then
 *   sends what changed meanwhile. At most one frame beyond the response's
 *   buffer is held in memory. A response that does not drain within
 *   `drainTimeoutMs` ends the stream, as on the session stream.
 * - The active list is bounded (`MAX_LISTED_SESSIONS`). When newer
 *   sessions push a session the client holds out of it, the stream ends:
 *   the client reconnects and gets the bounded list in a new snapshot. So
 *   does an archived count that changed with no frame to carry it.
 * - The login session is checked before every write and once per
 *   `authPollMs`; the stream ends after logout or expiry, or when the
 *   check fails or stalls.
 */
export class ProjectStream {
  private readonly held = new Map<string, HeldSession>();
  private archivedIds = new Set<string>();
  /** The archived count the client last received (snapshot or frame). */
  private sentCount = 0;
  private projectJson: string | null = null;
  private snapshotSent = false;
  private fullDue = false;
  /** Sessions to re-read, with the earliest time their frame may be written. */
  private readonly due = new Map<string, number>();
  private pumping = false;
  private blocked = false;
  private closed = false;
  private authPending = false;
  private timer: NodeJS.Timeout | null = null;
  private drainTimer: NodeJS.Timeout | null = null;
  private readonly intervals: NodeJS.Timeout[] = [];

  /**
   * Prepares a stream; nothing is read or written before {@link start}.
   *
   * @param source - Fresh reads of the scope.
   * @param sink - The response.
   * @param options - Timings, error reporting and a callback run once when the stream ends.
   */
  constructor(
    private readonly source: ProjectStreamSource,
    private readonly sink: ProjectStreamSink,
    private readonly options: {
      timings?: ProjectStreamTimings;
      onError?: (error: unknown) => void;
      onClose?: () => void;
      idleAuthorized?: () => Promise<boolean>;
    } = {},
  ) {}

  private get timings(): ProjectStreamTimings {
    return this.options.timings ?? PROJECT_STREAM_TIMINGS;
  }

  /**
   * Sends the snapshot and starts the timers. Subscribe to the bus before
   * calling it: a signal received meanwhile triggers a re-read after the
   * snapshot.
   */
  async start(): Promise<void> {
    const { heartbeatMs, safetyPollMs, authPollMs } = this.timings;
    this.intervals.push(
      setInterval(() => {
        if (!this.blocked) this.write(': keep-alive\n\n');
      }, heartbeatMs),
      setInterval(() => {
        this.onProjectChanged();
      }, safetyPollMs),
      setInterval(() => {
        this.pollAuth();
      }, authPollMs),
    );
    await this.pump();
  }

  /** Re-reads the whole scope (a `project.changed` signal for this scope). */
  onProjectChanged(): void {
    this.fullDue = true;
    void this.pump();
  }

  /**
   * Re-reads one session the client holds (a `session.changed` signal).
   *
   * @param sessionId - The session that changed.
   */
  onSessionChanged(sessionId: string): void {
    if (!this.snapshotSent) {
      // The snapshot may have been read before this change.
      this.onProjectChanged();
      return;
    }
    if (this.held.has(sessionId)) this.markDue(sessionId);
  }

  /** The response drained: sends what was skipped meanwhile. */
  onDrain(): void {
    if (!this.blocked) return;
    this.blocked = false;
    if (this.drainTimer !== null) clearTimeout(this.drainTimer);
    this.drainTimer = null;
    this.onProjectChanged();
  }

  /**
   * Ends the stream and its timers; idempotent.
   *
   * @remarks
   * A response whose buffer is full is destroyed rather than ended: a
   * graceful end would wait behind the queued data, keeping the socket
   * (and the client's reconnection) hanging.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.drainTimer !== null) clearTimeout(this.drainTimer);
    for (const interval of this.intervals) clearInterval(interval);
    if (this.blocked) this.sink.destroy();
    else this.sink.end();
    this.options.onClose?.();
  }

  private markDue(sessionId: string): void {
    const frameAt = this.held.get(sessionId)?.frameAt ?? Number.NEGATIVE_INFINITY;
    const at = Math.max(Date.now(), frameAt + this.timings.coalesceMs);
    this.due.set(sessionId, Math.min(this.due.get(sessionId) ?? at, at));
    if (!this.pumping) this.arm();
  }

  /** Schedules the next re-read of due sessions. */
  private arm(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.closed || this.pumping || this.blocked || this.due.size === 0) return;
    const next = Math.min(...this.due.values());
    this.timer = setTimeout(
      () => {
        this.timer = null;
        void this.pump();
      },
      Math.max(0, next - Date.now()),
    );
  }

  /** Runs the pending re-reads one at a time until none is due. */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        if (this.closed) return;
        if (!this.snapshotSent) {
          this.fullDue = false;
          await this.sendSnapshot();
          continue;
        }
        if (this.blocked) return;
        if (this.fullDue) {
          this.fullDue = false;
          await this.refreshScope();
          continue;
        }
        const now = Date.now();
        const ready = [...this.due].filter(([, at]) => at <= now).map(([id]) => id);
        if (ready.length === 0) return;
        for (const id of ready) this.due.delete(id);
        await this.refreshSessions(ready);
      }
    } catch (error) {
      // The next signal or the safety timer tries again.
      this.options.onError?.(error);
    } finally {
      this.pumping = false;
      this.arm();
    }
  }

  private async sendSnapshot(): Promise<void> {
    const read = await this.source.readScope(() => []);
    if (read === undefined || !(await this.checkAuth())) {
      this.close();
      return;
    }
    const { project, sessions, archived } = read;
    const snapshot: ProjectSnapshot = { project, sessions, archivedSessionCount: archived.count };
    this.write(this.frame(PROJECT_SSE_EVENT_NAMES.snapshot, snapshot));
    for (const session of sessions) {
      this.held.set(session.id, {
        json: JSON.stringify(session),
        frameAt: Number.NEGATIVE_INFINITY,
      });
    }
    this.archivedIds = new Set(archived.ids);
    this.sentCount = archived.count;
    this.projectJson = JSON.stringify(project);
    this.snapshotSent = true;
  }

  /**
   * Sorts the ids of a scope read against what the client holds.
   *
   * @param active - Ids of the active sessions read.
   * @param archived - Ids of the archived sessions read.
   * @returns `moved`: held sessions that left the active list, and archived
   *   ones that left the archived list (archived, deleted, or past a list
   *   bound); `unseen`: archived sessions the client never saw (created and
   *   archived between two reads, or while it was behind).
   */
  private classify(
    active: ReadonlySet<string>,
    archived: readonly string[],
  ): { moved: string[]; unseen: string[] } {
    const archivedNow = new Set(archived);
    const moved = [...new Set([...this.held.keys(), ...this.archivedIds])].filter(
      (id) => !active.has(id) && !(archivedNow.has(id) && !this.held.has(id)),
    );
    const unseen = archived.filter((id) => !this.held.has(id) && !this.archivedIds.has(id));
    return { moved, unseen };
  }

  /** Compares a full read of the scope with what the client holds. */
  private async refreshScope(): Promise<void> {
    const read = await this.source.readScope((active, archived) => {
      const { moved, unseen } = this.classify(active, archived);
      return [...moved, ...unseen];
    });
    if (read === undefined) {
      this.close();
      return;
    }
    const { project, sessions, archived } = read;
    const { moved, unseen } = this.classify(
      new Set(sessions.map((session) => session.id)),
      archived.ids,
    );
    const found = new Map(read.others.map((session) => [session.id, session]));
    // A held session still active but past the list bound (newer sessions
    // pushed it out): the stream could no longer follow the client's copy.
    // Ending it makes the client reconnect to the bounded list.
    if (moved.some((id) => this.held.has(id) && found.get(id)?.archivedAt === null)) {
      this.close();
      return;
    }
    if (!(await this.checkAuth())) return;
    const projectJson = JSON.stringify(project);
    if (project !== null && projectJson !== this.projectJson) {
      if (this.writeFrame(PROJECT_SSE_EVENT_NAMES.project, project)) this.projectJson = projectJson;
    }
    const now = Date.now();
    for (const id of moved) {
      const session = found.get(id);
      if (session === undefined) this.removed(id, archived.count);
      else if (!this.held.has(id)) {
        // Known archived, now past the archived ids bound (or unarchived
        // past the list bound): the client holds no row for it.
        this.archivedIds.delete(id);
      } else this.offer(session, archived.count, now);
    }
    for (const id of unseen) {
      const session = found.get(id);
      if (session?.archivedAt != null) this.offer(session, archived.count, now);
    }
    for (const session of sessions) this.offer(session, archived.count, now);
    // A count change no frame carried (an archived session unarchived but
    // left out of the bounded list, or deleted past the archived ids
    // bound): the client reconnects and gets it in a new snapshot. Not
    // while frames wait (the client is behind, or a frame is coalesced):
    // they carry the count when they are written.
    if (archived.count !== this.sentCount && !this.blocked && this.due.size === 0) this.close();
  }

  /**
   * Re-reads sessions the client holds after their signals.
   *
   * @param ids - The sessions.
   */
  private async refreshSessions(ids: readonly string[]): Promise<void> {
    const { sessions, archivedCount: count } = await this.source.readSessions(ids);
    if (!(await this.checkAuth())) return;
    const found = new Map(sessions.map((session) => [session.id, session]));
    const now = Date.now();
    for (const id of ids) {
      const session = found.get(id);
      if (session === undefined) this.removed(id, count);
      else this.offer(session, count, now);
    }
  }

  /**
   * Sends a session that changed (or was archived), unless it was sent less
   * than `coalesceMs` ago: it is then read again when the interval ends.
   *
   * @param session - Its fresh read.
   * @param archivedSessionCount - The scope's archived count, read with it.
   * @param now - Time of the read.
   */
  private offer(session: SessionSummary, archivedSessionCount: number, now: number): void {
    const held = this.held.get(session.id);
    const archived = session.archivedAt !== null;
    if (archived && held === undefined) {
      // Known as archived already, or never seen: then it is sent once, so
      // the client gets the new archived count.
      if (this.archivedIds.has(session.id)) return;
      const frame: ProjectSessionFrame = { session, archivedSessionCount };
      if (this.writeFrame(PROJECT_SSE_EVENT_NAMES.session, frame)) {
        this.archivedIds.add(session.id);
        this.sentCount = archivedSessionCount;
      }
      return;
    }
    const json = JSON.stringify(session);
    if (!archived && held?.json === json) return;
    if (held !== undefined && now < held.frameAt + this.timings.coalesceMs) {
      this.markDue(session.id);
      return;
    }
    const frame: ProjectSessionFrame = { session, archivedSessionCount };
    if (!this.writeFrame(PROJECT_SSE_EVENT_NAMES.session, frame)) return;
    this.sentCount = archivedSessionCount;
    if (archived) {
      this.held.delete(session.id);
      this.archivedIds.add(session.id);
    } else {
      this.held.set(session.id, { json, frameAt: now });
      this.archivedIds.delete(session.id);
    }
  }

  /**
   * Tells the client a session it knew of (active or archived) was deleted.
   *
   * @param sessionId - The deleted session.
   * @param archivedSessionCount - The scope's archived count after the deletion.
   */
  private removed(sessionId: string, archivedSessionCount: number): void {
    if (!this.held.has(sessionId) && !this.archivedIds.has(sessionId)) return;
    const frame: ProjectSessionRemovedFrame = { sessionId, archivedSessionCount };
    if (!this.writeFrame(PROJECT_SSE_EVENT_NAMES.sessionRemoved, frame)) return;
    this.sentCount = archivedSessionCount;
    this.held.delete(sessionId);
    this.archivedIds.delete(sessionId);
    this.due.delete(sessionId);
  }

  private async checkAuth(idle = false): Promise<boolean> {
    if (this.closed) return false;
    let ok = false;
    try {
      ok = await (idle && this.options.idleAuthorized !== undefined
        ? this.options.idleAuthorized()
        : this.source.authorized());
    } catch (error) {
      this.options.onError?.(error);
    }
    if (!ok) this.close();
    return ok && !this.closed;
  }

  private pollAuth(): void {
    if (this.authPending) {
      // The previous check stalled: fail closed.
      this.close();
      return;
    }
    this.authPending = true;
    void this.checkAuth(true).finally(() => {
      this.authPending = false;
    });
  }

  private frame(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  /**
   * Writes a data frame unless the client is behind.
   *
   * @param event - SSE event name.
   * @param data - Frame data, sent as JSON.
   * @returns True when written (the client will have it).
   */
  private writeFrame(event: string, data: unknown): boolean {
    if (this.closed || this.blocked) return false;
    this.write(this.frame(event, data));
    return true;
  }

  private write(chunk: string): void {
    if (this.closed) return;
    if (this.sink.write(chunk) || this.blocked) return;
    this.blocked = true;
    // A reader that never drains (gone, or stalled) is let go; it gets a new
    // snapshot when it reconnects.
    this.drainTimer = setTimeout(() => {
      this.close();
    }, this.timings.drainTimeoutMs);
  }
}
