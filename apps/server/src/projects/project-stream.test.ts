import {
  type Project,
  ProjectSessionFrameSchema,
  ProjectSessionRemovedFrameSchema,
  ProjectSettingsSchema,
  ProjectSnapshotSchema,
  SESSION_AUTOMATION_OFF,
  type SessionSummary,
} from '@app/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type PickSessions,
  ProjectStream,
  type ProjectStreamSink,
  type ProjectStreamSource,
  type ProjectStreamTimings,
  type ScopeRead,
} from './project-stream.js';

const TIMINGS: ProjectStreamTimings = {
  coalesceMs: 1000,
  heartbeatMs: 15_000,
  safetyPollMs: 10_000,
  authPollMs: 1000,
  drainTimeoutMs: 30_000,
};

const PROJECT_ID = '00000000-0000-4000-8000-0000000000aa';

function project(name = 'demo'): Project {
  return {
    id: PROJECT_ID,
    name,
    repoUrl: 'https://example.com/repo.git',
    defaultBranch: 'main',
    defaultBranchAuto: false,
    branchPrefix: 'orch',
    color: '#7b61ff',
    initial: 'd',
    settings: ProjectSettingsSchema.parse({}),
    createdAt: '2026-12-10T22:00:00.000Z',
    updatedAt: '2026-12-10T22:00:00.000Z',
    archivedAt: null,
  };
}

let counter = 0;
function session(overrides: Partial<SessionSummary> = {}): SessionSummary {
  counter++;
  return {
    id: `00000000-0000-4000-8000-${counter.toString().padStart(12, '0')}`,
    name: `s${counter.toString()}`,
    status: 'ready',
    driver: 'fake',
    repoUrl: null,
    sandboxId: null,
    lastSeq: 1,
    createdAt: new Date(Date.UTC(2026, 11, 10, 22, 0, counter)).toISOString(),
    updatedAt: '2026-12-10T22:00:00.000Z',
    projectId: PROJECT_ID,
    role: 'worker',
    title: null,
    branch: null,
    parentSessionId: null,
    pinnedAt: null,
    archivedAt: null,
    model: null,
    effort: null,
    approvalMode: 'approve_for_me',
    activity: 'idle',
    lastActivityAt: '2026-12-10T22:00:00.000Z',
    pullRequest: null,
    automation: { ...SESSION_AUTOMATION_OFF },
    ...overrides,
  };
}

/** An in-memory scope standing in for Postgres. */
class FakeScope implements ProjectStreamSource {
  projectValue: Project | null | undefined = project();
  readonly rows = new Map<string, SessionSummary>();
  allowed = true;
  authCheck: Promise<boolean> | null = null;
  /** Bound of the active list, as `MAX_LISTED_SESSIONS` in Postgres. */
  limit = Number.POSITIVE_INFINITY;
  reads = 0;

  put(row: SessionSummary): SessionSummary {
    this.rows.set(row.id, row);
    return row;
  }

  change(id: string, changes: Partial<SessionSummary>): void {
    const row = this.rows.get(id);
    if (row === undefined) throw new Error(`no row ${id}`);
    this.rows.set(id, { ...row, ...changes });
  }

  readScope(pick: PickSessions): Promise<ScopeRead | undefined> {
    this.reads++;
    const rows = [...this.rows.values()];
    const sessions = rows
      .filter((row) => row.archivedAt === null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, this.limit);
    const archived = rows.filter((row) => row.archivedAt !== null);
    const ids = pick(
      new Set(sessions.map((row) => row.id)),
      archived.map((row) => row.id),
    );
    if (this.projectValue === undefined) return Promise.resolve(undefined);
    return Promise.resolve({
      project: this.projectValue,
      sessions,
      archived: { count: archived.length, ids: archived.map((row) => row.id) },
      others: ids.flatMap((id) => this.rows.get(id) ?? []),
    });
  }

