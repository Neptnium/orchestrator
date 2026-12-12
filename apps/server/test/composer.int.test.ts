import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  type AttachmentRef,
  type AgentDriverId,
  type CommandAccepted,
  type DriverInfo,
  type EventsPage,
  MAX_ATTACHMENT_BYTES,
  RUNNER_CAPABILITIES,
  type SessionDetail,
} from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { attachmentBlobKey } from '../src/blob/attachment-blob.js';
import { BLOB_STORE, type BlobStore } from '../src/blob/blob-store.js';
import { DATABASE, type Db } from '../src/db/database.js';
import type { RunningServer } from '../src/server.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitForSandboxStart,
} from './harness.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let config: ReturnType<typeof testConfig>;
let server: RunningServer;
let api: ApiClient;
let other: ApiClient;
const provider = new StubSandboxProvider();
const model = {
  id: 'script-real',
  label: 'Script Real',
  isDefault: true,
  supportedEfforts: ['high' as const],
};

async function catalog(client: ApiClient, driver: AgentDriverId) {
  const drivers = await client.json<DriverInfo[]>('GET', '/api/drivers');
  return drivers.find(({ id }) => id === driver);
}

async function reportModels(
  client: ApiClient,
  driver: AgentDriverId,
  models: DriverInfo['models'],
) {
  const session = await client.json<SessionDetail>('POST', '/api/sessions', {
    name: 'model catalog',
    driver,
  });
  const sandboxId = session.sandboxId!;
  await waitForSandboxStart(client, session.id);
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  try {
    await runner.connect([], ['agent.models']);
    await runner.nextCommand('session.attach');
    await runner.emit(session.id, 2, [
      {
        type: 'session.ready',
        payload: { workdir: '/w', runnerVersion: 'test', driver },
      },
      {
        type: 'agent.models',
        payload: { driver, models, currentModelId: models[0]?.id ?? null },
      },
    ]);
    return session.id;
  } finally {
    await runner.close();
  }
}

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  server = await startTestServer(config, provider);
  api = new ApiClient(server.url);
  await api.login();
  await server.app
    .get<Db>(DATABASE)
    .insertInto('users')
    .values({
      id: randomUUID(),
      email: 'composer-other@example.com',
      password_hash: await hashPassword('composer-other-password'),
    })
    .execute();
  other = new ApiClient(server.url);
  await other.login('composer-other@example.com', 'composer-other-password');
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

function upload(client: ApiClient, body: Buffer, name: string, mediaType: string, headers = {}) {
  return fetch(`${client.baseUrl}/api/attachments`, {
    method: 'POST',
    headers: {
      cookie: client.cookieHeader,
      'content-type': mediaType,
      'x-attachment-name': encodeURIComponent(name),
      ...headers,
    },
    body: new Uint8Array(body),
  });
}

it('keeps new fields and commands off a legacy connection', async () => {
  expect((await api.json<DriverInfo[]>('GET', '/api/drivers'))[0]).toMatchObject({
    models: [],
    modelsSource: 'static',
  });
  const session = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'legacy runner',
    model: 'example',
    effort: 'low',
    approvalMode: 'auto',
  });
  const sandboxId = session.sandboxId!;
  await waitForSandboxStart(api, session.id);
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  try {
    await runner.connect();
    expect(await runner.nextCommand('session.attach')).not.toHaveProperty('model');
    expect(
      (await api.request('POST', `/api/sessions/${session.id}/config`, { model: null })).status,
    ).toBe(409);
    expect(
      (await api.request('DELETE', `/api/sessions/${session.id}/prompts/${randomUUID()}`)).status,
    ).toBe(409);
    const uploadResponse = await upload(api, Buffer.from('hi'), 'hello.txt', 'text/plain');
    expect(uploadResponse.status).toBe(201);
    const ref = (await uploadResponse.json()) as AttachmentRef;
    expect(
      (
        await api.request('POST', `/api/sessions/${session.id}/prompts`, {
          text: 'requires attachment download',
          attachmentIds: [ref.id],
        })
      ).status,
    ).toBe(409);
    const prompt = await api.json<CommandAccepted>('POST', `/api/sessions/${session.id}/prompts`, {
      text: 'still works',
    });
    expect(await runner.nextCommand('session.prompt')).toMatchObject({
      commandId: prompt.commandId,
    });
  } finally {
    await runner.close();
  }
});

it('serves each user only their own catalog and preserves it across empty reports', async () => {
  const fallback = await catalog(other, 'codex');
  expect(fallback).toMatchObject({ models: [], modelsSource: 'static' });

  await reportModels(api, 'codex', [model]);
  expect(await catalog(api, 'codex')).toMatchObject({ models: [model], modelsSource: 'reported' });
  expect.soft(await catalog(other, 'codex')).toEqual(fallback);

  const emptySession = await reportModels(api, 'codex', []);
  const history = await api.json<EventsPage>('GET', `/api/sessions/${emptySession}/events`);
  expect(history.events.at(-1)).toMatchObject({ type: 'agent.models', payload: { models: [] } });
  const otherModel = { ...model, id: 'other-model', label: 'Other Model' };
  await reportModels(other, 'codex', [otherModel]);
  expect(await catalog(other, 'codex')).toMatchObject({
    models: [otherModel],
    modelsSource: 'reported',
  });
  expect(await catalog(api, 'codex')).toMatchObject({ models: [model], modelsSource: 'reported' });
});

