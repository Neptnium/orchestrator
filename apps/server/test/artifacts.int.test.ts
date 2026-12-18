import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import {
  ARTIFACT_CATALOG_PATH,
  MAX_ARTIFACT_BYTES,
  MAX_ARTIFACTS_PER_SESSION,
  ArtifactPageSchema,
  ArtifactCatalogPageSchema,
  ArtifactSchema,
  ArtifactUploadErrorSchema,
  artifactBlobKey,
  runnerArtifactUploadPath,
  type Artifact,
  type Me,
  type ArtifactUploadErrorCode,
  type Project,
  type SessionDetail,
} from '@app/protocol';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { BLOB_STORE, type BlobStore } from '../src/blob/blob-store.js';
import { DATABASE, type Db } from '../src/db/database.js';
import type { RunningServer } from '../src/server.js';
import {
  ADMIN_PASSWORD,
  ApiClient,
  createTestDatabase,
  FakeRunner,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let config: ReturnType<typeof testConfig>;
let server: RunningServer;
let api: ApiClient;
let other: ApiClient;
let db: Db;
let blobs: BlobStore;
const provider = new StubSandboxProvider();
const runners: FakeRunner[] = [];
const bytes = Buffer.from('<script>alert(1)</script>');
const sessionBlobBudget = 128;
const digest = createHash('sha256').update(bytes).digest('hex');

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url, { ORCH_BLOB_MAX_SESSION_BYTES: String(sessionBlobBudget) });
  server = await startTestServer(config, provider);
  api = new ApiClient(server.url);
  await api.login();
  db = server.app.get<Db>(DATABASE);
  blobs = server.app.get<BlobStore>(BLOB_STORE);
  await db
    .insertInto('users')
    .values({
      id: randomUUID(),
      email: 'artifact-other@example.com',
      password_hash: await hashPassword('test-other-password'),
    })
    .execute();
  other = new ApiClient(server.url);
  expect((await other.login('artifact-other@example.com', 'test-other-password')).status).toBe(200);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const runner of runners.splice(0)) await runner.close();
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

async function session(projectId?: string) {
  const session = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'artifact-worker',
    driver: 'fake',
    projectId,
  });
  await waitForSandboxStart(api, session.id);
  const sandboxId = session.sandboxId ?? '';
  return { session, sandboxId, token: provider.tokenOf(sandboxId) };
}

function upload(
  sessionId: string,
  token: string,
  options: {
    requestId?: string;
    name?: string;
    sha256?: string;
    length?: number | null;
    body?: Buffer;
    mediaType?: string;
  } = {},
): Promise<{ status: number; body: unknown }> {
  const body = options.body ?? bytes;
  const length = options.length === null ? {} : { 'content-length': options.length ?? body.length };
  const path = runnerArtifactUploadPath(sessionId, {
    requestId: options.requestId ?? randomUUID(),
    name: options.name ?? 'report.html',
    mediaType: options.mediaType ?? 'text/html',
    sha256: options.sha256 ?? digest,
  });
  return new Promise((resolve, reject) => {
    const upload = httpRequest(
      new URL(path, server.url),
      {
        method: 'POST',
        agent: false,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/octet-stream',
          ...length,
        },
      },
      (response) => {
        response.setEncoding('utf8');
        let json = '';
        response.on('data', (chunk: string) => {
          json += chunk;
        });
        response.on('end', () => {
          resolve({ status: response.statusCode ?? 0, body: JSON.parse(json) });
        });
        response.on('error', reject);
      },
    );
    upload.on('error', reject);
    upload.write(body);
    upload.end();
  });
}

function expectError(
  result: Awaited<ReturnType<typeof upload>>,
  code: ArtifactUploadErrorCode,
  status: number,
) {
  expect(result.status).toBe(status);
  expect(ArtifactUploadErrorSchema.parse(result.body)).toMatchObject({ code, statusCode: status });
}

function key(artifact: Artifact) {
  return artifactBlobKey(artifact.sessionId, artifact.id);
}

