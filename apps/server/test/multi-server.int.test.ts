// Two servers on one Postgres, with the Redis EventBus and the S3 blob store,
// as behind a load balancer: a runner connected to server A, and everything
// else (viewer, commands, previews, prompts, streams, outputs) on server B.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import {
  browserStreamPath,
  BrowserViewerMessageSchema,
  EGRESS_DECISION_PATH,
  encodeBrowserFrame,
  runnerArtifactUploadPath,
  runnerEnvironmentPath,
  SESSION_RECOVERY_CAPABILITY,
  type BrowserRequestMessage,
  type BrowserViewerMessage,
  type EventBody,
  type Project,
  type SessionDetail,
  type WorkspaceRequestMessage,
} from '@app/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import WebSocket from 'ws';
import { AgentLoginsService } from '../src/agent-accounts/agent-logins.service.js';
import { AuditService } from '../src/audit/audit.service.js';
import { BLOB_STORE, type BlobStore } from '../src/blob/blob-store.js';
import { EVENT_BUS, type EventBus } from '../src/bus/event-bus.js';
import { RedisEventBus } from '../src/bus/redis-event-bus.js';
import { JsonLogger } from '../src/common/logger.js';
import { secrets } from '../src/common/secrets.js';
import type { AppConfig } from '../src/config/config.js';
import { DATABASE, type Db, type Tx } from '../src/db/database.js';
import { EgressService } from '../src/egress/egress.service.js';
import { parseEnvironmentKey, sealFor, sealValue } from '../src/environment/environment-cipher.js';
import { EnvironmentService } from '../src/environment/environment.service.js';
import { organizationSecretScope } from '../src/environment/environment-store.js';
import { OrganizationSecretsService } from '../src/environment/organization-secrets.service.js';
import { ExternalSecrets, SealedSecretsProvider } from '../src/environment/secrets-provider.js';
import { GitLabConnections } from '../src/gitlab/gitlab-connections.service.js';
import { FORWARDED_BY_HEADER } from '../src/instances/forwarding.js';
import { ServerInstances } from '../src/instances/server-instances.service.js';
import { OrganizationPoliciesService } from '../src/organizations/organization-policies.service.js';
import { RunnerGateway } from '../src/runner-gateway/runner-gateway.js';
import { ProjectSandboxImages } from '../src/sandbox/project-sandbox-images.service.js';
import { RepositoryBuildContext } from '../src/sandbox/repository-build-context.js';
import type { SandboxImageBuild } from '../src/sandbox/sandbox-provider.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import type { RunningServer } from '../src/server.js';
import {
  sealConnectionSecret,
  SourceControlSecrets,
} from '../src/source-control/source-control-secrets.js';
import { SsoProvidersService } from '../src/sso/sso-providers.service.js';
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
const provider = Object.assign(new StubSandboxProvider(), {
  buildImage: (_spec: SandboxImageBuild, _base: string, _signal: AbortSignal) =>
    Promise.resolve({ image: 'fake-image', cached: false }),
});
let redis: TestContainer;
let minio: TestContainer;
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let configs: AppConfig[] = [];
let a: RunningServer;
let b: RunningServer;
let apiA: ApiClient;
let apiB: ApiClient;
let db: Db;
let credentialDirectory: string;
const cleanups: (() => Promise<unknown>)[] = [];

function barrier(): { promise: Promise<void>; resolve: () => void } {
  let release = (): void => {
    throw new Error('Barrier was not initialized');
  };
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, resolve: release };
}

