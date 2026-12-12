// Setup and Cleanup scripts on the server side: frozen at session creation,
// sent to runners that announced `scripts`, script events ingested like tool
// results, and the stop waiting for the cleanup. The runner is scripted.
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type EventBody,
  type Project,
  type SessionDetail,
  type SessionEvent,
  toRunnerScripts,
  ProjectScriptsSchema,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { waitFor } from './harness.js';
import {
  attach,
  connectRunner,
  createProject,
  createSession,
  history,
  READY,
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
  waitForStatus,
} from './settings-harness.js';

let test: SettingsTestServer;

beforeAll(async () => {
  test = await startSettingsServer({ ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64') });
});

afterEach(async () => {
  for (const cleanup of test.cleanups.splice(0).reverse()) await cleanup();
});

afterAll(async () => {
  await stopSettingsServer(test);
});

const SETUP_COMMAND = '  echo installed\\ ';
const SETUP = [
  { command: SETUP_COMMAND, timeLimitMinutes: 20 },
  { command: 'echo disabled', enabled: false },
  { name: 'Seed', command: 'make seed', timeLimitMinutes: 5 },
];
const CLEANUP = [{ command: 'docker compose down', timeLimitMinutes: 1 }];

async function projectWith(scripts: { setup?: unknown[]; cleanup?: unknown[] }): Promise<Project> {
  const project = await createProject(test.api);
  if (scripts.setup === undefined && scripts.cleanup === undefined) return project;
  return test.api.json<Project>('PATCH', `/api/projects/${project.id}`, {
    settings: { scripts },
  });
}

function started(
  runId: string,
  kind: 'setup' | 'cleanup',
  stepIndex: number,
  stepCount: number,
): EventBody {
  return {
    type: 'script.started',
    payload: {
      runId,
      origin: { kind, stepIndex, stepCount },
      title: `Step ${String(stepIndex + 1)}`,
      command: 'pnpm install',
      timeLimitMinutes: 20,
    },
  };
}

function finished(
  runId: string,
  outcome: 'succeeded' | 'failed',
  output: string,
  blobKey: string | null = null,
): EventBody {
  return {
    type: 'script.finished',
    payload: {
      runId,
      outcome,
      exitCode: outcome === 'succeeded' ? 0 : 1,
      durationMs: 1200,
      output,
      truncated: false,
      blobKey,
    },
  };
}

describe('scripts in session.attach', () => {
  it("freezes the project's enabled steps at creation for a runner with scripts", async () => {
    const project = await projectWith({ setup: SETUP, cleanup: CLEANUP });
    expect(project.settings.scripts.setup[0]?.command).toBe(SETUP_COMMAND);
    const session = await createSession(test.api, { projectId: project.id });
    // A later change reaches new sessions only.
    await test.api.json('PATCH', `/api/projects/${project.id}`, {
      settings: { scripts: { setup: [{ command: 'changed' }], cleanup: [] } },
    });
    const { command } = await attach(test, session, ['scripts', 'environment']);
    const expected = toRunnerScripts(
      ProjectScriptsSchema.parse({ setup: SETUP, cleanup: CLEANUP }),
    );
    expect(command.scripts).toEqual(expected);
    expect(command.scripts?.setup[0]?.command).toBe(SETUP_COMMAND);
    // The disabled step is left out; the third keeps its place's title.
    expect(command.scripts?.setup.map((step) => step.title)).toEqual(['Step 1', 'Seed']);
    const later = await createSession(test.api, { projectId: project.id });
    const next = await attach(test, later, ['scripts']);
    expect(next.command.scripts).toEqual({
      setup: [{ title: 'Step 1', command: 'changed', timeLimitMinutes: 30 }],
      cleanup: [],
    });
  });

  it('sends no scripts for a project without steps, nor without project', async () => {
    const project = await projectWith({ setup: [{ command: 'x', enabled: false }] });
    for (const body of [{ projectId: project.id }, {}]) {
      const session = await createSession(test.api, body);
      const { command } = await attach(test, session, ['scripts']);
      expect(command).not.toHaveProperty('scripts');
    }
  });

  it('leaves the cleanup out for a runner without scripts', async () => {
    const project = await projectWith({ cleanup: CLEANUP });
    const session = await createSession(test.api, { projectId: project.id });
    const { command } = await attach(test, session);
    expect(command).not.toHaveProperty('scripts');
    // Stored as created: the session was frozen with its cleanup.
    const row = await test.db
      .selectFrom('runner_commands')
      .select('command')
      .where('id', '=', command.commandId)
      .executeTakeFirstOrThrow();
    expect((row.command as { scripts?: unknown }).scripts).toEqual({
      setup: [],
      cleanup: [{ title: 'Step 1', command: 'docker compose down', timeLimitMinutes: 1 }],
    });
  });

  it('fails a session with Setup steps rather than attach it to a runner without scripts', async () => {
    const project = await projectWith({ setup: SETUP });
    const session = await createSession(test.api, { projectId: project.id });
    const runner = await connectRunner(test, session, ['session.configure']);
    const failed = await waitForStatus(test.api, session.id, 'failed');
    expect(failed.sandbox?.status).toBe('failed');
    const last = (await history(test.api, session.id)).at(-1);
    expect(last?.type).toBe('session.failed');
    expect(last?.payload).toMatchObject({ reason: 'provision_failed' });
    expect(JSON.stringify(last?.payload)).toContain('does not announce scripts');
    expect(runner.received.some((m) => m.type === 'command')).toBe(false);
    await waitFor(
      () =>
        test.provider.removed.some((r) => r.sandboxId === session.sandboxId) ? true : undefined,
      'container removed',
    );
  });

  it('fails a session whose project has a set variable on a runner without environment', async () => {
    const project = await createProject(test.api);
    // An unset variable needs nothing from the runner.
    await test.api.json('PUT', `/api/projects/${project.id}/environment/EMPTY`, { value: '' });
    const unset = await createSession(test.api, { projectId: project.id });
    await attach(test, unset, ['scripts']);

    await test.api.json('PUT', `/api/projects/${project.id}/environment/TOKEN`, {
      value: 'a-long-enough-value',
    });
    const refused = await createSession(test.api, { projectId: project.id });
    await connectRunner(test, refused, ['scripts']);
    await waitForStatus(test.api, refused.id, 'failed');
    const last = (await history(test.api, refused.id)).at(-1);
    expect(JSON.stringify(last?.payload)).toContain('does not announce environment');

    const accepted = await createSession(test.api, { projectId: project.id });
    const { command } = await attach(test, accepted, ['scripts', 'environment']);
    expect(command.sessionId).toBe(accepted.id);
  });
});

describe('script events', () => {
  async function running(): Promise<{
    session: SessionDetail;
    runner: Awaited<ReturnType<typeof attach>>['runner'];
  }> {
    const project = await projectWith({
      setup: [{ command: 'pnpm install', timeLimitMinutes: 20 }],
    });
    const session = await createSession(test.api, { projectId: project.id });
    const { runner } = await attach(test, session, ['scripts', 'environment']);
    return { session, runner };
  }

  it('stores a long output in the blob store and serves it whole', async () => {
    const { session, runner } = await running();
    const long = `${'line of setup output\n'.repeat(400)}done`;
    await runner.emit(session.id, 2, [
      READY[0] as EventBody,
      started('r1', 'setup', 0, 1),
      finished('r1', 'succeeded', long),
      READY[1] as EventBody,
    ]);
    const events = await history(test.api, session.id);
    const done = events.find((event) => event.type === 'script.finished') as Extract<
      SessionEvent,
      { type: 'script.finished' }
    >;
    expect(done.payload.truncated).toBe(true);
    expect(done.payload.blobKey).toMatch(new RegExp(`^sessions/${session.id}/events/`));
    expect(done.payload.output.length).toBeLessThan(long.length);
    const response = await test.api.request(
      'GET',
      `/api/sessions/${session.id}/events/${String(done.seq)}/output`,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(long);
    // A short output stays inline and is served too.
    await runner.emit(session.id, 6, [
      {
        type: 'script.started',
        payload: {
          runId: 'r2',
          origin: { kind: 'cleanup', stepIndex: 0, stepCount: 1 },
          title: 'Step 1',
          command: 'true',
          timeLimitMinutes: 1,
        },
      },
      finished('r2', 'succeeded', 'ok'),
    ]);
    const short = (await history(test.api, session.id)).at(-1);
    expect(short?.payload).toMatchObject({ output: 'ok', truncated: false, blobKey: null });
    const text = await test.api.request(
      'GET',
      `/api/sessions/${session.id}/events/${String(short?.seq ?? 0)}/output`,
    );
    expect(await text.text()).toBe('ok');
    // A seq that is not a tool or script output is 404.
    const none = await test.api.request('GET', `/api/sessions/${session.id}/events/1/output`);
    expect(none.status).toBe(404);
    expect(
      (
        await test.other.request(
          'GET',
          `/api/sessions/${session.id}/events/${String(done.seq)}/output`,
        )
      ).status,
    ).toBe(404);
  });

  it('closes the connection of a runner that supplies a blob key', async () => {
    const { session, runner } = await running();
    runner.send({
      type: 'events',
      sessionId: session.id,
      events: [
        {
          ...finished('r1', 'succeeded', 'x', `sessions/${session.id}/events/1/output.txt`),
          seq: 2,
          ts: new Date().toISOString(),
        },
      ],
    });
    await waitFor(
      () =>
        runner.received.some((m) => m.type === 'error' && m.code === 'protocol_error')
          ? true
          : undefined,
      'protocol error',
    );
    const read = await test.api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
    expect(read.lastSeq).toBe(1);
  });

  it('leaves a session whose setup failed provisioning, with the activity failed', async () => {
    const { session, runner } = await running();
    await runner.emit(session.id, 2, [
      READY[0] as EventBody,
      started('r1', 'setup', 0, 1),
      finished('r1', 'failed', 'ERR_PNPM_FETCH_404'),
      {
        type: 'agent.error',
        payload: {
          turnId: null,
          message: 'Setup step 1 (Step 1) failed with exit code 1',
          code: 'setup_failed',
          fatal: true,
        },
      },
    ]);
    const read = await test.api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
    expect(read.status).toBe('provisioning');
    expect(read.activity).toBe('failed');
    // Prompts are still accepted: the runner ends their turns (driver_unavailable).
    const prompt = await test.api.request('POST', `/api/sessions/${session.id}/prompts`, {
      text: 'hello',
    });
    expect(prompt.status).toBe(202);
    const command = await runner.nextCommand('session.prompt');
    // What a runner without an agent writes for a prompt (session-runtime.ts).
    await runner.emit(session.id, 6, [
      { type: 'user.message', payload: { text: 'hello', commandId: command.commandId } },
      { type: 'turn.started', payload: { turnId: 't1', commandId: command.commandId } },
      {
        type: 'agent.error',
        payload: {
          turnId: 't1',
          message: 'Setup step 1 (Step 1) failed with exit code 1',
          code: 'driver_unavailable',
          fatal: true,
        },
      },
      { type: 'turn.completed', payload: { turnId: 't1', stopReason: 'error', usage: null } },
    ]);
    const after = await test.api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
    expect(after.activity).toBe('failed');
  });
});

describe('stopping a session with cleanup steps', () => {
  async function stopSession(
    cleanup: unknown[],
    detachAfterMs?: number,
  ): Promise<{ events: SessionEvent[]; expireSeconds: number }> {
    const project = await projectWith({ cleanup });
    const session = await createSession(test.api, { projectId: project.id });
    const { runner } = await attach(test, session, ['scripts']);
    await runner.emit(session.id, 2, READY);
    await test.api.json('POST', `/api/sessions/${session.id}/stop`);
    const detach = await runner.nextCommand('session.detach');
    const { rows } = await sql<{ expire_seconds: number }>`
      select expire_seconds from pgboss.job
      where name = 'sandbox.stop' and singleton_key = ${`stop:${session.id}`}
    `.execute(test.db);
    if (detachAfterMs !== undefined) {
      await sleep(detachAfterMs);
      await runner.emit(session.id, 4, [
        { type: 'session.detached', payload: { reason: detach.reason } },
      ]);
    }
    await waitForStatus(test.api, session.id, 'stopped');
    return {
      events: await history(test.api, session.id),
      expireSeconds: rows[0]?.expire_seconds ?? 0,
    };
  }

  it('waits the usual deadline plus the cleanup time limits for session.detached', async () => {
    // ORCH_STOP_TIMEOUT_SECONDS is 3 in tests; the cleanup allows one more minute.
    const { events, expireSeconds } = await stopSession(CLEANUP, 4_500);
    expect(events.map((event) => event.type)).not.toContain('session.history_incomplete');
    expect(events.map((event) => event.type).slice(-2)).toEqual([
      'session.detached',
      'session.stopped',
    ]);
    expect(expireSeconds).toBe(300 + 60);
  });

  it('forces the stop at the usual deadline without cleanup steps', async () => {
    const { events, expireSeconds } = await stopSession([]);
    expect(events.map((event) => event.type)).toContain('session.history_incomplete');
    expect(expireSeconds).toBe(300);
  });

  it('stops the sixth sandbox while five others are cleaning up', async () => {
    const parallel = await startSettingsServer({ ORCH_MAX_SANDBOXES: '6' });
    try {
      const project = await createProject(parallel.api);
      await parallel.api.json('PATCH', `/api/projects/${project.id}`, {
        settings: { scripts: { cleanup: CLEANUP } },
      });
      for (let index = 0; index < 5; index++) {
        const slow = await createSession(parallel.api, { projectId: project.id });
        const { runner } = await attach(parallel, slow, ['scripts']);
        await runner.emit(slow.id, 2, READY);
        await parallel.api.json('POST', `/api/sessions/${slow.id}/stop`);
        const detach = await runner.nextCommand('session.detach');
        parallel.cleanups.push(async () => {
          await runner.emit(slow.id, 4, [
            { type: 'session.detached', payload: { reason: detach.reason } },
          ]);
          await waitForStatus(parallel.api, slow.id, 'stopped');
        });
      }
      await waitFor(async () => {
        const { rows } = await sql<{ count: number }>`
          select count(*)::int as count from pgboss.job
          where name = 'sandbox.stop' and state = 'active'
        `.execute(parallel.db);
        return rows[0]?.count === 5 ? true : undefined;
      }, 'five active cleanup stop jobs');

      const fast = await createSession(parallel.api);
      const { runner: fastRunner } = await attach(parallel, fast, ['scripts']);
      await fastRunner.emit(fast.id, 2, READY);
      await parallel.api.json('POST', `/api/sessions/${fast.id}/stop`);
      const fastDetach = await fastRunner.nextCommand('session.detach');
      await fastRunner.emit(fast.id, 4, [
        { type: 'session.detached', payload: { reason: fastDetach.reason } },
      ]);
      await waitForStatus(parallel.api, fast.id, 'stopped');
      expect(
        await parallel.db
          .selectFrom('sessions')
          .select('id')
          .where('status', '=', 'stopping')
          .execute(),
      ).toHaveLength(5);
    } finally {
      await stopSettingsServer(parallel);
    }
  });
});