it('pages visible artifacts across projects and filters on the stored metadata', async () => {
  const [project, secondProject] = await Promise.all(
    ['Rendering notes', 'Weather data'].map((name, index) =>
      api.json<Project>('POST', '/api/projects', {
        name,
        repoUrl: `https://example.com/catalog/${index}.git`,
        visibility: 'private',
      }),
    ),
  );
  if (!project?.organizationId || !secondProject) throw new Error('Expected catalog projects');
  const [rendering, weather, personal] = await Promise.all([
    session(project.id),
    session(secondProject.id),
    session(),
  ]);
  const [image, html, notes] = await Promise.all(
    (
      [
        [weather, 'ac1_% screenshot.png', 'image/png'],
        [rendering, 'ac1_% report.html', 'text/html'],
        [personal, 'ac1_ notes.md', 'text/markdown'],
      ] as const
    ).map(async ([worker, name, mediaType], index) => {
      const { body } = await upload(worker.session.id, worker.token, { name, mediaType });
      const artifact = ArtifactSchema.parse(body);
      await db
        .updateTable('artifacts')
        .set({ created_at: `2026-12-17T14:00:00.00000${3 - index}Z` })
        .where('id', '=', artifact.id)
        .execute();
      return artifact;
    }),
  );
  if (!image || !html || !notes) throw new Error('Expected catalog artifacts');
  const catalog = async (client: ApiClient, filters: Record<string, string> = {}) =>
    ArtifactCatalogPageSchema.parse(
      await client.json(
        'GET',
        `${ARTIFACT_CATALOG_PATH}?${new URLSearchParams({ name: 'AC1_', ...filters }).toString()}`,
      ),
    );
  const ids = (page: Awaited<ReturnType<typeof catalog>>) => page.artifacts.map(({ id }) => id);

  const first = await catalog(api, { limit: '1' });
  expect(first.artifacts).toMatchObject([
    { id: image.id, projectName: secondProject.name, sessionName: weather.session.name },
  ]);
  expect(first.nextCursor).toBe(`2026-12-17T14:00:00.000003Z,${image.id}`);
  const second = await catalog(api, { limit: '1', before: first.nextCursor ?? '' });
  expect(ids(second)).toEqual([html.id]);
  const last = await catalog(api, { limit: '1', before: second.nextCursor ?? '' });
  expect(ids(last)).toEqual([notes.id]);
  expect(last.nextCursor).toBeNull();
  expect(
    ids(await catalog(api, { projectId: project.id, sessionId: rendering.session.id })),
  ).toEqual([html.id]);
  expect(ids(await catalog(api, { projectId: 'none' }))).toEqual([notes.id]);
  expect(ids(await catalog(api, { name: 'AC1_%', mediaType: 'image/*' }))).toEqual([image.id]);
  expect(ids(await catalog(api, { mediaType: 'text/html' }))).toEqual([html.id]);
  expect(ids(await catalog(api, { name: 'AC1_%' }))).toEqual([image.id, html.id]);

  const owner = await api.json<Me>('GET', '/api/auth/me');
  const guest = await other.json<Me>('GET', '/api/auth/me');
  expect(await catalog(other, { projectId: project.id, limit: '1' })).toEqual({
    artifacts: [],
    nextCursor: null,
  });
  await db
    .insertInto('project_members')
    .values({
      project_id: project.id,
      organization_id: project.organizationId,
      user_id: guest.id,
      added_by: owner.id,
    })
    .execute();
  expect(ids(await catalog(other, { limit: '1' }))).toEqual([html.id]);
  expect((await catalog(other, { limit: '1' })).nextCursor).toBeNull();

  await db
    .insertInto('session_collaborators')
    .values({
      session_id: personal.session.id,
      user_id: guest.id,
      added_by: owner.id,
    })
    .execute();
  expect(ids(await catalog(other))).toEqual([html.id, notes.id]);
  await db.deleteFrom('project_members').where('project_id', '=', project.id).execute();
  expect(ids(await catalog(other))).toEqual([notes.id]);
  expect(ids(await catalog(other, { sessionId: rendering.session.id }))).toEqual([]);
  await db
    .deleteFrom('session_collaborators')
    .where('session_id', '=', personal.session.id)
    .execute();
  expect(await catalog(other)).toEqual({ artifacts: [], nextCursor: null });
});