it('keeps reports private after the reporting session is archived or the owner is deleted', async () => {
  const db = server.app.get<Db>(DATABASE);
  const ownerId = randomUUID();
  const email = 'composer-archived@example.com';
  const password = 'composer-archived-password';
  await db
    .insertInto('users')
    .values({ id: ownerId, email, password_hash: await hashPassword(password) })
    .execute();
  const owner = new ApiClient(server.url);
  expect((await owner.login(email, password)).status).toBe(200);
  const fallback = await catalog(other, 'fake');
  expect(fallback).toMatchObject({ models: [], modelsSource: 'static' });

  const sessionId = await reportModels(owner, 'fake', [model]);
  const archived = await owner.json<SessionDetail>('PATCH', `/api/sessions/${sessionId}`, {
    archived: true,
  });
  expect(archived.archivedAt).not.toBeNull();
  expect(await catalog(owner, 'fake')).toMatchObject({ models: [model], modelsSource: 'reported' });
  expect.soft(await catalog(other, 'fake')).toEqual(fallback);

  // There is no account deletion route. Remove this fixture's session and sandbox first.
  await db.transaction().execute(async (tx) => {
    await tx.deleteFrom('sessions').where('id', '=', sessionId).execute();
    await tx.deleteFrom('sandboxes').where('owner_id', '=', ownerId).execute();
    await tx.deleteFrom('users').where('id', '=', ownerId).execute();
  });
  expect((await owner.request('GET', '/api/drivers')).status).toBe(401);
  expect(await catalog(other, 'fake')).toEqual(fallback);
});

it('authenticates, limits, stores and resolves attachment references with the owner', async () => {
  const anonymous = new ApiClient(server.url);
  expect((await upload(anonymous, Buffer.from('hi'), 'hello.txt', 'text/plain')).status).toBe(401);
  expect(
    (
      await upload(api, Buffer.from('hi'), 'hello.txt', 'text/plain', {
        origin: 'https://other.invalid',
      })
    ).status,
  ).toBe(403);
  expect((await upload(api, Buffer.from('hi'), '../hello.txt', 'text/plain')).status).toBe(400);
  expect((await upload(api, Buffer.from('hi'), 'hello.txt', 'not_a_media_type')).status).toBe(415);
  expect(
    (await upload(api, Buffer.alloc(MAX_ATTACHMENT_BYTES + 1), 'big.txt', 'text/plain')).status,
  ).toBe(413);
  const bytes = Buffer.from('{"example": true}\n');
  const response = await upload(api, bytes, 'résumé.json', 'APPLICATION/JSON; charset=utf-8');
  expect(response.status).toBe(201);
  const ref = (await response.json()) as AttachmentRef;
  expect(ref).toMatchObject({
    size: bytes.length,
    name: 'résumé.json',
    mediaType: 'application/json',
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });
  const owner = await api.json<{ id: string }>('GET', '/api/auth/me');
  expect(
    await server.app.get<BlobStore>(BLOB_STORE).get(attachmentBlobKey(owner.id, ref.id)),
  ).toEqual(bytes);

  const otherSession = await other.json<SessionDetail>('POST', '/api/sessions', {
    name: 'different owner',
  });
  expect(
    (
      await other.request('POST', `/api/sessions/${otherSession.id}/prompts`, {
        text: 'foreign attachment',
        attachmentIds: [ref.id],
      })
    ).status,
  ).toBe(404);

  const session = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'composer runner',
    model: model.id,
    effort: 'high',
    approvalMode: 'auto_approve',
  });
  const sandboxId = session.sandboxId!;
  await waitForSandboxStart(api, session.id);
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  try {
    await runner.connect([], [...RUNNER_CAPABILITIES, 'future-capability']);
    expect(await runner.nextCommand('session.attach')).toMatchObject({
      model: model.id,
      effort: 'high',
      approvalMode: 'auto_approve',
    });
    const path = `/api/sessions/${session.id}`;
    expect((await other.request('POST', `${path}/config`, { model: null })).status).toBe(404);
    expect((await other.request('DELETE', `${path}/prompts/${randomUUID()}`)).status).toBe(404);
    expect((await api.request('POST', `${path}/config`, {})).status).toBe(400);
    expect(
      (
        await api.request('POST', `${path}/prompts`, {
          text: 'duplicate',
          attachmentIds: [ref.id, ref.id],
        })
      ).status,
    ).toBe(400);
    const command = await api.json<CommandAccepted>('POST', `${path}/prompts`, {
      text: 'attached',
      attachmentIds: [ref.id],
    });
    expect(command.mayBeCancelledOnStop).toBe(true);
    expect(await runner.nextCommand('session.prompt')).toMatchObject({
      commandId: command.commandId,
      attachments: [ref],
    });
    await runner.emit(session.id, 2, [
      { type: 'session.ready', payload: { workdir: '/w', runnerVersion: 'test', driver: 'fake' } },
      {
        type: 'agent.models',
        payload: { driver: 'fake', models: [model], currentModelId: model.id },
      },
      {
        type: 'user.message',
        payload: { commandId: command.commandId, text: 'attached', attachments: [ref] },
      },
    ]);
    const history = await api.json<EventsPage>('GET', `${path}/events`);
    expect(history.events[0]).toMatchObject({
      type: 'session.created',
      payload: { model: model.id, effort: 'high', approvalMode: 'auto_approve' },
    });
    expect(history.events[3]).toMatchObject({
      type: 'user.message',
      payload: { attachments: [ref] },
    });

    // A settings command and the queue remain available after the HTTP server restarts.
    await runner.close();
    const update = await api.json<CommandAccepted>('POST', `${path}/config`, {
      model: null,
      effort: null,
      approvalMode: 'auto',
    });
    await server.close();
    server = await startTestServer(config, provider);
    api = new ApiClient(server.url);
    await api.login();
    other = new ApiClient(server.url);
    await other.login('composer-other@example.com', 'composer-other-password');
    expect((await api.json<DriverInfo[]>('GET', '/api/drivers'))[0]).toMatchObject({
      models: [model],
      modelsSource: 'reported',
    });
    const restarted = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
    try {
      await restarted.connect([{ sessionId: session.id, lastSeq: 4 }], [...RUNNER_CAPABILITIES]);
      expect(await restarted.nextCommand('session.configure')).toMatchObject({
        commandId: update.commandId,
        model: null,
        effort: null,
        approvalMode: 'auto',
      });
      await restarted.emit(session.id, 5, [
        {
          type: 'session.configured',
          payload: { commandId: update.commandId, model: null, effort: null, approvalMode: 'auto' },
        },
      ]);
      expect(await api.json<SessionDetail>('GET', path)).toMatchObject({
        model: null,
        effort: null,
        approvalMode: 'auto',
      });

      const cancelled = await api.json<CommandAccepted>(
        'DELETE',
        `${path}/prompts/${command.commandId}`,
      );
      expect(await restarted.nextCommand('session.cancel_prompt')).toMatchObject({
        commandId: cancelled.commandId,
        promptCommandId: command.commandId,
      });
      await restarted.emit(session.id, 6, [
        { type: 'prompt.cancelled', payload: { commandId: command.commandId, reason: 'user' } },
      ]);
      expect((await api.request('DELETE', `${path}/prompts/${command.commandId}`)).status).toBe(
        409,
      );
    } finally {
      await restarted.close();
    }
  } finally {
    await runner.close();
  }
});

