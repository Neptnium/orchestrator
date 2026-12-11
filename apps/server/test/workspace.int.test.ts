import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  MAX_WORKSPACE_REQUESTS_IN_FLIGHT,
  WorkspaceApiErrorSchema,
  WorkspaceFileSchema,
  WorkspaceGitSummarySchema,
  WorkspaceListingSchema,
  type SessionDetail,
  type WorkspaceRequestMessage,
  type WorkspaceRpcResult,
} from '@app/protocol';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { secrets } from '../src/common/secrets.js';
import type { RunningServer } from '../src/server.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

const marker = 'server-only-workspace-redaction-fixture';
const provider = new StubSandboxProvider();
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let config: ReturnType<typeof testConfig>;
let server: RunningServer;
let api: ApiClient;
let session: SessionDetail;
let base: string;
let runner: FakeRunner;

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  server = await startTestServer(config, provider);
  api = new ApiClient(server.url);
  expect((await api.login()).status).toBe(200);
  secrets.add(marker);
});

beforeEach(async () => {
  session = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'Workspace integration',
  });
  base = `/api/sessions/${session.id}/workspace`;
  await waitForSandboxStart(api, session.id);
  runner = new FakeRunner(server.url, session.sandboxId!, provider.tokenOf(session.sandboxId!));
});

afterEach(async () => {
  await runner.close();
  await api.request('POST', `/api/sessions/${session.id}/stop`);
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

async function nextRequest(): Promise<WorkspaceRequestMessage> {
  return waitFor(() => {
    const index = runner.received.findIndex((message) => message.type === 'workspace.request');
    if (index === -1) return undefined;
    return runner.received.splice(index, 1)[0] as WorkspaceRequestMessage;
  }, 'workspace request');
}

function reply(request: WorkspaceRequestMessage, result: WorkspaceRpcResult): void {
  runner.send({
    type: 'workspace.response',
    requestId: request.requestId,
    sessionId: request.sessionId,
    result,
  });
}

async function expectError(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  expect(WorkspaceApiErrorSchema.parse(await response.json())).toMatchObject({
    statusCode: status,
    code,
  });
}

const emptyTree = {
  status: 'ok',
  response: { op: 'list', path: '', entries: [], truncated: false },
} as const satisfies WorkspaceRpcResult;

it('relays three REST operations, correlates responses and applies server-only redaction', async () => {
  await runner.connect([], ['workspace.rpc']);
  const before = await api.json('GET', `/api/sessions/${session.id}/events`);
  const treeReply = api.request('GET', `${base}/tree`);
  const treeRequest = await nextRequest();
  expect(treeRequest).toMatchObject({ sessionId: session.id, request: { op: 'list', path: '' } });

  const fileReply = api.request('GET', `${base}/file?path=README&maxBytes=80`);
  const file = await nextRequest();
  expect(file.request).toEqual({ op: 'read', path: 'README', maxBytes: 80 });
  reply(
    { ...file, sessionId: randomUUID() },
    { status: 'error', error: { code: 'internal', message: 'wrong session' } },
  );
  reply(file, {
    status: 'ok',
    response: {
      op: 'read',
      path: 'README',
      size: 60,
      kind: 'text',
      content: `Known value: ${marker}`,
      truncated: false,
      git: 'modified',
    },
  });
  const preview = await fileReply;
  expect(preview.status).toBe(200);
  expect(preview.headers.get('cache-control')).toBe('no-store');
  expect(WorkspaceFileSchema.parse(await preview.json())).toMatchObject({
    content: 'Known value: [redacted]',
    git: 'modified',
  });

  reply(treeRequest, {
    status: 'ok',
    response: {
      op: 'list',
      path: '',
      entries: [
        { name: 'README', type: 'file', size: 60, git: 'modified' },
        { name: marker, type: 'file', size: 30, git: 'new' },
      ],
      truncated: false,
    },
  });
  const tree = await treeReply;
  expect(tree.status).toBe(200);
  expect(WorkspaceListingSchema.parse(await tree.json()).entries.map(({ name }) => name)).toEqual([
    'README',
  ]);

  const summaryReply = api.request('GET', `${base}/git`);
  const summary = await nextRequest();
  expect(summary.request).toEqual({ op: 'git_summary' });
  reply(summary, {
    status: 'ok',
    response: {
      op: 'git_summary',
      isRepository: true,
      branch: `topic/${marker}`,
      headCommit: 'abc',
      upstream: 'origin/topic',
      ahead: 1,
      behind: 0,
      changedFiles: 1,
      changes: { modified: 1, new: 0, deleted: 0, conflicted: 0 },
    },
  });
  const branch = await summaryReply;
  expect(branch.status).toBe(200);
  expect(WorkspaceGitSummarySchema.parse(await branch.json())).toMatchObject({
    branch: 'topic/[redacted]',
    changedFiles: 1,
  });

  await expectError(await api.request('GET', `${base}/file?path=${marker}`), 404, 'not_found');
  await expectError(
    await api.request('GET', `${base}/tree?path=../private`),
    400,
    'invalid_request',
  );
  expect(runner.received.some((message) => message.type === 'workspace.request')).toBe(false);
  expect(await api.json('GET', `/api/sessions/${session.id}/events`)).toEqual(before);
});

it('requires authentication and reports absent and incompatible runners', async () => {
  expect((await new ApiClient(server.url).request('GET', `${base}/tree`)).status).toBe(401);
  await expectError(await api.request('GET', `${base}/tree`), 503, 'runner_unavailable');
  await runner.connect();
  await expectError(await api.request('GET', `${base}/git`), 501, 'unsupported');
  expect(runner.received.some((message) => message.type === 'workspace.request')).toBe(false);
});

it('times out, drops late replies and accepts a subsequent request', async () => {
  await runner.connect([], ['workspace.rpc']);
  const response = api.request('GET', `${base}/tree`);
  const timedOut = await nextRequest();
  await expectError(await response, 504, 'timeout');
  const subsequent = api.request('GET', `${base}/tree`);
  const request = await nextRequest();
  reply(timedOut, { status: 'error', error: { code: 'internal', message: 'late' } });
  reply(request, emptyTree);
  expect((await subsequent).status).toBe(200);
});

it('limits pending requests per socket and fails them when the socket closes', async () => {
  await runner.connect([], ['workspace.rpc']);
  const pending = Array.from({ length: MAX_WORKSPACE_REQUESTS_IN_FLIGHT }, () =>
    api.request('GET', `${base}/tree`),
  );
  for (const _ of pending) await nextRequest();
  await expectError(await api.request('GET', `${base}/tree`), 429, 'busy');
  await runner.close();
  for (const response of await Promise.all(pending))
    await expectError(response, 503, 'runner_unavailable');
});

it('rejects a mismatched response and relays the runner error without secret values', async () => {
  await runner.connect([], ['workspace.rpc']);
  const summary = api.request('GET', `${base}/git`);
  reply(await nextRequest(), emptyTree);
  await expectError(await summary, 500, 'internal');
  const file = api.request('GET', `${base}/file?path=outside`);
  reply(await nextRequest(), {
    status: 'error',
    error: { code: 'outside_workspace', message: `Invalid target: ${marker}` },
  });
  const response = await file;
  expect(response.status).toBe(403);
  expect(WorkspaceApiErrorSchema.parse(await response.json())).toMatchObject({
    code: 'outside_workspace',
    message: 'Invalid target: [redacted]',
  });
});
