import { NO_PROJECT, SessionSummarySchema, type SessionSummary } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import {
  FIXTURE_NOW,
  board,
  project,
  projectRecord,
  projectSnapshot,
  workerBySlug,
} from '../../../test/fixtures/v2';
import {
  applyLocalSession,
  applyProjectFrame,
  boardInputOf,
  initialProjectStreamState,
  parseProjectFrame,
  projectBoardOf,
  sessionScope,
  upsertActiveSession,
  type ProjectStreamData,
  type ProjectStreamFrame,
} from './project-stream';

/** The cctf-2 snapshot frame of the fixtures. */
function snapshotFrame(): ProjectStreamFrame {
  const snapshot = projectSnapshot(project.id);
  if (snapshot === undefined) throw new Error('No cctf-2 snapshot');
  return { type: 'snapshot', data: snapshot };
}

/** The cctf-2 data after its snapshot. */
function loaded(): ProjectStreamData {
  const data = applyProjectFrame(null, snapshotFrame());
  if (data === null) throw new Error('The snapshot gave no data');
  return data;
}

/**
 * A copy of a fixture session with some fields changed.
 *
 * @param slug - Fixture slug.
 * @param changes - Fields to change.
 * @returns The session, parsed.
 */
function changed(slug: string, changes: Partial<SessionSummary>): SessionSummary {
  return SessionSummarySchema.parse({ ...workerBySlug(slug).summary, ...changes });
}

/** Ids of the data's sessions, in order. */
function ids(data: ProjectStreamData | null): string[] {
  return data?.sessions.map((session) => session.id) ?? [];
}

describe('parseProjectFrame', () => {
  it('validates each frame with its protocol schema', () => {
    const snapshot = projectSnapshot(project.id);
    expect(parseProjectFrame('snapshot', JSON.stringify(snapshot))).toEqual({
      type: 'snapshot',
      data: snapshot,
    });
    expect(parseProjectFrame('project', JSON.stringify(projectRecord()))?.type).toBe('project');
    const session = workerBySlug('elf-run').summary;
    expect(
      parseProjectFrame('session', JSON.stringify({ session, archivedSessionCount: 2 })),
    ).toEqual({ type: 'session', data: { session, archivedSessionCount: 2 } });
    expect(
      parseProjectFrame(
        'session-removed',
        JSON.stringify({ sessionId: session.id, archivedSessionCount: 0 }),
      )?.type,
    ).toBe('session-removed');
  });

  it('returns null for unknown names, bad JSON and data off the protocol', () => {
    expect(parseProjectFrame('status', '{}')).toBeNull();
    expect(parseProjectFrame('snapshot', '{not json')).toBeNull();
    expect(parseProjectFrame('session', JSON.stringify({ session: {} }))).toBeNull();
    expect(
      parseProjectFrame(
        'session-removed',
        JSON.stringify({ sessionId: 'x', archivedSessionCount: 0 }),
      ),
    ).toBeNull();
  });
});