async function replaceDuringRotation(
  table: string,
  write: (tx: Tx) => Promise<unknown>,
  rotate: () => Promise<void>,
): Promise<void> {
  let running: Promise<void> | undefined;
  try {
    await db.transaction().execute(async (tx) => {
      await write(tx);
      running = rotate();
      await waitFor(async () => {
        const { rows } = await sql`
          select pid from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
            and query like ${`update "${table}"%`}
        `.execute(db);
        return rows.length > 0 ? true : undefined;
      }, `rotation waiting on ${table}`);
    });
  } finally {
    await running;
  }
}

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
  projectId?: string,
): Promise<{ session: SessionDetail; runner: FakeRunner }> {
  const session = await client.json<SessionDetail>('POST', '/api/sessions', {
    name: 'two servers',
    projectId,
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
  credentialDirectory = await mkdtemp(join(tmpdir(), 'orch-multi-egress-'));
  const overrides = {
    ORCH_EVENT_BUS: 'redis',
    ORCH_REDIS_URL: `redis://127.0.0.1:${String(redis.port)}`,
    ORCH_BLOB_STORE: 's3',
    ORCH_S3_BUCKET: bucket,
    ORCH_S3_ENDPOINT: `http://127.0.0.1:${String(minio.port)}`,
    ORCH_S3_ACCESS_KEY_ID: MINIO_USER,
    ORCH_S3_SECRET_ACCESS_KEY: MINIO_PASSWORD,
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
    ORCH_EGRESS_TOKEN_FILE: join(credentialDirectory, 'proxy-token'),
    ORCH_EGRESS_PROXY_URL: 'http://127.0.0.1:3128',
    ORCH_SANDBOX_DOCKERFILE_BUILDS: 'true',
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
  await rm(credentialDirectory, { recursive: true, force: true });
  for (const config of configs) await rm(config.blob.dir, { recursive: true, force: true });
  redis.stop();
  minio.stop();
});

describe('two servers', () => {
  it('authenticates the same egress proxy and queues one denial across replicas', async () => {
    const configA = configs[0] as AppConfig;
    const configB = configs[1] as AppConfig;
    const file = join(credentialDirectory, 'proxy-token');
    const token = (await readFile(file, 'utf8')).trim();
    configA.egress.mode = configB.egress.mode = 'restricted';
    const address = '10.82.2.3';
    cleanups.push(async () => {
      configA.egress.mode = configB.egress.mode = 'open';
      provider.restrictedAddresses.delete(address);
      await Promise.resolve();
    });
    await b.app.get(EgressService).start();
    const { session } = await attached(a, apiA);
    provider.restrictedAddresses.set(address, session.sandboxId ?? '');
    const payload = { address, host: 'blocked.example.test', port: 443 };
    const headers = { authorization: `Bearer ${token}` };
    const poll = () =>
      Promise.all([
        apiA.request('POST', EGRESS_DECISION_PATH, payload, headers),
        apiB.request('POST', EGRESS_DECISION_PATH, payload, headers),
      ]);
    const notices = () =>
      db
        .selectFrom('runner_commands')
        .select('id')
        .where('session_id', '=', session.id)
        .where('kind', '=', 'session.network_denied')
        .execute();
    for (const response of await poll()) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ allow: false, reason: 'not_allowed' });
    }
    expect(await notices()).toHaveLength(1);
    await db
      .updateTable('egress_denial_notices')
      .set({ expires_at: sql<Date>`now()` })
      .where('sandbox_id', '=', session.sandboxId ?? '')
      .execute();
    for (const response of await poll()) expect(response.status).toBe(200);
    expect(await notices()).toHaveLength(2);
  });

  it('claims a recovered agent sign-in start and its eventual cleanup once', async () => {
    const loginsA = a.app.get(AgentLoginsService);
    const loginsB = b.app.get(AgentLoginsService);
    await Promise.all([loginsA.stop(), loginsB.stop()]);
    cleanups.push(async () => {
      loginsA.start();
      loginsB.start();
      await Promise.resolve();
    });
    const login = await apiA.json<{ id: string }>('POST', '/api/agent-accounts/logins', {
      agent: 'codex',
    });
    const running = provider.states.get(login.id);
    if (running?.status !== 'running') throw new Error('Fake sign-in did not start');
    provider.states.set(login.id, { ...running, status: 'created' });
    const start = provider.start.bind(provider);
    const unblockStart = barrier();
    const enteredStart = barrier();
    let starts = 0;
    const starting = vi.spyOn(provider, 'start').mockImplementation(async (id) => {
      if (id === login.id && ++starts === 1) {
        enteredStart.resolve();
        await unblockStart.promise;
      }
      await start(id);
    });
    const pendingStart = loginsA.tick();
    try {
      await enteredStart.promise;
      await loginsB.tick();
    } finally {
      unblockStart.resolve();
      await pendingStart;
      starting.mockRestore();
    }
    expect(starts).toBe(1);
    expect(provider.states.get(login.id)?.status).toBe('running');

    // Simulates a replica that committed cancellation and exited before its cleanup pass.
    await b.app
      .get<Db>(DATABASE)
      .updateTable('agent_logins')
      .set({ status: 'cancelled' })
      .where('id', '=', login.id)
      .execute();
    const remove = provider.remove.bind(provider);
    const unblockRemove = barrier();
    const enteredRemove = barrier();
    let removals = 0;
    const removing = vi.spyOn(provider, 'remove').mockImplementation(async (id, options) => {
      if (id === login.id && ++removals === 1) {
        enteredRemove.resolve();
        await unblockRemove.promise;
      }
      await remove(id, options);
    });
    const pendingRemove = loginsA.tick();
    try {
      await enteredRemove.promise;
      await loginsB.tick();
    } finally {
      unblockRemove.resolve();
      await pendingRemove;
      removing.mockRestore();
    }
    expect(removals).toBe(1);
    expect(provider.states.has(login.id)).toBe(false);

    const { account_id: accountId } = await db
      .selectFrom('agent_logins')
      .select('account_id')
      .where('id', '=', login.id)
      .executeTakeFirstOrThrow();
    if (accountId === null) throw new Error('Fake sign-in has no account');
    await db
      .updateTable('agent_accounts')
      .set({ removing: true })
      .where('id', '=', accountId)
      .execute();
    const removeHome = provider.removeAgentHome.bind(provider);
    const enteredHome = barrier();
    const unblockHome = barrier();
    let homeRemovals = 0;
    const removingHome = vi.spyOn(provider, 'removeAgentHome').mockImplementation(async (id) => {
      if (id === accountId && ++homeRemovals === 1) {
        enteredHome.resolve();
        await unblockHome.promise;
      }
      await removeHome(id);
    });
    const pendingHome = loginsA.tick();
    try {
      await enteredHome.promise;
      await loginsB.tick();
    } finally {
      unblockHome.resolve();
      await pendingHome;
      removingHome.mockRestore();
    }
    expect(homeRemovals).toBe(1);
    expect(
      await db
        .selectFrom('agent_accounts')
        .select('id')
        .where('id', '=', accountId)
        .executeTakeFirst(),
    ).toBeUndefined();
  });

  it('serializes Dockerfile preparation for the same project and context', async () => {
    const project = await apiA.json<{ id: string }>('POST', '/api/projects', {
      name: 'Shared image build',
      repoUrl: 'https://example.com/image/project.git',
    });
    const [{ session: first }, { session: second }] = await Promise.all([
      attached(a, apiA, [], project.id),
      attached(b, apiB, [], project.id),
    ]);
    const repoA = vi
      .spyOn(a.app.get(RepositoryBuildContext), 'read')
      .mockResolvedValue(Buffer.from('same context'));
    const repoB = vi
      .spyOn(b.app.get(RepositoryBuildContext), 'read')
      .mockResolvedValue(Buffer.from('same context'));
    const entered = barrier();
    const release = barrier();
    let active = 0;
    let parallel = false;
    let cached = false;
    const build = vi.spyOn(provider, 'buildImage').mockImplementation(async () => {
      const reused = cached;
      if (!reused) {
        active++;
        parallel ||= active > 1;
        entered.resolve();
        await release.promise;
        cached = true;
        active--;
      }
      return { image: 'fake-image', cached: reused };
    });
    const prepare = (server: RunningServer, session: SessionDetail) => {
      const logs: string[] = [];
      return server.app
        .get(ProjectSandboxImages)
        .prepare(
          {
            id: session.sandboxId ?? '',
            image: 'fake-base',
            image_source: { kind: 'dockerfile', branch: 'main', path: 'Dockerfile' },
          },
          AbortSignal.timeout(6000),
          (log) => logs.push(log.status),
        )
        .then((image) => ({ image, logs }));
    };
    const preparingA = prepare(a, first);
    try {
      await entered.promise;
      const preparingB = prepare(b, second);
      await waitFor(() => (repoB.mock.calls.length > 0 ? true : undefined), 'second build context');
      await sleep(100);
      release.resolve();
      expect(await Promise.all([preparingA, preparingB])).toEqual([
        { image: 'fake-image', logs: ['built'] },
        { image: 'fake-image', logs: ['cached'] },
      ]);
      expect(parallel).toBe(false);
    } finally {
      release.resolve();
      await preparingA.catch(() => undefined);
      build.mockRestore();
      repoA.mockRestore();
      repoB.mockRestore();
    }
  });

  it('uses the GitLab grant another replica committed after the previous read', async () => {
    const connection = await apiA.json<{ id: string }>(
      'POST',
      '/api/source-control/gitlab/applications',
      {
        applicationId: 'a'.repeat(64),
        secret: ['gloas', 'b'.repeat(64)].join('-'),
      },
    );
    const key = configs[0]?.environmentKeys.current;
    if (!key) throw new Error('No environment key');
    const setGrant = (server: RunningServer, accessToken: string) =>
      server.app
        .get<Db>(DATABASE)
        .transaction()
        .execute(async (tx) => {
          for (const [name, value] of Object.entries({
            access_token: accessToken,
            refresh_token: randomUUID(),
            oauth_grant: JSON.stringify({ expiresAt: Date.now() + 3_600_000, redirectUri: '' }),
          })) {
            const { sealed, keyId } = sealConnectionSecret(key, connection.id, name, value);
            await tx
              .insertInto('source_control_secrets')
              .values({ connection_id: connection.id, name, sealed, key_id: keyId })
              .onConflict((conflict) =>
                conflict.columns(['connection_id', 'name']).doUpdateSet({ sealed, key_id: keyId }),
              )
              .execute();
          }
        });
    const old = randomUUID();
    await setGrant(a, old);
    const tokens = a.app.get(GitLabConnections).tokenSource(connection.id);
    expect(await tokens.accessToken()).toBe(old);
    const latest = randomUUID();
    await setGrant(b, latest);
    expect(await tokens.accessToken()).toBe(latest);
  });

  it.each(['project', 'organization'] as const)(
    'redacts a replaced %s environment value without a wake-up or the key for every snapshot',
    async (source) => {
      const project = await apiA.json<Project>('POST', '/api/projects', {
        name: 'Redaction after a missed signal',
        repoUrl: 'https://example.com/redaction/project.git',
      });
      const { session, runner } = await attached(b, apiB, [], project.id);
      const key = configs[0]?.environmentKeys.current;
      if (!key) throw new Error('No environment key');
      const value = `sandbox-environment-${randomUUID()}`;
      const organizationId = project.organizationId;
      if (organizationId === undefined) throw new Error('Project has no organization');
      const scope =
        source === 'organization' ? organizationSecretScope(organizationId) : project.id;
      const sealed = sealValue(key, scope, 'API_TOKEN', value);
      const columns = {
        name: 'API_TOKEN',
        value_encrypted: sealed.sealed,
        key_id: sealed.keyId,
        value_length: value.length,
      };
      if (source === 'organization') {
        await db
          .insertInto('organization_secrets')
          .values({ organization_id: organizationId, ...columns })
          .execute();
        cleanups.push(async () => {
          await db
            .deleteFrom('organization_secrets')
            .where('organization_id', '=', organizationId)
            .where('name', '=', columns.name)
            .execute();
        });
      } else {
        await db
          .insertInto('project_environment')
          .values({ project_id: project.id, ...columns })
          .execute();
      }
      const add = secrets.add.bind(secrets);
      const local = vi.spyOn(secrets, 'add').mockImplementation((secret) => {
        if (secret !== value) add(secret);
      });
      const bus = a.app.get<EventBus>(EVENT_BUS);
      const publish = bus.publish.bind(bus);
      const messages = vi.spyOn(bus, 'publish').mockImplementation((topic, signal) => {
        if (topic !== 'project.environment') publish(topic, signal);
      });
      try {
        const response = await apiA.request(
          'POST',
          runnerEnvironmentPath(session.id),
          {
            requestId: randomUUID(),
          },
          { authorization: `Bearer ${provider.tokenOf(session.sandboxId ?? '')}` },
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ variables: [{ name: 'API_TOKEN', value }] });
      } finally {
        messages.mockRestore();
        local.mockRestore();
      }
      const replica = b.app.get<Db>(DATABASE);
      if (source === 'organization') {
        const replacement = randomUUID();
        const sealedReplacement = sealValue(key, scope, columns.name, replacement);
        await replica
          .updateTable('organization_secrets')
          .set({ value_encrypted: sealedReplacement.sealed, value_length: replacement.length })
          .where('organization_id', '=', organizationId)
          .where('name', '=', columns.name)
          .execute();
      } else {
        await replica
          .deleteFrom('project_environment')
          .where('project_id', '=', project.id)
          .execute();
      }
      const retiredKey = parseEnvironmentKey(randomBytes(32).toString('base64'));
      const unreadable = sealValue(retiredKey, project.id, 'OLD_VALUE', randomUUID());
      await db
        .insertInto('sandbox_environment_redactions')
        .values({
          sandbox_id: session.sandboxId ?? '',
          project_id: project.id,
          name: 'OLD_VALUE',
          fingerprint: createHash('sha256').update(unreadable.sealed).digest('hex'),
          value_encrypted: unreadable.sealed,
          key_id: unreadable.keyId,
        })
        .execute();
      expect(secrets.redact(value)).toBe(value);
      runner.send({
        type: 'events',
        sessionId: session.id,
        events: [{ ...toolOutput(value), seq: 3, ts: new Date().toISOString() }],
      });
      await waitFor(
        () =>
          runner.acked.get(session.id) === 3 || runner.socket?.readyState === WebSocket.CLOSED
            ? true
            : undefined,
        'event acknowledged or socket closed',
      );
      expect(runner.acked.get(session.id)).toBe(3);
      const event = await db
        .selectFrom('session_events')
        .select('payload')
        .where('session_id', '=', session.id)
        .where('seq', '=', 3)
        .executeTakeFirstOrThrow();
      expect(
        JSON.stringify(event.payload).includes(value),
        'stored output contains the delivered value',
      ).toBe(false);
      expect(event.payload).toMatchObject({ output: '[redacted]' });
    },
  );

  it('preserves same-key edits committed during startup resealing on another replica', async () => {
    const config = configs[1] as AppConfig;
    const before = config.environmentKeys;
    const former = parseEnvironmentKey(randomBytes(32).toString('base64'));
    config.environmentKeys = { ...before, previous: [former, ...before.previous] };
    const environments = new EnvironmentService(
      b.app.get<Db>(DATABASE),
      config,
      b.app.get(OrganizationPoliciesService),
      b.app.get<EventBus>(EVENT_BUS),
      new JsonLogger('error'),
      b.app.get(AuditService),
      b.app.get(ExternalSecrets),
      new SealedSecretsProvider(config.environmentKeys),
      b.app.get(OrganizationSecretsService),
    );
    try {
      const project = await apiA.json<{ id: string }>('POST', '/api/projects', {
        name: 'Rotation race',
        repoUrl: 'https://example.com/rotation/project.git',
      });
      const envName = 'ROTATION_TEST';
      const oldEnv = sealValue(former, project.id, envName, randomUUID());
      const newEnv = sealValue(former, project.id, envName, randomUUID());
      await db
        .insertInto('project_environment')
        .values({
          project_id: project.id,
          name: envName,
          key_id: former.id,
          value_encrypted: oldEnv.sealed,
          value_length: 36,
        })
        .execute();
      await replaceDuringRotation(
        'project_environment',
        (tx) =>
          tx
            .updateTable('project_environment')
            .set({ value_encrypted: newEnv.sealed })
            .where('project_id', '=', project.id)
            .where('name', '=', envName)
            .execute(),
        () => environments.start(),
      );
      expect(
        (
          await db
            .selectFrom('project_environment')
            .select('value_encrypted')
            .where('project_id', '=', project.id)
            .where('name', '=', envName)
            .executeTakeFirstOrThrow()
        ).value_encrypted,
      ).toEqual(newEnv.sealed);

      const connection = await apiA.json<{ id: string }>(
        'POST',
        '/api/source-control/gitlab/applications',
        {
          baseUrl: 'https://rotation.example.test',
          applicationId: 'c'.repeat(64),
          secret: ['gloas', 'd'.repeat(64)].join('-'),
        },
      );
      const secretName = 'access_token';
      const oldGrant = sealConnectionSecret(former, connection.id, secretName, randomUUID());
      const newGrant = sealConnectionSecret(former, connection.id, secretName, randomUUID());
      await db
        .insertInto('source_control_secrets')
        .values({
          connection_id: connection.id,
          name: secretName,
          key_id: former.id,
          sealed: oldGrant.sealed,
        })
        .execute();
      await replaceDuringRotation(
        'source_control_secrets',
        (tx) =>
          tx
            .updateTable('source_control_secrets')
            .set({ sealed: newGrant.sealed })
            .where('connection_id', '=', connection.id)
            .where('name', '=', secretName)
            .execute(),
        () => b.app.get(SourceControlSecrets).start(),
      );
      expect(
        (
          await db
            .selectFrom('source_control_secrets')
            .select('sealed')
            .where('connection_id', '=', connection.id)
            .where('name', '=', secretName)
            .executeTakeFirstOrThrow()
        ).sealed,
      ).toEqual(newGrant.sealed);

      const id = randomUUID();
      const aad = `${id}\0client_secret`;
      const oldSso = sealFor('sso', former, aad, randomUUID());
      const newSso = sealFor('sso', former, aad, randomUUID());
      await db
        .insertInto('sso_providers')
        .values({
          id,
          slug: 'rotation-test',
          display_name: 'Rotation test',
          issuer: 'https://sso.example.test',
          client_id: 'test-client',
          client_secret_key_id: former.id,
          client_secret_sealed: oldSso.sealed,
        })
        .execute();
      await replaceDuringRotation(
        'sso_providers',
        (tx) =>
          tx
            .updateTable('sso_providers')
            .set({ client_secret_sealed: newSso.sealed })
            .where('id', '=', id)
            .execute(),
        () => b.app.get(SsoProvidersService).start(),
      );
      expect(
        (
          await db
            .selectFrom('sso_providers')
            .select('client_secret_sealed')
            .where('id', '=', id)
            .executeTakeFirstOrThrow()
        ).client_secret_sealed,
      ).toEqual(newSso.sealed);
    } finally {
      environments.onModuleDestroy();
      config.environmentKeys = before;
    }
  });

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

  it('recovers a lost runner buffer when the runner reconnects through another server', async () => {
    const { session, runner: old } = await attached(a, apiB, [SESSION_RECOVERY_CAPABILITY]);
    const sandboxId = session.sandboxId ?? '';
    const before = await sandboxRow(sandboxId);
    expect(before.runner_server_id).toBe(serverId(a));

    const replacement = new FakeRunner(b.url, sandboxId, provider.tokenOf(sandboxId));
    cleanups.push(() => replacement.close());
    await replacement.connect([], [SESSION_RECOVERY_CAPABILITY], [session.id]);
    expect(replacement.acked.get(session.id)).toBe(3);
    expect(await replacement.nextCommand('session.attach')).toMatchObject({
      nextSeq: 4,
      recovery: true,
    });
    expect((await sandboxRow(sandboxId)).runner_server_id).toBe(serverId(b));
    expect(
      await a.app.get(SandboxesService).runnerGrantRefusal({
        sandboxId,
        generation: before.generation,
        scopes: ['events'],
        connectionId: before.runner_connection_id ?? '',
      }),
    ).toBe('replaced');
    await waitFor(
      () => (old.socket?.readyState === WebSocket.CLOSED ? true : undefined),
      'old runner closed on server A',
    );

    await replacement.emit(session.id, 4, [
      {
        type: 'session.ready',
        payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
      },
    ]);
    const events = await db
      .selectFrom('session_events')
      .select(['seq', 'type'])
      .where('session_id', '=', session.id)
      .orderBy('seq')
      .execute();
    expect(events).toEqual([
      { seq: 1, type: 'session.created' },
      { seq: 2, type: 'session.ready' },
      { seq: 3, type: 'session.recovering' },
      { seq: 4, type: 'session.ready' },
    ]);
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
      await a.app
        .get(SandboxesService)
        .failUnsupported(older, session.id, 'unsupported', () => true),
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
