import { rm } from 'node:fs/promises';
import {
  ONBOARDING_PATH,
  OnboardingReadinessSchema,
  type Project,
  type SessionDetail,
} from '@app/protocol';
import { expect, it, vi } from 'vitest';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitForSandboxStart,
} from '../../test/harness.js';
import { DefaultBranchResolver } from '../projects/default-branch.js';

it('recognizes a public repository and actual checkout and task progress without a Git host connection', async () => {
  const database = await createTestDatabase();
  const config = testConfig(database.url);
  const sandboxes = new StubSandboxProvider();
  const server = await startTestServer(config, sandboxes);
  const lookup = vi.spyOn(server.app.get(DefaultBranchResolver), 'lookup');
  let runner: FakeRunner | undefined;
  try {
    const api = new ApiClient(server.url);
    await api.login();
    const repoUrl = 'https://github.example/octocat/hello-world.git';
    const project = await api.json<Project>('POST', '/api/projects', {
      name: 'A project with a direct URL',
      repoUrl,
      defaultBranch: 'main',
    });
    const steps = async () => {
      const result = OnboardingReadinessSchema.parse(await api.json('GET', ONBOARDING_PATH));
      if (result.dismissed) throw new Error('Expected active onboarding');
      return result.steps;
    };

    lookup.mockResolvedValue('main');
    expect.soft((await steps()).repository.status).toBe('done');
    expect.soft(lookup).toHaveBeenCalledWith(repoUrl);
    lookup.mockResolvedValue(null);
    expect((await steps()).repository.status).toBe('blocked');

    const session = await api.json<SessionDetail>('POST', '/api/sessions', {
      name: 'First task',
      projectId: project.id,
      driver: 'fake',
    });
    expect.soft((await steps()).task.status).toBe('blocked');

    await waitForSandboxStart(api, session.id);
    const sandboxId = session.sandboxId!;
    runner = new FakeRunner(server.url, sandboxId, sandboxes.tokenOf(sandboxId));
    await runner.connect();
    await runner.nextCommand('session.attach');
    await runner.emit(session.id, 2, [
      { type: 'workspace.ready', payload: { path: '/data/workspace', repoUrl, commit: 'abc123' } },
      {
        type: 'session.ready',
        payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
      },
      { type: 'turn.started', payload: { turnId: 'failed-turn' } },
      {
        type: 'turn.completed',
        payload: { turnId: 'failed-turn', stopReason: 'error', usage: null },
      },
    ]);
    lookup.mockClear();
    expect.soft(await steps()).toMatchObject({
      repository: { status: 'done' },
      agent: { status: 'blocked' },
      task: { status: 'blocked' },
    });
    expect(lookup).not.toHaveBeenCalled();

    await runner.emit(session.id, 6, [
      { type: 'turn.started', payload: { turnId: 'first-task' } },
      {
        type: 'turn.completed',
        payload: { turnId: 'first-task', stopReason: 'end_turn', usage: null },
      },
    ]);
    expect(await steps()).toEqual({
      project: { status: 'done' },
      repository: { status: 'done' },
      agent: { status: 'done' },
      task: { status: 'done' },
    });
  } finally {
    lookup.mockRestore();
    await runner?.close();
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
  }
});