it('stops only running, stoppable tasks owned by the caller when the runner supports tasks', async () => {
  const session = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'background tasks',
  });
  const sandboxId = session.sandboxId!;
  await waitForSandboxStart(api, session.id);
  const path = `/api/sessions/${session.id}/tasks/process%3A1/stop`;
  const start = {
    type: 'task.started' as const,
    payload: {
      taskId: 'process:1',
      turnId: null,
      toolCallId: null,
      kind: 'shell' as const,
      title: 'watch files',
      command: 'watch',
      canStop: true,
    },
  };
  const legacy = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  try {
    await legacy.connect();
    await legacy.nextCommand('session.attach');
    await legacy.emit(session.id, 2, [
      { type: 'session.ready', payload: { workdir: '/w', runnerVersion: 'test', driver: 'fake' } },
      start,
    ]);
    expect((await api.request('POST', path)).status).toBe(409);
  } finally {
    await legacy.close();
  }
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  try {
    await runner.connect([{ sessionId: session.id, lastSeq: 3 }], ['tasks']);
    await runner.emit(session.id, 4, [
      { ...start, payload: { ...start.payload, taskId: 'monitor', canStop: false } },
    ]);
    expect((await other.request('POST', path)).status).toBe(404);
    expect(
      (await api.request('POST', path, undefined, { origin: 'https://other.example.test' })).status,
    ).toBe(403);
    expect(
      (await api.request('POST', path, 'not JSON', { 'content-type': 'text/plain' })).status,
    ).toBe(415);
    expect((await api.request('POST', path.replace('process%3A1', 'monitor'))).status).toBe(409);
    expect((await api.request('POST', path.replace('process%3A1', 'missing'))).status).toBe(409);
    const response = await api.request('POST', path);
    expect(response.status).toBe(202);
    const { commandId } = (await response.json()) as CommandAccepted;
    expect(await runner.nextCommand('session.stop_task')).toMatchObject({
      sessionId: session.id,
      commandId,
      taskId: 'process:1',
    });
    await runner.emit(session.id, 5, [
      {
        type: 'task.ended',
        payload: {
          taskId: 'process:1',
          status: 'stopped',
          commandId,
          summary: null,
          exitCode: null,
        },
      },
    ]);
    expect((await api.request('POST', path)).status).toBe(409);
  } finally {
    await runner.close();
  }
});
