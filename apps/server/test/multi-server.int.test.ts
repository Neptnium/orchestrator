// Two servers on one Postgres, with the Redis EventBus and the S3 blob store,
// as behind a load balancer: a runner connected to server A, and everything
// else (viewer, commands, previews, prompts, streams, outputs) on server B.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import {
  browserStreamPath,
  BrowserViewerMessageSchema,
  encodeBrowserFrame,
  runnerArtifactUploadPath,
  type BrowserRequestMessage,
  type BrowserViewerMessage,
  type EventBody,
  type SessionDetail,
  type WorkspaceRequestMessage,
} from '@app/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import WebSocket from 'ws';
import { BLOB_STORE, type BlobStore } from '../src/blob/blob-store.js';
import { RedisEventBus } from '../src/bus/redis-event-bus.js';
import { JsonLogger } from '../src/common/logger.js';
import { secrets } from '../src/common/secrets.js';
import type { AppConfig } from '../src/config/config.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { sealValue } from '../src/environment/environment-cipher.js';
import { FORWARDED_BY_HEADER } from '../src/instances/forwarding.js';
import { ServerInstances } from '../src/instances/server-instances.service.js';
import { RunnerGateway } from '../src/runner-gateway/runner-gateway.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import type { RunningServer } from '../src/server.js';
import {
  MINIO_PASSWORD,
  MINIO_USER,
  startMinio,
  startRedis,
  type TestContainer,
} from './containers.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  SseReader,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

// One provider for both servers: it stands for the one Docker engine.
const provider = new StubSandboxProvider();
let redis: TestContainer;
let minio: TestContainer;
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let configs: AppConfig[] = [];
let a: RunningServer;
let b: RunningServer;
let apiA: ApiClient;
let apiB: ApiClient;
let db: Db;
const cleanups: (() => Promise<unknown>)[] = [];

/** A viewer of a session's browser, on one server. */
class Viewer {
  readonly texts: BrowserViewerMessage[] = [];
  readonly frames: Buffer[] = [];
  readonly socket: WebSocket;
  closed = false;
  readonly opened: Promise<boolean>;

  constructor(server: RunningServer, client: ApiClient, sessionId: string) {
    this.socket = new WebSocket(
      `${server.url.replace(/^http/, 'ws')}${browserStreamPath(sessionId)}`,
      { headers: { cookie: client.cookieHeader } },
    );
    this.socket.on('message', (data, isBinary) => {
      if (isBinary) this.frames.push(data as Buffer);
      else
        this.texts.push(
          BrowserViewerMessageSchema.parse(JSON.parse((data as Buffer).toString('utf8'))),
        );
    });
    this.socket.on('close', () => {
      this.closed = true;
    });
    this.opened = new Promise((resolve) => {
      this.socket.once('open', () => {
        resolve(true);
      });
      this.socket.once('unexpected-response', () => {
        resolve(false);
      });
      this.socket.once('error', () => {
        resolve(false);
      });
    });
    cleanups.push(async () => {
      this.socket.terminate();
      await Promise.resolve();
    });
  }

  get ready(): boolean {
    return this.texts.some((text) => text.type === 'ready');
  }

  get error(): string | undefined {
    const error = this.texts.find((text) => text.type === 'error');
    return error?.type === 'error' ? error.code : undefined;
  }
}

function serverId(server: RunningServer): string {
  return server.app.get(ServerInstances).id;
}

async function sandboxRow(sandboxId: string) {
  return db
    .selectFrom('sandboxes')
    .select(['runner_connected', 'runner_server_id', 'runner_connection_id', 'generation'])
    .where('id', '=', sandboxId)
    .executeTakeFirstOrThrow();
}

/** Creates a session through `client` and connects its runner to `server`. */
async function attached(
  server: RunningServer,
  client: ApiClient,
  capabilities = ['browser', 'workspace.rpc'],
): Promise<{ session: SessionDetail; runner: FakeRunner }> {
  const session = await client.json<SessionDetail>('POST', '/api/sessions', {
    name: 'two servers',
  });
  await waitForSandboxStart(client, session.id);
  const sandboxId = session.sandboxId ?? '';
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  cleanups.push(async () => {
    await runner.close();
    await client.request('POST', `/api/sessions/${session.id}/stop`);
  });
  await runner.connect([], capabilities);
  await runner.nextCommand('session.attach');
  await runner.emit(session.id, 2, [
    {
      type: 'session.ready',
      payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
    },
  ]);
  return { session, runner };
}