describe('applyProjectFrame', () => {
  it('takes the snapshot, newest first, with its project and archived count', () => {
    const data = loaded();
    expect(data.project).toEqual(projectRecord());
    expect(data.archivedSessionCount).toBe(1);
    expect(ids(data)[0]).toBe(workerBySlug('sleigh-bus').summary.id);
    expect(ids(data).at(-1)).toBe(workerBySlug('elf-run').summary.id);
  });

  it('ignores frames that come before the snapshot', () => {
    const frame: ProjectStreamFrame = {
      type: 'session',
      data: { session: workerBySlug('elf-run').summary, archivedSessionCount: 0 },
    };
    expect(applyProjectFrame(null, frame)).toBeNull();
  });

  it('upserts a session frame by id and keeps the order', () => {
    const data = loaded();
    const working = changed('star-trails', { activity: 'working', status: 'running' });
    const next = applyProjectFrame(data, {
      type: 'session',
      data: { session: working, archivedSessionCount: 1 },
    });
    expect(ids(next)).toEqual(ids(data));
    expect(next?.sessions.find((s) => s.id === working.id)?.activity).toBe('working');

    // A new session goes first (newest).
    const created = SessionSummarySchema.parse({
      ...workerBySlug('elf-run').summary,
      id: '00000002-0000-4000-8000-0000000000aa',
      createdAt: FIXTURE_NOW,
    });
    const added = applyProjectFrame(next, {
      type: 'session',
      data: { session: created, archivedSessionCount: 1 },
    });
    expect(ids(added)[0]).toBe(created.id);
    expect(added?.sessions).toHaveLength(data.sessions.length + 1);
  });

  it('drops an archived session from the active list and takes the new count', () => {
    const data = loaded();
    const archived = changed('elf-run', { archivedAt: FIXTURE_NOW });
    const next = applyProjectFrame(data, {
      type: 'session',
      data: { session: archived, archivedSessionCount: 2 },
    });
    expect(ids(next)).not.toContain(archived.id);
    expect(next?.archivedSessionCount).toBe(2);
  });

  it('removes a deleted session and takes the new count', () => {
    const data = loaded();
    const id = workerBySlug('speed-trap').summary.id;
    const next = applyProjectFrame(data, {
      type: 'session-removed',
      data: { sessionId: id, archivedSessionCount: 0 },
    });
    expect(ids(next)).not.toContain(id);
    expect(next?.sessions).toHaveLength(data.sessions.length - 1);
    expect(next?.archivedSessionCount).toBe(0);
  });

  it('replaces the project on a project frame', () => {
    const renamed = { ...projectRecord(), name: 'cctf-2026' };
    expect(applyProjectFrame(loaded(), { type: 'project', data: renamed })?.project?.name).toBe(
      'cctf-2026',
    );
  });

  it('starts over from a new snapshot after a reconnection', () => {
    const data = applyProjectFrame(loaded(), {
      type: 'session-removed',
      data: { sessionId: workerBySlug('elf-run').summary.id, archivedSessionCount: 1 },
    });
    expect(ids(applyProjectFrame(data, snapshotFrame()))).toEqual(ids(loaded()));
  });
});

describe('local mutation answers', () => {
  it('apply a pin at once and leave the archived count to the stream', () => {
    const data = loaded();
    const pinned = changed('christmas-bauble', { pinnedAt: FIXTURE_NOW });
    const next = applyLocalSession(data, pinned);
    expect(next?.sessions.find((s) => s.id === pinned.id)?.pinnedAt).toBe(FIXTURE_NOW);
    expect(next?.archivedSessionCount).toBe(data.archivedSessionCount);
  });

  it('remove an archived session, and change nothing for one already gone', () => {
    const data = loaded();
    const archived = changed('elf-run', { archivedAt: FIXTURE_NOW });
    const next = applyLocalSession(data, archived);
    expect(ids(next)).not.toContain(archived.id);
    expect(applyLocalSession(next, archived)).toBe(next);
    expect(applyLocalSession(null, archived)).toBeNull();
  });

  it('upsertActiveSession returns the same list when nothing changes', () => {
    const list = loaded().sessions;
    expect(upsertActiveSession(list, changed('gift-wrap', {}))).toBe(list);
  });
});

describe('board input', () => {
  it('builds the same board as the server from the snapshot', () => {
    const state = { ...initialProjectStreamState(project.id), data: loaded() };
    expect(boardInputOf(state)).toHaveLength(9);
    expect(projectBoardOf(state)).toEqual(board);
  });

  it('has no board before the snapshot or for project-less sessions', () => {
    expect(projectBoardOf(initialProjectStreamState(project.id))).toBeNull();
    expect(boardInputOf(initialProjectStreamState(project.id))).toEqual([]);
    const none = projectSnapshot(NO_PROJECT);
    const data =
      none === undefined ? null : applyProjectFrame(null, { type: 'snapshot', data: none });
    expect(projectBoardOf({ ...initialProjectStreamState(NO_PROJECT), data })).toBeNull();
  });

  it('knows the scope of a session', () => {
    expect(sessionScope(workerBySlug('elf-run').summary)).toBe(project.id);
    expect(sessionScope(workerBySlug('challenge-list').summary)).toBe(NO_PROJECT);
  });
});
