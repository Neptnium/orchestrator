// Cues: the Cues tab's routes, running a cue in a session (a prompt through
// the prompt path, a command as `session.run_script`) and stopping a command
// cue, through the HTTP API with a scripted runner.
import {
  type Cue,
  CueApiErrorSchema,
  CueListSchema,
  type CueRunAccepted,
  CueRunAcceptedSchema,
  CueSchema,
  MAX_CUES_PER_PROJECT,
  type Project,
  type SessionDetail,
} from '@app/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type FakeRunner, waitFor } from './harness.js';
import {
  attach,
  createProject,
  createSession,
  READY,
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

let test: SettingsTestServer;

beforeAll(async () => {
  test = await startSettingsServer();
});

afterEach(async () => {
  for (const cleanup of test.cleanups.splice(0).reverse()) await cleanup();
});

afterAll(async () => {
  await stopSettingsServer(test);
});

function newCue(project: Project, body: Record<string, unknown>): Promise<Response> {
  return test.api.request('POST', `/api/projects/${project.id}/cues`, body);
}

async function cue(project: Project, body: Record<string, unknown>): Promise<Cue> {
  const response = await newCue(project, body);
  expect(response.status).toBe(201);
  return CueSchema.parse(await response.json());
}

function run(session: SessionDetail, cueId: string): Promise<Response> {
  return test.api.request('POST', `/api/sessions/${session.id}/cues/${cueId}/run`);
}

async function refused(response: Response, code: string): Promise<void> {
  expect(response.status).toBe(409);
  expect(CueApiErrorSchema.parse(await response.json()).code).toBe(code);
}

describe('the Cues tab', () => {
  it('creates, lists oldest first, changes and deletes cues', async () => {
    const project = await createProject(test.api);
    const first = await cue(project, { name: ' Run checks ', kind: 'command', body: 'make check' });
    expect(first).toMatchObject({
      projectId: project.id,
      name: 'Run checks',
      kind: 'command',
      body: 'make check',
      description: null,
    });
    const second = await cue(project, {
      name: 'Review',
      kind: 'prompt',
      body: 'Review the diff.',
      description: 'Asks for a review',
    });
    const listed = CueListSchema.parse(
      await test.api.json('GET', `/api/projects/${project.id}/cues`),
    );
    expect(listed.map((entry) => entry.id)).toEqual([first.id, second.id]);

    const changed = CueSchema.parse(
      await test.api.json('PATCH', `/api/cues/${second.id}`, {
        name: 'Review it',
        description: null,
      }),
    );
    expect(changed).toMatchObject({ name: 'Review it', description: null, kind: 'prompt' });
    // A prompt too long for a command cannot become one.
    const long = await cue(project, { name: 'Long', kind: 'prompt', body: 'p'.repeat(5000) });
    expect(
      (await test.api.request('PATCH', `/api/cues/${long.id}`, { kind: 'command' })).status,
    ).toBe(422);
    expect(
      (await test.api.request('PATCH', `/api/cues/${first.id}`, { body: 'c'.repeat(4001) })).status,
    ).toBe(422);
    expect(
      (
        await test.api.request('PATCH', `/api/cues/${long.id}`, {
          kind: 'command',
          body: 'make long',
        })
      ).status,
    ).toBe(200);

    expect((await test.api.request('DELETE', `/api/cues/${first.id}`)).status).toBe(204);
    expect((await test.api.request('DELETE', `/api/cues/${first.id}`)).status).toBe(404);
    expect((await test.api.request('PATCH', `/api/cues/${first.id}`, { name: 'x' })).status).toBe(
      404,
    );
    const after = CueListSchema.parse(
      await test.api.json('GET', `/api/projects/${project.id}/cues`),
    );
    expect(after.map((entry) => entry.id)).toEqual([second.id, long.id]);
  });

  it('refuses invalid cues with 400', async () => {
    const project = await createProject(test.api);
    for (const body of [
      { kind: 'prompt', body: 'x' },
      { name: 'x', kind: 'shell', body: 'x' },
      { name: 'x', kind: 'prompt', body: '   ' },
      { name: 'x'.repeat(101), kind: 'prompt', body: 'x' },
      { name: 'x', kind: 'command', body: 'c'.repeat(4001) },
      { name: 'x', kind: 'prompt', body: 'p'.repeat(20_001) },
      { name: 'x', kind: 'prompt', body: 'a\u0000b' },
      { name: 'x', kind: 'prompt', body: 'x', description: 'd'.repeat(501) },
    ]) {
      expect((await newCue(project, body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
    const one = await cue(project, { name: 'x', kind: 'prompt', body: 'x' });
    expect((await test.api.request('PATCH', `/api/cues/${one.id}`, {})).status).toBe(400);
  });

  it(`holds at most ${String(MAX_CUES_PER_PROJECT)} cues (409 limit_reached)`, async () => {
    const project = await createProject(test.api);
    for (let index = 0; index < MAX_CUES_PER_PROJECT; index++) {
      await cue(project, { name: `Cue ${String(index)}`, kind: 'prompt', body: 'x' });
    }
    await refused(
      await newCue(project, { name: 'One more', kind: 'prompt', body: 'x' }),
      'limit_reached',
    );
  });

  it('allows member reads and requires an admin to manage cues', async () => {
    const project = await createProject(test.api);
    const mine = await cue(project, { name: 'Mine', kind: 'prompt', body: 'x' });
    expect((await test.other.request('GET', `/api/projects/${project.id}/cues`)).status).toBe(200);
    expect(
      (
        await test.other.request('POST', `/api/projects/${project.id}/cues`, {
          name: 'x',
          kind: 'prompt',
          body: 'x',
        })
      ).status,
    ).toBe(403);
    expect((await test.other.request('PATCH', `/api/cues/${mine.id}`, { name: 'x' })).status).toBe(
      403,
    );
    expect((await test.other.request('DELETE', `/api/cues/${mine.id}`)).status).toBe(403);
  });
});

describe('running a cue', () => {
  async function session(
    capabilities = ['scripts'],
    ready = true,
  ): Promise<{ project: Project; session: SessionDetail; runner: FakeRunner }> {
    const project = await createProject(test.api);
    const created = await createSession(test.api, { projectId: project.id });
    const { runner } = await attach(test, created, capabilities);
    if (ready) await runner.emit(created.id, 2, READY);
    return { project, session: created, runner };
  }

  async function accepted(response: Response): Promise<CueRunAccepted> {
    expect(response.status).toBe(202);
    return CueRunAcceptedSchema.parse(await response.json());
  }

  it("sends a prompt cue as the user's message, through the prompt path", async () => {
    const { project, session: target, runner } = await session([]);
    const body = '  Review the diff.\n';
    const prompt = await cue(project, { name: 'Review', kind: 'prompt', body });
    expect(prompt.body).toBe(body);
    const answer = await accepted(await run(target, prompt.id));
    expect(answer.kind).toBe('prompt');
    const command = await runner.nextCommand('session.prompt');
    expect(command).toEqual({
      kind: 'session.prompt',
      commandId: answer.commandId,
      sessionId: target.id,
      authorId: target.ownerId,
      text: body,
    });
  });

  it('runs a command cue as session.run_script built from the cue', async () => {
    const { project, session: target, runner } = await session();
    const body = '  echo checked\\ ';
    const check = await cue(project, { name: 'Run checks', kind: 'command', body });
    expect(check.body).toBe(body);
    const answer = await accepted(await run(target, check.id));
    expect(answer.kind).toBe('command');
    const command = await runner.nextCommand('session.run_script');
    expect(command).toEqual({
      kind: 'session.run_script',
      commandId: answer.commandId,
      sessionId: target.id,
      cueId: check.id,
      title: 'Run checks',
      command: body,
      timeLimitMinutes: 30,
    });
  });

  it('runs one command cue at a time (409 script_running)', async () => {
    const { project, session: target, runner } = await session();
    const check = await cue(project, { name: 'Run checks', kind: 'command', body: 'make check' });
    const first = await accepted(await run(target, check.id));
    // Sent, not started yet: already counts.
    await refused(await run(target, check.id), 'script_running');
    await runner.nextCommand('session.run_script');
    await waitFor(async () => {
      const command = await test.db
        .selectFrom('runner_commands')
        .select('status')
        .where('id', '=', first.commandId)
        .executeTakeFirstOrThrow();
      return command.status === 'acked' ? true : undefined;
    }, 'cue command acknowledgement');
    await refused(await run(target, check.id), 'script_running');
    await runner.emit(target.id, 4, [
      {
        type: 'script.started',
        payload: {
          runId: 'c1',
          origin: { kind: 'cue', commandId: first.commandId, cueId: check.id },
          title: 'Run checks',
          command: 'make check',
          timeLimitMinutes: 30,
        },
      },
    ]);
    await refused(await run(target, check.id), 'script_running');
    // A prompt cue is not a script: it goes through.
    const prompt = await cue(project, { name: 'Ask', kind: 'prompt', body: 'Status?' });
    expect((await run(target, prompt.id)).status).toBe(202);

    // Stop it, then a new one may run.
    const stop = await test.api.request(
      'POST',
      `/api/sessions/${target.id}/scripts/${first.commandId}/stop`,
    );
    expect(stop.status).toBe(202);
    const stopCommand = await runner.nextCommand('session.stop_script');
    expect(stopCommand.scriptCommandId).toBe(first.commandId);
    await runner.emit(target.id, 5, [
      {
        type: 'script.finished',
        payload: {
          runId: 'c1',
          outcome: 'stopped',
          exitCode: null,
          durationMs: 800,
          output: 'checking…',
          truncated: false,
          blobKey: null,
        },
      },
    ]);
    const again = await test.api.request(
      'POST',
      `/api/sessions/${target.id}/scripts/${first.commandId}/stop`,
    );
    expect(again.status).toBe(409);
    expect((await run(target, check.id)).status).toBe(202);
  });

  it('refuses a command cue before the agent started, or on a runner without scripts', async () => {
    const starting = await session(['scripts'], false);
    const check = await cue(starting.project, { name: 'C', kind: 'command', body: 'true' });
    await refused(await run(starting.session, check.id), 'session_not_ready');
    // A prompt cue is queued like any prompt.
    const prompt = await cue(starting.project, { name: 'P', kind: 'prompt', body: 'hi' });
    expect((await run(starting.session, prompt.id)).status).toBe(202);

    const old = await session([]);
    const other = await cue(old.project, { name: 'C', kind: 'command', body: 'true' });
    await refused(await run(old.session, other.id), 'unsupported');
  });

  it('refuses cue requests while detach is queued and status is still ready', async () => {
    const { project, session: target, runner } = await session();
    const prompt = await cue(project, { name: 'P', kind: 'prompt', body: 'hi' });
    const command = await cue(project, { name: 'C', kind: 'command', body: 'true' });
    const active = await accepted(await run(target, command.id));
    await runner.nextCommand('session.run_script');
    expect(await test.api.json('POST', `/api/sessions/${target.id}/stop`)).toMatchObject({
      status: 'ready',
    });
    await runner.nextCommand('session.detach');
    await refused(await run(target, prompt.id), 'session_closed');
    await refused(await run(target, command.id), 'session_closed');
    const stop = await test.api.request(
      'POST',
      `/api/sessions/${target.id}/scripts/${active.commandId}/stop`,
    );
    expect(stop.status).toBe(409);
  });

  it("answers 404 for a cue of another project, a session without project, or another user's", async () => {
    const { session: target } = await session();
    const elsewhere = await createProject(test.api);
    const foreign = await cue(elsewhere, { name: 'F', kind: 'prompt', body: 'x' });
    expect((await run(target, foreign.id)).status).toBe(404);
    const chat = await createSession(test.api, {});
    expect((await run(chat, foreign.id)).status).toBe(404);
    expect(
      (await test.other.request('POST', `/api/sessions/${chat.id}/cues/${foreign.id}/run`)).status,
    ).toBe(404);
    expect(
      (await test.api.request('POST', `/api/sessions/${target.id}/scripts/${foreign.id}/stop`))
        .status,
    ).toBe(404);
  });
});