function nextBrowserRequest(
  runner: FakeRunner,
  op: BrowserRequestMessage['request']['op'],
): Promise<BrowserRequestMessage> {
  return waitFor(() => {
    const index = runner.received.findIndex(
      (message) => message.type === 'browser.request' && message.request.op === op,
    );
    if (index === -1) return undefined;
    return runner.received.splice(index, 1)[0] as BrowserRequestMessage;
  }, `browser request ${op}`);
}

async function acceptStream(runner: FakeRunner): Promise<string> {
  const request = await nextBrowserRequest(runner, 'screencast_start');
  runner.send({
    type: 'browser.response',
    requestId: request.requestId,
    sessionId: request.sessionId,
    result: { status: 'ok' },
  });
  return request.request.op === 'screencast_start' ? request.request.streamId : '';
}

function frame(sessionId: string, streamId: string, seq: number): Uint8Array {
  const image = Buffer.alloc(300, seq);
  return encodeBrowserFrame(
    {
      sessionId,
      streamId,
      seq,
      ts: new Date().toISOString(),
      format: 'jpeg',
      size: image.byteLength,
      viewport: { width: 1280, height: 800 },
      url: 'http://localhost:8080/',
      title: 'Two servers',
    },
    image,
  );
}

function toolOutput(text: string): EventBody {
  return {
    type: 'tool.result',
    payload: {
      turnId: 't',
      toolCallId: 'c',
      status: 'completed',
      output: text,
      truncated: false,
      blobKey: null,
    },
  };
}

/** Uploads an artifact as the runner does, to one server. */
function uploadArtifact(
  server: RunningServer,
  sessionId: string,
  token: string,
  body: Buffer,
): Promise<number> {
  const path = runnerArtifactUploadPath(sessionId, {
    requestId: randomUUID(),
    name: 'report.txt',
    mediaType: 'text/plain',
    sha256: createHash('sha256').update(body).digest('hex'),
  });
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      new URL(path, server.url),
      {
        method: 'POST',
        agent: false,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/octet-stream',
          'content-length': body.length,
        },
      },
      (response) => {
        response.resume();
        response.on('end', () => {
          resolve(response.statusCode ?? 0);
        });
      },
    );
    request.on('error', reject);
    request.end(body);
  });
}