it('streams bytes, deduplicates concurrent retries, and lists before an event arrives', async () => {
  const project = await api.json<Project>('POST', '/api/projects', {
    name: 'Artifact project',
    repoUrl: 'https://example.com/artifact/project.git',
  });
  const worker = await session(project.id);
  const options = { requestId: randomUUID(), name: `rapport "é"\r\n-${ADMIN_PASSWORD}.html` };
  const replies = await Promise.all([
    upload(worker.session.id, worker.token, options),
    upload(worker.session.id, worker.token, options),
  ]);
  expect(replies.map((reply) => reply.status).sort()).toEqual([200, 201]);
  const artifact = ArtifactSchema.parse(replies[0].body);
  expect(replies[1].body).toEqual(artifact);
  expect(artifact).toMatchObject({ size: bytes.length, sha256: digest, projectId: project.id });
  expect(artifact.name).toContain('[redacted]');
  expect(artifact.name).not.toContain(ADMIN_PASSWORD);
  expect(await blobs.get(key(artifact))).toEqual(bytes);

  const second = ArtifactSchema.parse((await upload(worker.session.id, worker.token)).body);
  const scope = `/api/artifacts?projectId=${project.id}&sessionId=${worker.session.id}&limit=1`;
  const page = ArtifactPageSchema.parse(await api.json('GET', scope));
  expect(page).toEqual({ artifacts: [second], hasMore: true });
  expect(ArtifactPageSchema.parse(await api.json('GET', `${scope}&before=${second.id}`))).toEqual({
    artifacts: [artifact],
    hasMore: false,
  });
  expect(ArtifactSchema.parse(await api.json('GET', `/api/artifacts/${artifact.id}`))).toEqual(
    artifact,
  );
  const viewer = await db
    .selectFrom('users')
    .select('id')
    .where('email', '=', 'artifact-other@example.com')
    .executeTakeFirstOrThrow();
  await db
    .updateTable('organization_members')
    .set({ role: 'viewer' })
    .where('user_id', '=', viewer.id)
    .execute();
  expect(await other.json('GET', scope)).toEqual(page);
  expect(await other.json('GET', `/api/artifacts/${artifact.id}`)).toEqual(artifact);
  expect((await other.request('GET', `/api/artifacts/${artifact.id}/content`)).status).toBe(403);
  expect((await other.request('DELETE', `/api/artifacts/${artifact.id}`)).status).toBe(403);

  const download = await api.request('GET', `/api/artifacts/${artifact.id}/content`);
  expect(download.status).toBe(200);
  expect(download.headers.get('content-type')).toBe('text/html');
  expect(download.headers.get('content-length')).toBe(String(bytes.length));
  expect(download.headers.get('content-disposition')).toMatch(
    /^attachment; filename="[^"\r\n]+"; filename\*=UTF-8''/,
  );
  expect(download.headers.get('x-content-type-options')).toBe('nosniff');
  expect(download.headers.get('content-security-policy')).toBe('sandbox');
  expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);

  const runner = new FakeRunner(server.url, worker.sandboxId, worker.token);
  runners.push(runner);
  await runner.connect([], ['artifacts']);
  await runner.nextCommand('session.attach');
  await runner.emit(worker.session.id, 2, [
    {
      type: 'artifact.created',
      payload: { artifact, toolCallId: null, turnId: null },
    },
  ]);
  expect((await api.request('DELETE', `/api/artifacts/${artifact.id}`)).status).toBe(204);
  await waitFor(
    async () => ((await blobs.get(key(artifact))) === null ? true : undefined),
    'artifact cleanup',
  );
  expect((await api.request('GET', `/api/artifacts/${artifact.id}/content`)).status).toBe(404);
});

