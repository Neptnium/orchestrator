import { rm } from 'node:fs/promises';
import {
  ONBOARDING_PATH,
  OnboardingReadinessSchema,
  type Project,
  type SessionDetail,
} from '@app/protocol';
import { expect, it } from 'vitest';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitForSandboxStart,
} from '../../test/harness.js';

it('uses stored checkout and task progress for a direct repository URL without a Git host connection', async () => {
  const database = await createTestDatabase();
  const config = testConfig(database.url);
  const sandboxes = new StubSandboxProvider();
  const server = await startTestServer(config, sandboxes);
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

    expect(await steps()).toMatchObject({
      repository: {
        status: 'blocked',
        reason:
          'Public repositories need no connection. Private repositories need a grant from an instance admin.',
      },
      agent: { status: 'blocked', action: 'agent_accounts' },
    });

    const session = await api.json<SessionDetail>('POST', '/api/sessions', {
      name: 'First task',
      projectId: project.id,
      driver: 'fake',
    });
    expect((await steps()).task.status).toBe('blocked');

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
    expect(await steps()).toMatchObject({
      repository: { status: 'done' },
      agent: { status: 'blocked' },
      task: { status: 'blocked' },
    });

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
    await runner?.close();
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
  }
});
