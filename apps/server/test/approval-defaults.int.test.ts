// The approval mode of a new session that chose none: Auto for a role its
// project never set (and a session without project), lowered to the
// workspace's maximum; a set role keeps its stored mode; a chosen mode above
// the maximum is still refused.
import type { Me, RoleAgent } from '@app/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  createProject,
  createSession,
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
} from './settings-harness.js';

let test: SettingsTestServer;
let policiesPath: string;

beforeAll(async () => {
  test = await startSettingsServer();
  const me = await test.api.json<Me>('GET', '/api/auth/me');
  policiesPath = `/api/organizations/${me.currentOrganization?.id ?? ''}/policies`;
});

afterEach(async () => {
  await test.api.json('PUT', policiesPath, {});
});

afterAll(async () => {
  await stopSettingsServer(test);
});

async function createdMode(sessionId: string): Promise<unknown> {
  const row = await test.db
    .selectFrom('session_events')
    .select('payload')
    .where('session_id', '=', sessionId)
    .where('type', '=', 'session.created')
    .executeTakeFirstOrThrow();
  return (row.payload as { approvalMode?: unknown }).approvalMode;
}

describe('a new session that chose no approval mode', () => {
  it('starts in Auto, without project and in a project whose role was never set', async () => {
    const alone = await createSession(test.api);
    expect(alone.approvalMode).toBe('auto');
    expect(await createdMode(alone.id)).toBe('auto');

    const project = await createProject(test.api);
    const inProject = await createSession(test.api, { projectId: project.id });
    expect(inProject.approvalMode).toBe('auto');
    expect(await createdMode(inProject.id)).toBe('auto');
  });

  it('is lowered to the workspace maximum instead of being refused', async () => {
    await test.api.json('PUT', policiesPath, { maxApprovalMode: 'approve_for_me' });
    const session = await createSession(test.api);
    expect(session.approvalMode).toBe('approve_for_me');
    // A mode the session chose above the maximum is still refused.
    const refused = await test.api.request('POST', '/api/sessions', {
      name: 'task',
      approvalMode: 'auto',
    });
    expect(refused.status).toBe(403);
  });

  it('keeps the mode a project set for the role', async () => {
    const project = await createProject(test.api);
    const worker: RoleAgent = {
      driver: 'fake',
      model: 'm1',
      effort: null,
      approvalMode: 'approve_for_me',
    };
    await test.db
      .updateTable('projects')
      .set({ settings: JSON.stringify({ agents: { worker } }) })
      .where('id', '=', project.id)
      .execute();
    const session = await createSession(test.api, { projectId: project.id });
    expect(session.approvalMode).toBe('approve_for_me');
  });

  it('keeps a chosen mode', async () => {
    const session = await createSession(test.api, { approvalMode: 'approve_for_me' });
    expect(session.approvalMode).toBe('approve_for_me');
  });
});