it('refuses unauthorized, foreign, oversized, mismatched and unstoreable uploads', async () => {
  const worker = await session();
  const foreign = await session();
  expectError(await upload(worker.session.id, 'invalid-token'), 'unauthorized', 401);
  expectError(await upload(worker.session.id, foreign.token), 'not_found', 404);
  expectError(await upload(randomUUID(), foreign.token), 'not_found', 404);
  expectError(
    await upload(worker.session.id, worker.token, { length: MAX_ARTIFACT_BYTES + 1 }),
    'too_large',
    413,
  );
  expectError(
    await upload(worker.session.id, worker.token, { length: null }),
    'size_mismatch',
    400,
  );
  const requestId = randomUUID();
  expectError(
    await upload(worker.session.id, worker.token, { requestId, sha256: '0'.repeat(64) }),
    'digest_mismatch',
    422,
  );
  vi.spyOn(blobs, 'putStream').mockRejectedValueOnce(new Error('disk unavailable'));
  expectError(await upload(worker.session.id, worker.token, { requestId }), 'internal', 500);
  expect((await upload(worker.session.id, worker.token, { requestId })).status).toBe(201);
  expect(
    ArtifactPageSchema.parse(
      await api.json('GET', `/api/artifacts?projectId=none&sessionId=${worker.session.id}`),
    ).artifacts,
  ).toHaveLength(1);
});

it('reports a shared session byte quota refusal as a final upload error', async () => {
  const worker = await session();
  // Event output consumes the same session byte quota as an artifact.
  await blobs.put(
    `sessions/${worker.session.id}/events/quota-test/output.txt`,
    Buffer.alloc(sessionBlobBudget - bytes.length + 1),
  );
  expectError(await upload(worker.session.id, worker.token), 'limit_reached', 409);
  expect(await api.json('GET', `/api/artifacts?sessionId=${worker.session.id}`)).toEqual({
    artifacts: [],
    hasMore: false,
  });
});

it('enforces the per-session limit and rejects an upload to a closed session', async () => {
  const worker = await session();
  await db
    .insertInto('artifacts')
    .values(
      Array.from({ length: MAX_ARTIFACTS_PER_SESSION }, () => ({
        id: randomUUID(),
        request_id: randomUUID(),
        name: 'existing',
        session_id: worker.session.id,
        size: 0,
        media_type: 'text/plain',
        sha256: digest,
      })),
    )
    .execute();
  expectError(await upload(worker.session.id, worker.token), 'limit_reached', 409);
  await db
    .updateTable('sessions')
    .set({ status: 'stopped' })
    .where('id', '=', worker.session.id)
    .execute();
  expectError(await upload(worker.session.id, worker.token), 'session_closed', 410);
});

it.each(['foreign', 'size', 'digest', 'name', 'mediaType', 'missing blob'] as const)(
  'closes the runner connection for an artifact event with an invalid %s',
  async (field) => {
    const worker = await session();
    const owner = field === 'foreign' ? await session() : worker;
    const artifact = ArtifactSchema.parse((await upload(owner.session.id, owner.token)).body);
    if (field === 'missing blob') await blobs.deletePrefix(key(artifact));
    const ref = { ...artifact };
    if (field === 'size') ref.size++;
    if (field === 'digest') ref.sha256 = '0'.repeat(64);
    if (field === 'name') ref.name = 'forged.txt';
    if (field === 'mediaType') ref.mediaType = 'text/plain';
    const runner = new FakeRunner(server.url, worker.sandboxId, worker.token);
    runners.push(runner);
    await runner.connect([], ['artifacts']);
    await runner.nextCommand('session.attach');
    runner.send({
      type: 'events',
      sessionId: worker.session.id,
      events: [
        {
          type: 'artifact.created',
          seq: 2,
          ts: new Date().toISOString(),
          payload: { artifact: ref, turnId: null, toolCallId: null },
        },
      ],
    });
    await waitFor(
      () => (runner.socket?.readyState === 3 ? true : undefined),
      'runner protocol error',
    );
    expect(runner.received).toContainEqual(
      expect.objectContaining({ type: 'error', code: 'protocol_error' }),
    );
    expect(
      await db
        .selectFrom('session_events')
        .select('seq')
        .where('session_id', '=', worker.session.id)
        .where('type', '=', 'artifact.created')
        .execute(),
    ).toEqual([]);
  },
);

