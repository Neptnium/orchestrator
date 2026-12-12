import {
  BOARD_STATES,
  MAX_SESSION_SLUG_LENGTH,
  ProjectListSchema,
  ProjectSchema,
  ProjectSnapshotSchema,
  SessionSummarySchema,
  buildBoard,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import {
  LONG_TITLE,
  boardProjectStreams,
  derivedState,
  emptyProject,
  mockApiResponse,
  projectStreams,
  stateWorkers,
  statesProject,
} from '../index';

describe('board fixtures', () => {
  it('have an empty project, valid for the protocol', () => {
    expect(ProjectSchema.parse(emptyProject)).toEqual(emptyProject);
    const snapshot = ProjectSnapshotSchema.parse(boardProjectStreams()[emptyProject.id]);
    expect(snapshot.project).toEqual(emptyProject);
    expect(snapshot.sessions).toEqual([]);
    expect(buildBoard(emptyProject.id, snapshot.sessions).columns.map((c) => c.cards)).toEqual([
      [],
      [],
      [],
      [],
    ]);
  });

  it('have one worker per card state of the protocol, in enum order', () => {
    expect(stateWorkers.map((fixture) => fixture.expected)).toEqual([...BOARD_STATES]);
    for (const fixture of stateWorkers) {
      expect(SessionSummarySchema.parse(fixture.summary)).toEqual(fixture.summary);
      expect(derivedState(fixture)).toBe(fixture.expected);
    }
  });

  it('put every states worker on its project board', () => {
    const snapshot = ProjectSnapshotSchema.parse(boardProjectStreams()[statesProject.id]);
    expect(snapshot.project).toEqual(statesProject);
    const created = snapshot.sessions.map((session) => Date.parse(session.createdAt));
    expect(created).toEqual([...created].sort((a, b) => b - a));
    const states = buildBoard(statesProject.id, snapshot.sessions)
      .columns.flatMap((column) => column.cards)
      .map((card) => card.state);
    expect([...states].sort()).toEqual([...BOARD_STATES].sort());
  });

  it('have a title and a branch long enough to be cut', () => {
    const long = stateWorkers.find((fixture) => fixture.summary.title === LONG_TITLE);
    expect(long?.expected).toBe('idle');
    expect(LONG_TITLE.length).toBeGreaterThan(120);
    const slug = long?.summary.branch?.split('/')[1] ?? '';
    expect(slug).toHaveLength(MAX_SESSION_SLUG_LENGTH);
  });

  it('answer GET /api/projects/:id without joining the project list', () => {
    for (const fixture of [emptyProject, statesProject]) {
      const answer = mockApiResponse(
        {
          method: 'GET',
          pathname: `/api/projects/${fixture.id}`,
          searchParams: new URLSearchParams(),
        },
        { authenticated: true },
      );
      expect(answer.status).toBe(200);
      expect(ProjectSchema.parse(JSON.parse(answer.body))).toEqual(fixture);
    }
    const list = mockApiResponse(
      { method: 'GET', pathname: '/api/projects', searchParams: new URLSearchParams() },
      { authenticated: true },
    );
    expect(ProjectListSchema.parse(JSON.parse(list.body)).map((p) => p.name)).toEqual(['cctf-2']);
  });

  it('are served by the project streams', () => {
    const streams = projectStreams();
    expect(streams[emptyProject.id]).toBeDefined();
    expect(streams[statesProject.id]).toBeDefined();
  });
});