  readSessions(
    ids: readonly string[],
  ): Promise<{ sessions: SessionSummary[]; archivedCount: number }> {
    this.reads++;
    return Promise.resolve({
      sessions: ids.flatMap((id) => this.rows.get(id) ?? []),
      archivedCount: [...this.rows.values()].filter((row) => row.archivedAt !== null).length,
    });
  }

  authorized(): Promise<boolean> {
    return this.authCheck ?? Promise.resolve(this.allowed);
  }
}

/** Collects what the stream writes; `full` simulates a slow client. */
class FakeSink implements ProjectStreamSink {
  readonly chunks: string[] = [];
  full = false;
  ended = false;
  destroyed = false;

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return !this.full;
  }

  end(): void {
    this.ended = true;
  }

  destroy(): void {
    this.destroyed = true;
  }

  frames(event?: string): { event: string; data: unknown }[] {
    return this.chunks
      .filter((chunk) => chunk.startsWith('event: '))
      .map((chunk) => {
        const [head = '', body = ''] = chunk.split('\n');
        return { event: head.slice(7), data: JSON.parse(body.slice(6)) as unknown };
      })
      .filter((frame) => event === undefined || frame.event === event);
  }

  sessionFrames(id?: string): { session: SessionSummary; archivedSessionCount: number }[] {
    return this.frames('session')
      .map((frame) => ProjectSessionFrameSchema.parse(frame.data))
      .filter((frame) => id === undefined || frame.session.id === id);
  }
}

/** Lets the fake reads (resolved promises) and the stream's pump run. */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

let scope: FakeScope;
let sink: FakeSink;
let stream: ProjectStream;
let closed: number;
let errors: unknown[];

async function open(): Promise<void> {
  closed = 0;
  errors = [];
  stream = new ProjectStream(scope, sink, {
    timings: TIMINGS,
    onError: (error) => errors.push(error),
    onClose: () => {
      closed++;
    },
  });
  await stream.start();
}

beforeEach(() => {
  vi.useFakeTimers();
  scope = new FakeScope();
  sink = new FakeSink();
});

afterEach(() => {
  stream.close();
  vi.useRealTimers();
});

