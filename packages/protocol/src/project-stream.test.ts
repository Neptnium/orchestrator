import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PROJECT_SETTINGS,
  PROJECT_SSE_EVENT_NAMES,
  ProjectSessionFrameSchema,
  ProjectSessionRemovedFrameSchema,
  ProjectSnapshotSchema,
  SSE_EVENT_NAMES,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const TS = '2026-12-10T22:00:00.000Z';
const session = {
  id: ID,
  name: 'elf-run',
  status: 'running',
  driver: 'claude-code',
  repoUrl: null,
  sandboxId: null,
  lastSeq: 3,
  createdAt: TS,
  updatedAt: TS,
};
const project = {
  id: ID,
  name: 'cctf-2',
  repoUrl: 'https://github.com/octocat/Hello-World.git',
  defaultBranch: 'main',
  branchPrefix: 'orch',
  color: '#7b61ff',
  initial: 'c',
  createdAt: TS,
  updatedAt: TS,
};

describe('project stream', () => {
  it('uses names distinct from the session stream', () => {
    const names = Object.values(PROJECT_SSE_EVENT_NAMES);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(['snapshot', 'project', 'session', 'session-removed']);
    for (const name of Object.values(SSE_EVENT_NAMES)) expect(names).not.toContain(name);
  });

  it('parses snapshots, with or without a project', () => {
    const snapshot = ProjectSnapshotSchema.parse({
      project,
      sessions: [session],
      archivedSessionCount: 1,
    });
    expect(snapshot.sessions[0]?.activity).toBe('idle');
    expect(snapshot.project?.settings).toEqual(DEFAULT_PROJECT_SETTINGS);
    expect(
      ProjectSnapshotSchema.parse({ project: null, sessions: [], archivedSessionCount: 0 }).project,
    ).toBeNull();
    expect(
      ProjectSnapshotSchema.safeParse({ project: null, sessions: [], archivedSessionCount: -1 })
        .success,
    ).toBe(false);
  });

  it('parses session upserts and removals', () => {
    const frame = ProjectSessionFrameSchema.parse({
      session: { ...session, activity: 'working', archivedAt: TS },
      archivedSessionCount: 2,
    });
    expect(frame.session.archivedAt).toBe(TS);
    expect(
      ProjectSessionRemovedFrameSchema.parse({ sessionId: ID, archivedSessionCount: 0 }),
    ).toEqual({ sessionId: ID, archivedSessionCount: 0 });
    expect(ProjectSessionRemovedFrameSchema.safeParse({ sessionId: 'x' }).success).toBe(false);
  });
});