it('removes all artifact rows and blobs when the session is deleted', async () => {
  const worker = await session();
  const artifact = ArtifactSchema.parse((await upload(worker.session.id, worker.token)).body);
  await db
    .updateTable('sessions')
    .set({ status: 'stopped' })
    .where('id', '=', worker.session.id)
    .execute();
  expect((await api.request('DELETE', `/api/sessions/${worker.session.id}`)).status).toBe(204);
  expect((await api.request('GET', `/api/artifacts/${artifact.id}`)).status).toBe(404);
  await waitFor(
    async () => ((await blobs.get(key(artifact))) === null ? true : undefined),
    'session blob cleanup',
  );
});

it('accepts runner events while artifact bytes are still being uploaded', async () => {
  const worker = await session();
  const runner = new FakeRunner(server.url, worker.sandboxId, worker.token);
  runners.push(runner);
  await runner.connect([], ['artifacts']);
  await runner.nextCommand('session.attach');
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
  const reply = upload(worker.session.id, worker.token);
  try {
    await waitFor(() => (started ? true : undefined), 'paused artifact upload');
    await runner.emit(worker.session.id, 2, [
      {
        type: 'session.ready',
        payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
      },
    ]);
  } finally {
    resume();
    expect((await reply).status).toBe(201);
  }
});