describe('ProjectStream', () => {
  it('starts with a snapshot of the active sessions, newest first, and the archived count', async () => {
    const older = scope.put(session());
    const newer = scope.put(session());
    scope.put(session({ archivedAt: '2026-12-10T23:00:00.000Z' }));
    await open();
    const [first, ...rest] = sink.frames();
    expect(first?.event).toBe('snapshot');
    const snapshot = ProjectSnapshotSchema.parse(first?.data);
    expect(snapshot.project?.id).toBe(PROJECT_ID);
    expect(snapshot.sessions.map((s) => s.id)).toEqual([newer.id, older.id]);
    expect(snapshot.archivedSessionCount).toBe(1);
    expect(rest).toEqual([]);
  });

  it('sends a created session and only what changed on a project signal', async () => {
    const kept = scope.put(session());
    await open();
    const created = scope.put(session());
    stream.onProjectChanged();
    await settle();
    expect(sink.sessionFrames().map((f) => f.session.id)).toEqual([created.id]);
    expect(sink.sessionFrames(kept.id)).toEqual([]);
  });

  it('re-reads a held session on its signal and ignores unknown sessions', async () => {
    const held = scope.put(session());
    await open();
    scope.change(held.id, { activity: 'working', status: 'running' });
    stream.onSessionChanged(held.id);
    await settle();
    expect(sink.sessionFrames(held.id).map((f) => f.session.activity)).toEqual(['working']);
    const readsBefore = scope.reads;
    stream.onSessionChanged('00000000-0000-4000-8000-ffffffffffff');
    await settle();
    expect(scope.reads).toBe(readsBefore);
  });

  it('sends at most one frame per session per interval, with the last state', async () => {
    const busy = scope.put(session());
    await open();
    scope.change(busy.id, { lastSeq: 2 });
    stream.onSessionChanged(busy.id);
    await settle();
    expect(sink.sessionFrames(busy.id)).toHaveLength(1);
    for (const seq of [3, 4, 5]) {
      await vi.advanceTimersByTimeAsync(100);
      scope.change(busy.id, { lastSeq: seq });
      stream.onSessionChanged(busy.id);
      await settle();
    }
    expect(sink.sessionFrames(busy.id)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(700);
    expect(sink.sessionFrames(busy.id).map((f) => f.session.lastSeq)).toEqual([2, 5]);
    // A full re-read inside the next interval waits too.
    scope.change(busy.id, { lastSeq: 6 });
    stream.onProjectChanged();
    await settle();
    expect(sink.sessionFrames(busy.id)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sink.sessionFrames(busy.id).map((f) => f.session.lastSeq)).toEqual([2, 5, 6]);
  });

  it('reports an archived session once, then its deletion, with the counts', async () => {
    const doomed = scope.put(session());
    await open();
    scope.change(doomed.id, { archivedAt: '2026-12-10T23:00:00.000Z' });
    stream.onProjectChanged();
    await settle();
    expect(sink.sessionFrames(doomed.id)).toMatchObject([
      { session: { archivedAt: '2026-12-10T23:00:00.000Z' }, archivedSessionCount: 1 },
    ]);
    stream.onProjectChanged();
    await settle();
    expect(sink.sessionFrames(doomed.id)).toHaveLength(1);
    scope.rows.delete(doomed.id);
    stream.onProjectChanged();
    await settle();
    expect(
      sink.frames('session-removed').map((f) => ProjectSessionRemovedFrameSchema.parse(f.data)),
    ).toEqual([{ sessionId: doomed.id, archivedSessionCount: 0 }]);
  });

  it('reports the deletion of a session archived before the stream opened', async () => {
    const old = scope.put(session({ archivedAt: '2026-12-09T23:00:00.000Z' }));
    await open();
    scope.rows.delete(old.id);
    stream.onProjectChanged();
    await settle();
    expect(sink.frames('session-removed').map((f) => f.data)).toEqual([
      { sessionId: old.id, archivedSessionCount: 0 },
    ]);
  });

  it('reports a session created and archived between two reads', async () => {
    await open();
    const brief = scope.put(session({ archivedAt: '2026-12-10T23:00:00.000Z' }));
    stream.onProjectChanged();
    await settle();
    expect(sink.sessionFrames(brief.id)).toMatchObject([
      { session: { archivedAt: '2026-12-10T23:00:00.000Z' }, archivedSessionCount: 1 },
    ]);
    stream.onProjectChanged();
    await settle();
    expect(sink.sessionFrames(brief.id)).toHaveLength(1);
    scope.rows.delete(brief.id);
    stream.onProjectChanged();
    await settle();
    expect(sink.frames('session-removed').map((f) => f.data)).toEqual([
      { sessionId: brief.id, archivedSessionCount: 0 },
    ]);
  });

  it('reports a session created and archived while the client is behind', async () => {
    const busy = scope.put(session());
    await open();
    sink.full = true;
    scope.change(busy.id, { lastSeq: 2 });
    stream.onProjectChanged();
    await settle();
    const brief = scope.put(session({ archivedAt: '2026-12-10T23:00:00.000Z' }));
    stream.onProjectChanged();
    await settle();
    expect(sink.sessionFrames(brief.id)).toEqual([]);
    sink.full = false;
    stream.onDrain();
    await settle();
    expect(sink.sessionFrames(brief.id)).toMatchObject([
      { session: { id: brief.id }, archivedSessionCount: 1 },
    ]);
  });

  it('ends the stream when a held session falls out of the list bound', async () => {
    scope.limit = 2;
    scope.put(session());
    scope.put(session());
    await open();
    scope.put(session());
    stream.onProjectChanged();
    await settle();
    // The client reconnects and gets the bounded list in a new snapshot.
    expect(sink.ended).toBe(true);
    expect(closed).toBe(1);
  });

  it('reconnects when the archived count changes with no session frame to carry it', async () => {
    scope.limit = 2;
    const old = scope.put(session({ archivedAt: '2026-12-09T23:00:00.000Z' }));
    scope.put(session());
    scope.put(session());
    await open();
    // Unarchived, but older than the two active sessions: it stays out of the list.
    scope.change(old.id, { archivedAt: null });
    stream.onProjectChanged();
    await settle();
    expect(sink.sessionFrames()).toEqual([]);
    expect(sink.ended).toBe(true);
  });

  it('waits for a coalesced frame to carry a new archived count', async () => {
    const busy = scope.put(session());
    await open();
    scope.change(busy.id, { lastSeq: 2 });
    stream.onSessionChanged(busy.id);
    await settle();
    scope.change(busy.id, { archivedAt: '2026-12-10T23:00:00.000Z' });
    stream.onProjectChanged();
    await settle();
    expect(sink.ended).toBe(false);
    await vi.advanceTimersByTimeAsync(TIMINGS.coalesceMs);
    expect(sink.sessionFrames(busy.id).at(-1)).toMatchObject({
      session: { archivedAt: '2026-12-10T23:00:00.000Z' },
      archivedSessionCount: 1,
    });
    expect(sink.ended).toBe(false);
  });

  it('sends an unarchived session back as an upsert', async () => {
    const back = scope.put(session({ archivedAt: '2026-12-09T23:00:00.000Z' }));
    await open();
    scope.change(back.id, { archivedAt: null });
    stream.onProjectChanged();
    await settle();
    expect(sink.sessionFrames(back.id)).toMatchObject([
      { session: { archivedAt: null }, archivedSessionCount: 0 },
    ]);
  });

  it('reports a deleted active session found by its own signal', async () => {
    const gone = scope.put(session());
    await open();
    scope.rows.delete(gone.id);
    stream.onSessionChanged(gone.id);
    await settle();
    expect(sink.frames('session-removed').map((f) => f.data)).toEqual([
      { sessionId: gone.id, archivedSessionCount: 0 },
    ]);
  });

  it('recovers a missed signal with the safety re-read', async () => {
    const quiet = scope.put(session());
    await open();
    scope.change(quiet.id, { title: 'Renamed' });
    await vi.advanceTimersByTimeAsync(TIMINGS.safetyPollMs - 100);
    expect(sink.sessionFrames(quiet.id)).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(sink.sessionFrames(quiet.id).map((f) => f.session.title)).toEqual(['Renamed']);
  });

  it('re-reads after a session signal that arrives before the snapshot is written', async () => {
    const racing = scope.put(session());
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const readScope = scope.readScope.bind(scope);
    let first = true;
    scope.readScope = async (pick) => {
      const read = await readScope(pick);
      if (first) {
        first = false;
        await gate;
      }
      return read;
    };
    const opening = open();
    await settle();
    scope.change(racing.id, { activity: 'working' });
    stream.onSessionChanged(racing.id);
    release();
    await opening;
    await settle();
    expect(sink.sessionFrames(racing.id).map((f) => f.session.activity)).toEqual(['working']);
  });

  it('sends a changed project', async () => {
    await open();
    scope.projectValue = { ...project('renamed'), updatedAt: '2026-12-11T00:00:00.000Z' };
    stream.onProjectChanged();
    await settle();
    stream.onProjectChanged();
    await settle();
    expect(sink.frames('project').map((f) => (f.data as Project).name)).toEqual(['renamed']);
  });

  it('skips frames while the client is behind, then sends the latest state after drain', async () => {
    const slow = scope.put(session());
    const other = scope.put(session());
    await open();
    sink.full = true;
    scope.change(slow.id, { lastSeq: 2 });
    scope.change(other.id, { lastSeq: 2 });
    stream.onProjectChanged();
    await settle();
    // The first frame filled the buffer; the second was not written.
    expect(sink.sessionFrames()).toHaveLength(1);
    scope.change(slow.id, { lastSeq: 3 });
    scope.change(other.id, { lastSeq: 3 });
    stream.onProjectChanged();
    await vi.advanceTimersByTimeAsync(TIMINGS.heartbeatMs);
    expect(sink.sessionFrames()).toHaveLength(1);
    expect(sink.chunks.filter((chunk) => chunk.startsWith(':'))).toEqual([]);
    sink.full = false;
    stream.onDrain();
    await settle();
    await vi.advanceTimersByTimeAsync(TIMINGS.coalesceMs);
    const last = new Map(sink.sessionFrames().map((f) => [f.session.id, f.session.lastSeq]));
    expect(last).toEqual(
      new Map([
        [slow.id, 3],
        [other.id, 3],
      ]),
    );
  });

  it('ends when the client does not drain before the deadline', async () => {
    const stuck = scope.put(session());
    await open();
    sink.full = true;
    scope.change(stuck.id, { lastSeq: 2 });
    stream.onSessionChanged(stuck.id);
    await settle();
    await vi.advanceTimersByTimeAsync(TIMINGS.drainTimeoutMs - 100);
    expect(sink.ended).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    // Destroyed, not ended: a graceful end would queue behind the stuck writes.
    expect(sink.destroyed).toBe(true);
    expect(sink.ended).toBe(false);
    expect(closed).toBe(1);
  });

  it('keeps a client that drains before the deadline', async () => {
    const slow = scope.put(session());
    await open();
    sink.full = true;
    scope.change(slow.id, { lastSeq: 2 });
    stream.onSessionChanged(slow.id);
    await settle();
    await vi.advanceTimersByTimeAsync(TIMINGS.drainTimeoutMs - 100);
    sink.full = false;
    stream.onDrain();
    await vi.advanceTimersByTimeAsync(TIMINGS.drainTimeoutMs);
    expect(sink.ended).toBe(false);
  });

  it('writes keep-alive comments', async () => {
    await open();
    await vi.advanceTimersByTimeAsync(TIMINGS.heartbeatMs);
    expect(sink.chunks).toContain(': keep-alive\n\n');
  });

  it('ends after logout or expiry', async () => {
    await open();
    scope.allowed = false;
    await vi.advanceTimersByTimeAsync(TIMINGS.authPollMs);
    expect(sink.ended).toBe(true);
    expect(closed).toBe(1);
  });

  it('ends when a login check stalls', async () => {
    await open();
    scope.authCheck = new Promise(() => undefined);
    await vi.advanceTimersByTimeAsync(TIMINGS.authPollMs * 2);
    expect(sink.ended).toBe(true);
  });

  it('checks the login before writing data', async () => {
    const changed = scope.put(session());
    await open();
    scope.allowed = false;
    scope.change(changed.id, { title: 'secret' });
    stream.onProjectChanged();
    await settle();
    expect(sink.sessionFrames()).toEqual([]);
    expect(sink.ended).toBe(true);
  });

  it('ends when the project is gone', async () => {
    await open();
    scope.projectValue = undefined;
    stream.onProjectChanged();
    await settle();
    expect(sink.ended).toBe(true);
  });

  it('retries after a failed read', async () => {
    const flaky = scope.put(session());
    await open();
    const readSessions = scope.readSessions.bind(scope);
    scope.readSessions = () => Promise.reject(new Error('database down'));
    scope.change(flaky.id, { title: 'later' });
    stream.onSessionChanged(flaky.id);
    await settle();
    expect(errors).toHaveLength(1);
    scope.readSessions = readSessions;
    await vi.advanceTimersByTimeAsync(TIMINGS.safetyPollMs);
    expect(sink.sessionFrames(flaky.id).map((f) => f.session.title)).toEqual(['later']);
  });
});