beforeAll(async () => {
  [redis, minio] = await Promise.all([startRedis(), startMinio()]);
  const bucket = `orch-${randomUUID().slice(0, 8)}`;
  const s3 = new S3Client({
    region: 'us-east-1',
    endpoint: `http://127.0.0.1:${String(minio.port)}`,
    forcePathStyle: true,
    credentials: { accessKeyId: MINIO_USER, secretAccessKey: MINIO_PASSWORD },
  });
  await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  s3.destroy();
  database = await createTestDatabase();
  const overrides = {
    ORCH_EVENT_BUS: 'redis',
    ORCH_REDIS_URL: `redis://127.0.0.1:${String(redis.port)}`,
    ORCH_BLOB_STORE: 's3',
    ORCH_S3_BUCKET: bucket,
    ORCH_S3_ENDPOINT: `http://127.0.0.1:${String(minio.port)}`,
    ORCH_S3_ACCESS_KEY_ID: MINIO_USER,
    ORCH_S3_SECRET_ACCESS_KEY: MINIO_PASSWORD,
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
  };
  configs = [testConfig(database.url, overrides), testConfig(database.url, overrides)];
  a = await startTestServer(configs[0] as AppConfig, provider);
  b = await startTestServer(configs[1] as AppConfig, provider);
  db = a.app.get<Db>(DATABASE);
  apiA = new ApiClient(a.url);
  apiB = new ApiClient(b.url);
  expect((await apiA.login()).status).toBe(200);
  expect((await apiB.login()).status).toBe(200);
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

afterAll(async () => {
  await b.close();
  await a.close();
  await database.drop();
  for (const config of configs) await rm(config.blob.dir, { recursive: true, force: true });
  redis.stop();
  minio.stop();
});

describe('two servers', () => {
  it('serves a viewer, commands, previews, prompts, streams and outputs on B for a runner on A', async () => {
    const { session, runner } = await attached(a, apiB);
    expect((await sandboxRow(session.sandboxId ?? '')).runner_server_id).toBe(serverId(a));

    // The session stream on B follows events stored by A, through Redis
    // (well before its 10 s safety re-read).
    const stream = new SseReader();
    cleanups.push(() => stream.close());
    await stream.open(`${b.url}/api/sessions/${session.id}/stream`, apiB.cookieHeader);
    const big = 'shared blob store '.repeat(400);
    await runner.emit(session.id, 3, [toolOutput(big)]);
    await waitFor(
      () => (stream.events.some((event) => event.seq === 3) ? true : undefined),
      'event of A on the stream of B',
      5000,
    );
    // Its full output went to S3 through A, and B serves it.
    const served = await apiB.request('GET', `/api/sessions/${session.id}/events/3/output`);
    expect(served.status).toBe(200);
    expect(await served.text()).toBe(big);

    // A prompt accepted by B reaches the runner on A.
    await apiB.json('POST', `/api/sessions/${session.id}/prompts`, { text: 'from B' });
    const prompt = await runner.nextCommand('session.prompt', 5000);
    expect(prompt.text).toBe('from B');

    // The viewer on B is handed over to A, which holds the runner.
    const viewer = new Viewer(b, apiB, session.id);
    expect(await viewer.opened).toBe(true);
    const streamId = await acceptStream(runner);
    await waitFor(() => (viewer.ready ? true : undefined), 'ready on the viewer of B');
    const sent = frame(session.id, streamId, 1);
    runner.socket?.send(sent, { binary: true });
    await waitFor(() => (viewer.frames.length > 0 ? true : undefined), 'frame on the viewer of B');
    expect(Buffer.compare(viewer.frames[0] ?? Buffer.alloc(0), Buffer.from(sent))).toBe(0);

    // A command posted to B is done by the runner on A.
    const commanded = apiB.request('POST', `/api/sessions/${session.id}/browser/commands`, {
      op: 'reload',
    });
    const reload = await nextBrowserRequest(runner, 'reload');
    runner.send({
      type: 'browser.response',
      requestId: reload.requestId,
      sessionId: session.id,
      result: { status: 'ok' },
    });
    expect((await commanded).status).toBe(204);

    // A workspace preview asked of B is answered by the runner on A.
    const tree = apiB.request('GET', `/api/sessions/${session.id}/workspace/tree`);
    const request = await waitFor(() => {
      const index = runner.received.findIndex((message) => message.type === 'workspace.request');
      if (index === -1) return undefined;
      return runner.received.splice(index, 1)[0] as WorkspaceRequestMessage;
    }, 'workspace request');
    runner.send({
      type: 'workspace.response',
      requestId: request.requestId,
      sessionId: session.id,
      result: {
        status: 'ok',
        response: { op: 'list', path: '', entries: [], truncated: false },
      },
    });
    const listing = await tree;
    expect(listing.status).toBe(200);
    expect(await listing.json()).toEqual({ path: '', entries: [], truncated: false });
  });

  it('forwards a request at most once, and answers itself when the other server is unreachable', async () => {
    const { session } = await attached(a, apiB);
    // Already forwarded: answered here, where no runner is connected.
    const looped = await apiB.request(
      'GET',
      `/api/sessions/${session.id}/workspace/tree`,
      undefined,
      { [FORWARDED_BY_HEADER]: 'another-server' },
    );
    expect(looped.status).toBe(503);
    expect(await looped.json()).toMatchObject({ code: 'runner_unavailable' });

    const registered = await db
      .selectFrom('server_instances')
      .select('url')
      .where('id', '=', serverId(a))
      .executeTakeFirstOrThrow();
    await db
      .updateTable('server_instances')
      .set({ url: 'http://127.0.0.1:1' })
      .where('id', '=', serverId(a))
      .execute();
    try {
      const unreachable = await apiB.request('GET', `/api/sessions/${session.id}/workspace/git`);
      expect(unreachable.status).toBe(503);
      expect(await unreachable.json()).toMatchObject({ code: 'runner_unavailable' });
      const viewer = new Viewer(b, apiB, session.id);
      expect(await viewer.opened).toBe(true);
      await waitFor(() => viewer.error, 'viewer error');
      expect(viewer.error).toBe('runner_unavailable');
    } finally {
      await db
        .updateTable('server_instances')
        .set({ url: registered.url })
        .where('id', '=', serverId(a))
        .execute();
    }
  });

  it('closes the connection on A when the runner reconnects to B, and moves its viewers', async () => {
    const { session, runner: first } = await attached(a, apiB, ['browser']);
    const sandboxId = session.sandboxId ?? '';
    const before = await sandboxRow(sandboxId);
    let closedWith: number | null = null;
    first.socket?.on('close', (code) => {
      closedWith = code;
    });
    const viewer = new Viewer(b, apiB, session.id);
    expect(await viewer.opened).toBe(true);
    await acceptStream(first);
    await waitFor(() => (viewer.ready ? true : undefined), 'ready through A');

    // The runner comes back on B while A still holds its old connection.
    const second = new FakeRunner(b.url, sandboxId, provider.tokenOf(sandboxId));
    cleanups.push(() => second.close());
    await second.connect([{ sessionId: session.id, lastSeq: 2 }], ['browser']);
    await waitFor(() => closedWith ?? undefined, 'old connection closed', 5000);
    expect(closedWith).toBe(4000);
    const after = await sandboxRow(sandboxId);
    expect(after.runner_connected).toBe(true);
    expect(after.runner_server_id).toBe(serverId(b));
    expect(after.runner_connection_id).not.toBe(before.runner_connection_id);
    // The old connection can no longer write, on any server.
    expect(
      await a.app.get(SandboxesService).runnerGrantRefusal({
        sandboxId,
        generation: before.generation,
        scopes: ['events'],
        connectionId: before.runner_connection_id ?? '',
      }),
    ).toBe('replaced');

    // The viewer held by A is told to retry, and its retry reaches B.
    await waitFor(() => (viewer.closed ? true : undefined), 'viewer of A closed', 15_000);
    expect(viewer.error).toBe('runner_unavailable');
    const again = new Viewer(b, apiB, session.id);
    expect(await again.opened).toBe(true);
    await acceptStream(second);
    await waitFor(() => (again.ready ? true : undefined), 'ready on B');
  });

  it('registers for redaction, on every server, the environment values another one served', async () => {
    const project = await apiB.json<{ id: string }>('POST', '/api/projects', {
      name: 'Environment on two servers',
      repoUrl: 'https://example.com/two/servers.git',
    });
    const value = `served-elsewhere-${randomUUID()}`;
    const key = configs[0]?.environmentKeys.current;
    if (key === undefined || key === null) throw new Error('No environment key');
    // Sealed straight into Postgres: no server of this process registered it.
    const sealed = sealValue(key, project.id, 'API_TOKEN', value);
    await db
      .insertInto('project_environment')
      .values({
        project_id: project.id,
        name: 'API_TOKEN',
        value_encrypted: sealed.sealed,
        key_id: sealed.keyId,
        value_length: value.length,
      })
      .execute();
    expect(secrets.redact(value)).toBe(value);
    // The signal of a server outside this process: only Redis delivers it here.
    const elsewhere = new RedisEventBus(
      configs[0]?.eventBus.kind === 'redis' ? configs[0].eventBus.url : '',
      configs[0]?.instanceId ?? '',
      new JsonLogger('error'),
    );
    cleanups.push(() => elsewhere.onModuleDestroy());
    await elsewhere.start();
    elsewhere.publish('project.environment', { projectId: project.id });
    await waitFor(
      () => (secrets.redact(value) === value ? undefined : true),
      'value registered from the signal',
    );
    expect(secrets.redact(`token=${value}`)).toBe('token=[redacted]');
  });

  it('records its runners again when its heartbeat recovers after others released them', async () => {
    const { session } = await attached(a, apiB, []);
    const sandboxId = session.sandboxId ?? '';
    // A's heartbeat goes stale (a pause, a database outage): B releases its runner.
    await waitFor(
      async () => {
        await db
          .updateTable('server_instances')
          .set({ heartbeat_at: sql<Date>`now() - interval '1 minute'` })
          .where('id', '=', serverId(a))
          .execute();
        await b.app.get(SandboxesService).releaseGoneRunners();
        return (await sandboxRow(sandboxId)).runner_connected ? undefined : true;
      },
      'runner released',
      15_000,
    );
    // A's row is still there; its next heartbeat sees it was stale.
    await waitFor(
      async () => {
        const row = await sandboxRow(sandboxId);
        return row.runner_connected && row.runner_server_id === serverId(a) ? true : undefined;
      },
      'runner recorded again',
      15_000,
    );
  });

  it('records its runner again when a release on a stale snapshot cleared it while it was live', async () => {
    const { session } = await attached(a, apiB, []);
    const sandboxId = session.sandboxId ?? '';
    // What B's release does when it read A's heartbeat before A recovered:
    // A's heartbeats are fresh from now on, so no rejoin ever happens.
    await db
      .updateTable('sandboxes')
      .set({ runner_connected: false, runner_server_id: null })
      .where('id', '=', sandboxId)
      .execute();
    await waitFor(
      async () => {
        const row = await sandboxRow(sandboxId);
        return row.runner_connected && row.runner_server_id === serverId(a) ? true : undefined;
      },
      'runner recorded again',
      25_000,
    );
  });

  it('lets a close win over a repair that captured the connection before it closed', async () => {
    const { session, runner } = await attached(a, apiB, []);
    const sandboxId = session.sandboxId ?? '';
    const sandboxes = a.app.get(SandboxesService);
    const disconnect = sandboxes.runnerDisconnected.bind(sandboxes);
    const repair = sandboxes.reassertRunners.bind(sandboxes);
    const disconnected = new Promise<void>((resolve) => {
      vi.spyOn(sandboxes, 'runnerDisconnected').mockImplementationOnce(async (grant) => {
        await disconnect(grant);
        resolve();
      });
    });
    // The repair took the open connection, then the socket closed and its
    // disconnect was written before the repair reached Postgres.
    vi.spyOn(sandboxes, 'reassertRunners').mockImplementationOnce(async (grants) => {
      await runner.close();
      await disconnected;
      return repair(grants);
    });
    try {
      // The repair of a liveness pass (private: called as the timer does).
      const gateway: unknown = a.app.get(RunnerGateway);
      await (gateway as { reassert(): Promise<void> }).reassert();
      expect(await sandboxRow(sandboxId)).toMatchObject({
        runner_connected: false,
        runner_server_id: null,
      });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('closes the viewers it forwarded when it stops', async () => {
    const { session, runner } = await attached(a, apiB, ['browser']);
    const front = await startTestServer({ ...(configs[0] as AppConfig) }, provider);
    let stopped = false;
    try {
      const client = new ApiClient(front.url);
      expect((await client.login()).status).toBe(200);
      const viewer = new Viewer(front, client, session.id);
      expect(await viewer.opened).toBe(true);
      await acceptStream(runner);
      await waitFor(() => (viewer.ready ? true : undefined), 'ready through the front server');
      const started = performance.now();
      await front.close();
      stopped = true;
      expect(performance.now() - started).toBeLessThan(5000);
      await waitFor(() => (viewer.closed ? true : undefined), 'viewer closed');
    } finally {
      if (!stopped) await front.close();
    }
  });

  it('never lets the blob cleanup of B delete what A is still writing', async () => {
    const { session } = await attached(a, apiB, []);
    const blobs = a.app.get<BlobStore>(BLOB_STORE);
    const putStream = blobs.putStream.bind(blobs);
    let started = false;
    let resume: () => void = () => undefined;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    vi.spyOn(blobs, 'putStream').mockImplementationOnce(async (key, size, data) => {
      started = true;
      await paused;
      await putStream(key, size, data);
    });
    const body = Buffer.from('written slowly on A');
    const uploaded = uploadArtifact(a, session.id, provider.tokenOf(session.sandboxId ?? ''), body);
    try {
      await waitFor(() => (started ? true : undefined), 'paused upload');
      // Both servers sweep due intents every 500 ms: the write's is leased.
      await sleep(1500);
      const intents = await db
        .selectFrom('blob_deletions')
        .select(['prefix', sql<boolean>`retry_at > now()`.as('leased')])
        .where('prefix', 'like', `sessions/${session.id}/%`)
        .execute();
      expect(intents).toEqual([expect.objectContaining({ leased: true })]);
    } finally {
      resume();
    }
    expect(await uploaded).toBe(201);
    const page = await apiB.json<{ artifacts: { id: string }[] }>(
      'GET',
      `/api/artifacts?sessionId=${session.id}`,
    );
    expect(page.artifacts).toHaveLength(1);
    // Stored on S3 by A, served by B.
    const content = await apiB.request(
      'GET',
      `/api/artifacts/${page.artifacts[0]?.id ?? ''}/content`,
    );
    expect(Buffer.from(await content.arrayBuffer()).equals(body)).toBe(true);
  });

  it('keeps a replaced connection refused after its replacement disconnects', async () => {
    const { session } = await attached(a, apiB, []);
    const sandboxId = session.sandboxId ?? '';
    const before = await sandboxRow(sandboxId);
    const replacement = new FakeRunner(b.url, sandboxId, provider.tokenOf(sandboxId));
    cleanups.push(() => replacement.close());
    await replacement.connect([{ sessionId: session.id, lastSeq: 2 }], []);
    // The replacement leaves before A heard of it (a lost signal).
    await replacement.close();
    await waitFor(
      async () => ((await sandboxRow(sandboxId)).runner_connected ? undefined : true),
      'replacement disconnected',
    );
    const older = {
      sandboxId,
      generation: before.generation,
      scopes: ['events' as const],
      connectionId: before.runner_connection_id ?? '',
    };
    const sandboxes = a.app.get(SandboxesService);
    expect(await sandboxes.runnerGrantRefusal(older)).toBe('replaced');
    expect((await sandboxes.runnerRefusals([older])).get(sandboxId)).toBe('replaced');
  });

  it('never lets a replaced connection fail its sandbox', async () => {
    const { session } = await attached(a, apiB, []);
    const sandboxId = session.sandboxId ?? '';
    const before = await sandboxRow(sandboxId);
    const replacement = new FakeRunner(b.url, sandboxId, provider.tokenOf(sandboxId));
    cleanups.push(() => replacement.close());
    await replacement.connect([{ sessionId: session.id, lastSeq: 2 }], []);
    const older = {
      sandboxId,
      generation: before.generation,
      scopes: ['events' as const],
      connectionId: before.runner_connection_id ?? '',
    };
    // A still takes its old connection for current: the signal has not arrived.
    expect(
      await a.app.get(SandboxesService).failUnsupported(older, 'unsupported', () => true),
    ).toBe(false);
    const sandbox = await db
      .selectFrom('sandboxes')
      .select('status')
      .where('id', '=', sandboxId)
      .executeTakeFirstOrThrow();
    expect(sandbox.status).toBe('running');
  });

  it('keeps the runners of the other servers when a server starts, and releases those of a gone one', async () => {
    const { session } = await attached(a, apiB, []);
    const sandboxId = session.sandboxId ?? '';
    const third = await startTestServer({ ...(configs[0] as AppConfig) }, provider);
    try {
      expect(await sandboxRow(sandboxId)).toMatchObject({
        runner_connected: true,
        runner_server_id: serverId(a),
      });
    } finally {
      await third.close();
    }
    // A server stopping removes itself from the registry.
    expect(
      await db
        .selectFrom('server_instances')
        .select('id')
        .where('id', '=', serverId(third))
        .execute(),
    ).toEqual([]);

    // A taken for gone: B releases its runner…
    await db.deleteFrom('server_instances').where('id', '=', serverId(a)).execute();
    await b.app.get(SandboxesService).releaseGoneRunners();
    expect(await sandboxRow(sandboxId)).toMatchObject({
      runner_connected: false,
      runner_server_id: null,
    });
    // …and A, still alive, registers again and records the runner it holds.
    await waitFor(
      async () => {
        const row = await sandboxRow(sandboxId);
        return row.runner_connected && row.runner_server_id === serverId(a) ? true : undefined;
      },
      'runner recorded again',
      15_000,
    );
  });
});