it('drains a durable cleanup intent for a partial blob left by an interrupted upload', async () => {
  const worker = await session();
  const blobKey = artifactBlobKey(worker.session.id, randomUUID());
  const partial = join(config.blob.dir, '.staging', blobKey, randomUUID());
  await mkdir(dirname(partial), { recursive: true });
  await writeFile(partial, bytes.subarray(0, 3));
  await db.insertInto('blob_deletions').values({ prefix: blobKey }).execute();
  await waitFor(async () => {
    const row = await db
      .selectFrom('blob_deletions')
      .select('prefix')
      .where('prefix', '=', blobKey)
      .executeTakeFirst();
    return row === undefined ? true : undefined;
  }, 'interrupted artifact cleanup');
  await expect(readFile(partial)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects a runner-supplied script output key even when the file exists', async () => {
  const worker = await session();
  const artifact = ArtifactSchema.parse((await upload(worker.session.id, worker.token)).body);
  const runner = new FakeRunner(server.url, worker.sandboxId, worker.token);
  runners.push(runner);
  await runner.connect([], ['artifacts', 'scripts']);
  await runner.nextCommand('session.attach');
  runner.send({
    type: 'events',
    sessionId: worker.session.id,
    events: [
      {
        type: 'script.finished',
        seq: 2,
        ts: new Date().toISOString(),
        payload: {
          runId: 'setup-1',
          outcome: 'succeeded',
          exitCode: 0,
          durationMs: 1,
          output: '',
          truncated: true,
          blobKey: key(artifact),
        },
      },
    ],
  });
  await waitFor(
    () => (runner.socket?.readyState === 3 ? true : undefined),
    'runner protocol error',
  );
  expect(runner.received).toContainEqual(
    expect.objectContaining({ type: 'error', code: 'protocol_error' }),
  );
  expect(
    await db
      .selectFrom('session_events')
      .select('seq')
      .where('session_id', '=', worker.session.id)
      .where('type', '=', 'script.finished')
      .execute(),
  ).toEqual([]);
});

it('leaves the database available while ten artifact bodies are pending', async () => {
  const workers = [];
  for (let index = 0; index < 10; index++) workers.push(await session());
  const putStream = blobs.putStream.bind(blobs);
  let transfers = 0;
  let resume: () => void = () => undefined;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const put = vi.spyOn(blobs, 'putStream').mockImplementation(async (key, size, data) => {
    transfers++;
    await paused;
    await putStream(key, size, data);
  });
  const replies = workers.map((worker) => upload(worker.session.id, worker.token));
  try {
    await waitFor(() => (transfers === workers.length ? true : undefined), 'uploads in progress');
    const response = await fetch(`${server.url}/api/health`, {
      signal: AbortSignal.timeout(1_500),
    });
    expect(response.status).toBe(200);
  } finally {
    resume();
    const results = await Promise.all(replies);
    put.mockRestore();
    expect(results.every((reply) => reply.status === 201)).toBe(true);
  }
});

it('acknowledges a verified artifact event after its upload is deleted', async () => {
  const worker = await session();
  const options = { requestId: randomUUID() };
  const artifact = ArtifactSchema.parse(
    (await upload(worker.session.id, worker.token, options)).body,
  );
  expect((await api.request('DELETE', `/api/artifacts/${artifact.id}`)).status).toBe(204);
  await waitFor(
    async () => ((await blobs.get(key(artifact))) === null ? true : undefined),
    'deleted blob',
  );
  const runner = new FakeRunner(server.url, worker.sandboxId, worker.token);
  runners.push(runner);
  await runner.connect([], ['artifacts']);
  await runner.nextCommand('session.attach');
  runner.send({
    type: 'events',
    sessionId: worker.session.id,
    events: [
      {
        type: 'artifact.created',
        seq: 2,
        ts: new Date().toISOString(),
        payload: { artifact, toolCallId: null, turnId: null },
      },
      {
        type: 'session.ready',
        seq: 3,
        ts: new Date().toISOString(),
        payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
      },
    ],
  });
  await waitFor(
    () =>
      (runner.acked.get(worker.session.id) ?? 0) >= 3 || runner.socket?.readyState === 3
        ? true
        : undefined,
    'runner outcome for delayed artifact event',
  );
  expect(runner.acked.get(worker.session.id)).toBe(3);
  const retry = await upload(worker.session.id, worker.token, options);
  expect(retry).toEqual({ status: 200, body: artifact });
  expect((await api.request('GET', `/api/artifacts/${artifact.id}`)).status).toBe(404);
  expect(await api.json('GET', `/api/artifacts?sessionId=${worker.session.id}`)).toEqual({
    artifacts: [],
    hasMore: false,
  });
});

it('rechecks the live artifact limit when concurrent uploads publish', async () => {
  const worker = await session();
  await db
    .insertInto('artifacts')
    .values(
      Array.from({ length: MAX_ARTIFACTS_PER_SESSION - 1 }, () => ({
        id: randomUUID(),
        request_id: randomUUID(),
        name: 'existing',
        session_id: worker.session.id,
        size: 0,
        media_type: 'text/plain',
        sha256: digest,
      })),
    )
    .execute();
  const putStream = blobs.putStream.bind(blobs);
  let transfers = 0;
  let resume: () => void = () => undefined;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  vi.spyOn(blobs, 'putStream').mockImplementation(async (key, size, data) => {
    await putStream(key, size, data);
    transfers++;
    await paused;
  });
  const result = Promise.all([
    upload(worker.session.id, worker.token),
    upload(worker.session.id, worker.token),
  ]);
  let replies: Awaited<typeof result>;
  try {
    await waitFor(() => (transfers === 2 ? true : undefined), 'both uploads verified');
  } finally {
    resume();
    replies = await result;
  }
  expect(replies.map((reply) => reply.status).sort()).toEqual([201, 409]);
  expect(
    ArtifactUploadErrorSchema.parse(replies.find((reply) => reply.status === 409)?.body).code,
  ).toBe('limit_reached');
});
