import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  RunnerResourceStatusSchema,
  runnerResourcesPath,
  SANDBOX_APPROVAL_MAX_MINIMUM,
  SHARE_LINK_REDEEM_PATH,
  shareLinksPath,
  type CreatedShareLink,
  type OrganizationRole,
  type Me,
  type NotificationList,
  type Project,
  type ResourceRequestInput,
  type SessionDetail,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { AuthService } from '../src/auth/auth.service.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { JobsService } from '../src/jobs/jobs.service.js';
import { sandboxResizeFloor } from '../src/sandbox/sandbox-resources.js';
import { ResourceRequestsService } from '../src/sandboxes/resource-requests.service.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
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

const GIB = 1024 ** 3;
const ORGANIZATION_LIMITS = { cpus: 4, memoryBytes: 6 * GIB };
const PROJECT_LIMITS = {
  default: { cpus: 3, memoryBytes: 5 * GIB },
  autoApproveMax: { cpus: 3, memoryBytes: 5 * GIB },
};
// Effective tiers: default 2 vCPU · 2 GiB (environment), automatic 3 · 5 (project),
// approval 4 · 6 (organization), installation ceiling 6 · 8.
const TIERS = {
  autoApproveMax: { cpus: 3, memoryBytes: 5 * GIB },
  approvalMax: ORGANIZATION_LIMITS,
};

// The organization's policy holds the tiers: an automatic maximum of at most
// 5 vCPU · 7 GiB (what the 0922 migration writes for the former single
// values), capped by the approval maximum as tiers of one scope must be.
function organizationPolicy(approvalMax: { cpus: number; memoryBytes: number }) {
  return {
    sandboxResources: {
      autoApproveMax: {
        cpus: Math.min(5, approvalMax.cpus),
        memoryBytes: Math.min(7 * GIB, approvalMax.memoryBytes),
      },
      approvalMax,
    },
  };
}
const provider = new StubSandboxProvider();
const runners: FakeRunner[] = [];
const servers: RunningServer[] = [];
const blobDirs: string[] = [];
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
let api: ApiClient;
let replica: ApiClient;
let project: Project;
let organizationPolicyPath: string;
const outsiders = new Map<string, Me>();

beforeAll(async () => {
  database = await createTestDatabase();
  for (let index = 0; index < 2; index++) {
    const config = testConfig(database.url, {
      ORCH_SANDBOX_RESOURCE_MAX: JSON.stringify({ cpus: 6, memoryBytes: 8 * GIB }),
      ORCH_SANDBOX_IDLE_STOP_MINUTES: '1',
      ORCH_MONITOR_INTERVAL_MS: '60000',
    });
    blobDirs.push(config.blob.dir);
    servers.push(await startTestServer(config, provider));
  }
  db = servers[0]!.app.get<Db>(DATABASE);
  api = new ApiClient(servers[0]!.url);
  replica = new ApiClient(servers[1]!.url);
  await api.login();
  await replica.login();
  // The deployment enrolls every user as a member. Emulate signed-in accounts
  // outside the organization in this disposable database (as share-links does).
  await sql`alter table users drop constraint users_organization_membership_fkey`.execute(db);
  for (const server of servers) {
    const auth = server.app.get(AuthService);
    const authenticate = auth.userForToken.bind(auth);
    vi.spyOn(auth, 'userForToken').mockImplementation(
      async (token) => outsiders.get(token) ?? authenticate(token),
    );
  }
  const me = await api.json<Me>('GET', '/api/auth/me');
  organizationPolicyPath = `/api/organizations/${me.currentOrganization!.id}/policies`;
  await api.json('PUT', organizationPolicyPath, organizationPolicy(ORGANIZATION_LIMITS));
  project = await api.json('POST', '/api/projects', {
    name: 'Resize policy',
    repoUrl: 'https://example.com/acme/app.git',
    defaultBranch: 'main',
  });
  await api.json('PATCH', `/api/projects/${project.id}`, {
    settings: { sandboxResources: PROJECT_LIMITS },
  });
});

afterAll(async () => {
  vi.restoreAllMocks();
  await Promise.all(runners.map((runner) => runner.close()));
  for (const server of servers) await server.close();
  await database.drop();
  await Promise.all(blobDirs.map((dir) => rm(dir, { force: true, recursive: true })));
});

async function attach(name: string) {
  const session = await api.json<SessionDetail>('POST', '/api/sessions', {
    projectId: project.id,
    name,
  });
  const sandboxId = session.sandboxId!;
  await waitForSandboxStart(api, session.id);
  const token = provider.tokenOf(sandboxId);
  const runner = new FakeRunner(servers[0]!.url, sandboxId, token);
  runners.push(runner);
  await runner.connect([], ['sandbox.sleep', 'command.receipts']);
  await runner.nextCommand('session.attach');
  await runner.emit(session.id, 2, [
    {
      type: 'session.ready',
      payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
    },
  ]);
  return { sessionId: session.id, sandboxId, token, runner };
}

function requestRpc(
  { sessionId, token }: Awaited<ReturnType<typeof attach>>,
  server: RunningServer,
  input?: ResourceRequestInput,
  requestId?: string,
) {
  const path =
    runnerResourcesPath(sessionId) + (requestId === undefined ? '' : `?requestId=${requestId}`);
  return fetch(server.url + path, {
    method: input === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: input === undefined ? undefined : JSON.stringify(input),
  });
}

async function submit(session: Awaited<ReturnType<typeof attach>>, input: ResourceRequestInput) {
  const response = await requestRpc(session, servers[0]!, input);
  expect(response.status).toBe(200);
  return RunnerResourceStatusSchema.parse(await response.json());
}

function settled(session: Awaited<ReturnType<typeof attach>>, requestId: string) {
  return waitFor(async () => {
    const response = await requestRpc(session, servers[1]!, undefined, requestId);
    expect(response.status).toBe(200);
    const status = RunnerResourceStatusSchema.parse(await response.json());
    const state = status.request?.state;
    return state === 'applying' || state === 'pending' ? undefined : status;
  }, 'resource request settled');
}

async function ageSandbox(sessionId: string, sandboxId: string) {
  const old = sql<Date>`clock_timestamp() - interval '2 minutes'`;
  await db.updateTable('sessions').where('id', '=', sessionId).set({ updated_at: old }).execute();
  await db
    .updateTable('sandboxes')
    .where('id', '=', sandboxId)
    .set({ idle_activity_at: old })
    .execute();
  await db
    .updateTable('runner_commands')
    .where('sandbox_id', '=', sandboxId)
    .set({ created_at: old })
    .execute();
}

async function tickServers() {
  await Promise.all(servers.map((server) => server.app.get(SandboxesService).monitorTick()));
}

async function sleepSandbox({ sessionId, sandboxId, runner }: Awaited<ReturnType<typeof attach>>) {
  await ageSandbox(sessionId, sandboxId);
  await tickServers();
  const sleep = await runner.nextCommand('sandbox.sleep');
  await runner.emit(sessionId, 3, [
    { type: 'session.sleeping', payload: { commandId: sleep.commandId } },
  ]);
  await tickServers();
  return waitFor(async () => {
    const row = await db
      .selectFrom('sandboxes')
      .selectAll()
      .where('id', '=', sandboxId)
      .executeTakeFirstOrThrow();
    return row.status === 'sleeping' ? row : undefined;
  }, 'sleeping sandbox');
}

async function wakeSandbox(session: Awaited<ReturnType<typeof attach>>) {
  const { sessionId, sandboxId } = session;
  await api.json('POST', `/api/sessions/${sessionId}/prompts`, { text: 'Wake for a build' });
  await tickServers();
  await waitFor(
    () => (provider.tokenOf(sandboxId) === session.token ? undefined : true),
    'replacement compute',
  );
}

function answerPath(sessionId: string, requestId: string) {
  return `/api/sessions/${sessionId}/resource-requests/${requestId}`;
}

it('auto-approves at the lowest ceiling, deduplicates across replicas, and preserves limits on wake', async () => {
  const session = await attach('Auto approval');
  const { sessionId, sandboxId } = session;
  const initial = await api.json<SessionDetail>('GET', `/api/sessions/${sessionId}`);
  expect(initial.sandbox?.computeLimits).toEqual({ cpus: 2, memoryBytes: 2 * GIB });
  const input = { id: randomUUID(), cpus: 3, memoryBytes: 5 * GIB, reason: 'Compile the project' };
  const receipts = await Promise.all(
    servers.map(async (server) => {
      const response = await requestRpc(session, server, input);
      expect(response.status).toBe(200);
      return RunnerResourceStatusSchema.parse(await response.json());
    }),
  );
  expect(receipts.map(({ request }) => request?.id)).toEqual([input.id, input.id]);
  expect(await settled(session, input.id)).toMatchObject({
    limits: { cpus: 3, memoryBytes: 5 * GIB },
    request: { state: 'approved', afterSeq: 2, reason: input.reason },
  });
  expect(provider.resizes.filter(({ sandboxId: id }) => id === sandboxId)).toHaveLength(1);

  const sleeping = await sleepSandbox(session);
  await wakeSandbox(session);
  expect(provider.specs.get(sandboxId)).toMatchObject({
    existingVolumeRef: sleeping.volume_ref,
    resources: { cpus: 3, memoryBytes: 5 * GIB },
  });
});

it('denies memory below the starting allocation before auto-approval or owner review', async () => {
  const session = await attach('Unsafe shrink');
  for (const [cpus, memoryBytes] of [
    [2, 8],
    [4, 32 * 1024 ** 2],
    [2, GIB],
  ] as const) {
    const status = await submit(session, { id: randomUUID(), cpus, memoryBytes });
    expect(status).toMatchObject({
      limits: { cpus: 2, memoryBytes: 2 * GIB },
      request: { state: 'denied' },
    });
    expect(status.request?.message).toContain('minimum memory');
  }
  expect(provider.resizes.some(({ sandboxId }) => sandboxId === session.sandboxId)).toBe(false);
  const notices = await api.json<NotificationList>('GET', '/api/notifications');
  expect(
    notices.notifications.some(
      ({ sessionId, type }) => sessionId === session.sessionId && type === 'resource_requested',
    ),
  ).toBe(false);

  const increase = { id: randomUUID(), cpus: 2, memoryBytes: 3 * GIB };
  await submit(session, increase);
  expect((await settled(session, increase.id)).limits?.memoryBytes).toBe(3 * GIB);
  const release = { id: randomUUID(), cpus: 2, memoryBytes: 2 * GIB };
  await submit(session, release);
  expect(await settled(session, release.id)).toMatchObject({
    limits: { memoryBytes: 2 * GIB },
    request: { state: 'approved' },
  });
});

it('denies CPU below the starting allocation and repairs a saved CPU grant on wake', async () => {
  const session = await attach('Unsafe CPU shrink');
  for (const cpus of [0.05, 1]) {
    const result = await submit(session, { id: randomUUID(), cpus, memoryBytes: 2 * GIB });
    expect(result.request?.state).toBe('denied');
    expect(result.request?.message).toContain('minimum CPU');
  }
  expect(provider.resizes.some(({ sandboxId }) => sandboxId === session.sandboxId)).toBe(false);

  const sleeping = await sleepSandbox(session);
  await db
    .updateTable('sandboxes')
    .where('id', '=', session.sandboxId)
    .set({
      resources_resized: true,
      resource_cpus: 0.05,
      resource_memory_bytes: 2 * GIB,
    })
    .execute();
  await wakeSandbox(session);
  expect(provider.specs.get(session.sandboxId)).toMatchObject({
    existingVolumeRef: sleeping.volume_ref,
    resources: { cpus: 2, memoryBytes: 2 * GIB },
  });
});

it('fails a stale applying request and releases the sandbox for requests and sleep', async () => {
  const session = await attach('Stale resize');
  const limits = { cpus: 3, memoryBytes: 4 * GIB };
  const id = randomUUID();
  await submit(session, { ...limits, id });
  expect((await settled(session, id)).request?.state).toBe('approved');

  await db.transaction().execute(async (tx) => {
    await tx
      .updateTable('resource_requests')
      .where('id', '=', id)
      .set({
        state: 'applying',
        created_at: sql<Date>`clock_timestamp() - interval '16 minutes'`,
      })
      .execute();
    const expiry = await sql<{ id: string }>`
      update pgboss.job set start_after = clock_timestamp()
      where name = 'sandbox.resources' and data->>'requestId' = ${id} and data->>'stage' = 'expire'
      returning id
    `.execute(tx);
    expect(expiry.rows).toHaveLength(1);
  });

  expect(await settled(session, id)).toMatchObject({
    limits,
    request: { state: 'failed' },
  });
  const next = await submit(session, { ...limits, id: randomUUID() });
  expect(next.request?.state).toBe('approved');
  expect((await sleepSandbox(session)).status).toBe('sleeping');
});

it('brings saved grants within the memory floor and approval maximum on wake', async () => {
  const session = await attach('Legacy shrink');
  const sleeping = await sleepSandbox(session);
  await db
    .updateTable('sandboxes')
    .where('id', '=', session.sandboxId)
    .set({
      resources_resized: true,
      resource_cpus: 5,
      resource_memory_bytes: 8,
    })
    .execute();

  await wakeSandbox(session);
  expect(provider.specs.get(session.sandboxId)).toMatchObject({
    existingVolumeRef: sleeping.volume_ref,
    resources: { cpus: 4, memoryBytes: 2 * GIB },
  });
});

it('notifies the owner and applies a single approval across two server instances', async () => {
  const session = await attach('Human approval');
  const input = { id: randomUUID(), cpus: 4, memoryBytes: 5 * GIB };
  const original = (await submit(session, input)).request;
  expect(original?.state).toBe('pending');
  const retry = await requestRpc(session, servers[1]!, { ...input, id: randomUUID() });
  expect(retry.status).toBe(200);
  expect(RunnerResourceStatusSchema.parse(await retry.json()).request).toEqual(original);
  const different = await requestRpc(session, servers[1]!, { ...input, id: randomUUID(), cpus: 3 });
  expect(different.status).toBe(409);
  await ageSandbox(session.sessionId, session.sandboxId);
  await Promise.all(servers.map((server) => server.app.get(SandboxesService).monitorTick()));
  expect(
    await db
      .selectFrom('sandboxes')
      .select('status')
      .where('id', '=', session.sandboxId)
      .executeTakeFirst(),
  ).toEqual({ status: 'running' });
  expect(provider.resizes.some(({ sandboxId }) => sandboxId === session.sandboxId)).toBe(false);
  let notices = await replica.json<NotificationList>('GET', '/api/notifications');
  expect(notices.notifications).toContainEqual(
    expect.objectContaining({
      type: 'resource_requested',
      sessionId: session.sessionId,
      readAt: null,
    }),
  );
  const detail = await replica.json<SessionDetail>('GET', `/api/sessions/${session.sessionId}`);
  expect(detail.resourceRequests).toMatchObject([{ id: input.id, state: 'pending' }]);

  const path = answerPath(session.sessionId, input.id);
  await Promise.all(
    [api, replica].map((client) => client.json('POST', path, { decision: 'approve' })),
  );
  expect((await settled(session, input.id)).request?.state).toBe('approved');
  expect(provider.resizes.filter(({ sandboxId }) => sandboxId === session.sandboxId)).toHaveLength(
    1,
  );
  notices = await api.json<NotificationList>('GET', '/api/notifications');
  const resolvedNotice = notices.notifications.find(
    ({ sessionId, type }) => sessionId === session.sessionId && type === 'resource_requested',
  );
  expect(resolvedNotice?.readAt).toBeTypeOf('string');
  const audit = await db
    .selectFrom('audit_events')
    .select(['action', 'actor_kind'])
    .where('target_id', '=', session.sandboxId)
    .where('action', 'like', 'sandbox.resources.%')
    .orderBy('occurred_at')
    .execute();
  expect(audit).toEqual([
    { action: 'sandbox.resources.request', actor_kind: 'runner' },
    { action: 'sandbox.resources.decide', actor_kind: 'user' },
    { action: 'sandbox.resources.apply', actor_kind: 'system' },
  ]);
});

it('approves a fresh retry of an existing grant without alerting the owner again', async () => {
  const session = await attach('Retry after owner approval');
  const limits = { cpus: 4, memoryBytes: 5 * GIB };
  const id = randomUUID();
  expect((await submit(session, { ...limits, id })).request?.state).toBe('pending');
  await replica.json('POST', answerPath(session.sessionId, id), { decision: 'approve' });
  expect((await settled(session, id)).request?.state).toBe('approved');

  const retryId = randomUUID();
  expect(await submit(session, { ...limits, id: retryId })).toMatchObject({
    limits,
    request: { id: retryId, state: 'approved' },
  });
  const notices = await api.json<NotificationList>('GET', '/api/notifications');
  expect(
    notices.notifications.filter(
      ({ sessionId, type }) => sessionId === session.sessionId && type === 'resource_requested',
    ),
  ).toHaveLength(1);
  expect(provider.resizes.filter(({ sandboxId }) => sandboxId === session.sandboxId)).toHaveLength(
    1,
  );

  try {
    await api.json(
      'PUT',
      organizationPolicyPath,
      organizationPolicy({ cpus: 3.5, memoryBytes: ORGANIZATION_LIMITS.memoryBytes }),
    );
    const refused = await submit(session, { ...limits, id: randomUUID() });
    expect(refused.request?.state).toBe('denied');
    expect(refused.request?.message).toBe(
      'The request exceeds the approval maximum of 3.5 vCPU · 6 GiB, set by the organization policy.',
    );
  } finally {
    await api.json('PUT', organizationPolicyPath, organizationPolicy(ORGANIZATION_LIMITS));
  }
});

it('refuses limits above the organization approval maximum and rechecks it at approval', async () => {
  const session = await attach('Organization cap');
  for (const [cpus, memoryBytes] of [
    [4.5, 5 * GIB],
    [3, 6 * GIB + 1],
  ] as const) {
    const input = { id: randomUUID(), cpus, memoryBytes };
    const denied = (await submit(session, input)).request;
    expect(denied?.state).toBe('denied');
    expect(denied?.message).toBe(
      'The request exceeds the approval maximum of 4 vCPU · 6 GiB, set by the organization policy.',
    );
    expect(
      await replica.json('POST', answerPath(session.sessionId, input.id), { decision: 'approve' }),
    ).toMatchObject({ state: 'denied' });
  }
  const input = { id: randomUUID(), cpus: 4, memoryBytes: 6 * GIB };
  expect((await submit(session, input)).request?.state).toBe('pending');
  try {
    await api.json(
      'PUT',
      organizationPolicyPath,
      organizationPolicy({ cpus: 3.5, memoryBytes: 6 * GIB }),
    );
    const decided = await replica.json<{ state: string; message: string }>(
      'POST',
      answerPath(session.sessionId, input.id),
      { decision: 'approve' },
    );
    expect(decided.state).toBe('denied');
    expect(decided.message).toContain('approval maximum of 3.5 vCPU · 6 GiB');
    expect(provider.resizes.some(({ sandboxId }) => sandboxId === session.sandboxId)).toBe(false);
  } finally {
    await api.json('PUT', organizationPolicyPath, organizationPolicy(ORGANIZATION_LIMITS));
  }
});

it('denies over the approval maximum, records owner denials, and expires unattended requests', async () => {
  const session = await attach('Refused requests');
  const initial = { cpus: 2, memoryBytes: 2 * GIB };
  const over = { id: randomUUID(), cpus: 6, memoryBytes: 8 * GIB + 1 };
  const refused = await submit(session, over);
  expect(refused).toMatchObject({ limits: initial, request: { state: 'denied' } });
  expect(refused.request?.message).toBe(
    'The request exceeds the approval maximum of 4 vCPU · 6 GiB, set by the organization policy.',
  );
  const denied = { id: randomUUID(), cpus: 3, memoryBytes: 6 * GIB };
  expect((await submit(session, denied)).request?.state).toBe('pending');
  expect(
    await replica.json('POST', answerPath(session.sessionId, denied.id), { decision: 'deny' }),
  ).toMatchObject({ state: 'denied' });

  const expires = { id: randomUUID(), cpus: 4, memoryBytes: 5 * GIB };
  expect((await submit(session, expires)).request?.state).toBe('pending');
  await db
    .updateTable('resource_requests')
    .where('id', '=', expires.id)
    .set({ expires_at: sql<Date>`clock_timestamp() - interval '1 second'` })
    .execute();
  await servers[1]!.app.get(JobsService).send('sandbox.resources', {
    requestId: expires.id,
    sandboxId: session.sandboxId,
    stage: 'expire',
  });
  expect(await settled(session, expires.id)).toMatchObject({
    limits: initial,
    request: { state: 'expired' },
  });
  expect(
    await api.json('POST', answerPath(session.sessionId, expires.id), { decision: 'approve' }),
  ).toMatchObject({ state: 'expired' });
  expect(provider.resizes.some(({ sandboxId }) => sandboxId === session.sandboxId)).toBe(false);
});

async function joinOrganization(email: string, role: OrganizationRole | 'outsider') {
  const me = await api.json<Me>('GET', '/api/auth/me');
  const invite = await api.json<{ token: string }>(
    'POST',
    `/api/organizations/${me.currentOrganization!.id}/invitations`,
    { email, role: role === 'admin' ? 'admin' : 'member' },
  );
  await db.deleteFrom('login_attempts').execute();
  const client = new ApiClient(servers[1]!.url);
  const testPassword = 'resize-test-password';
  await client.json('POST', '/api/invitations/register', {
    token: invite.token,
    password: testPassword,
  });
  await client.login(email, testPassword);
  const { id } = await client.json<Me>('GET', '/api/auth/me');
  if (role === 'outsider') {
    await db.deleteFrom('organization_members').where('user_id', '=', id).execute();
    outsiders.set(client.cookieHeader.slice(client.cookieHeader.indexOf('=') + 1), {
      id,
      email,
      admin: false,
    });
  } else if (role !== 'admin' && role !== 'member') {
    await db.updateTable('organization_members').set({ role }).where('user_id', '=', id).execute();
  }
  return client;
}

async function decisionAudit(requestId: string) {
  return db
    .selectFrom('audit_events')
    .select(['actor_user_id', 'outcome', 'metadata'])
    .where('action', '=', 'sandbox.resources.decide')
    .where(sql<boolean>`metadata ->> 'requestId' = ${requestId}`)
    .executeTakeFirstOrThrow();
}

it('refuses approve and deny to viewers, link visitors, outsiders and plain members', async () => {
  const session = await attach('Approver checks');
  const input = { id: randomUUID(), cpus: 4, memoryBytes: 5 * GIB };
  expect((await submit(session, input)).request?.state).toBe('pending');
  const path = answerPath(session.sessionId, input.id);

  const viewer = await joinOrganization('resize-viewer@example.test', 'viewer');
  const member = await joinOrganization('resize-plain@example.test', 'member');
  const outsider = await joinOrganization('resize-outsider@example.test', 'outsider');
  const visitor = await joinOrganization('resize-visitor@example.test', 'outsider');
  const link = await api.json<CreatedShareLink>(
    'POST',
    shareLinksPath({ kind: 'session', resourceId: session.sessionId }),
    { role: 'watch', scope: 'instance', expiresInHours: null },
  );
  expect(
    (await visitor.request('POST', SHARE_LINK_REDEEM_PATH, { token: link.token })).status,
  ).toBe(200);
  expect((await visitor.request('GET', `/api/sessions/${session.sessionId}`)).status).toBe(200);

  for (const decision of ['approve', 'deny'] as const) {
    for (const [name, client, status] of [
      ['viewer', viewer, 403],
      ['member', member, 403],
      // Mutations ignore share links, and other organizations cannot see the
      // session: both are refused as not found, like every session mutation.
      ['link visitor', visitor, 404],
      ['outsider', outsider, 404],
    ] as const) {
      const response = await client.request('POST', path, { decision });
      expect(response.status, `${decision} by ${name}`).toBe(status);
    }
  }
  expect(await api.json('GET', `/api/sessions/${session.sessionId}`)).toMatchObject({
    resourceRequests: [{ id: input.id, state: 'pending' }],
  });

  const owner = await joinOrganization('resize-owner@example.test', 'owner');
  const ownerId = (await owner.json<Me>('GET', '/api/auth/me')).id;
  expect(await owner.json('POST', path, { decision: 'approve' })).toMatchObject({
    state: 'applying',
  });
  expect(await decisionAudit(input.id)).toMatchObject({
    actor_user_id: ownerId,
    outcome: 'success',
    metadata: { decidedAs: 'session_writer' },
  });
  expect((await settled(session, input.id)).request?.state).toBe('approved');

  const denied = { id: randomUUID(), cpus: 3.5, memoryBytes: 5 * GIB };
  expect((await submit(session, denied)).request?.state).toBe('pending');
  expect(
    await replica.json('POST', answerPath(session.sessionId, denied.id), { decision: 'deny' }),
  ).toMatchObject({ state: 'denied' });
  expect(await decisionAudit(denied.id)).toMatchObject({
    actor_user_id: (await api.json<Me>('GET', '/api/auth/me')).id,
    outcome: 'denied',
    metadata: { decidedAs: 'session_writer' },
  });
});

it('rejects runner access across sandboxes and lets organization admins, not members, decide', async () => {
  const session = await attach('Private request');
  const other = await attach('Other sandbox');
  const input = { id: randomUUID(), cpus: 4, memoryBytes: 5 * GIB };
  await submit(session, input);
  const response = await requestRpc(
    { ...other, sessionId: session.sessionId },
    servers[1]!,
    undefined,
    input.id,
  );
  expect(response.status).toBe(404);

  const member = await joinOrganization('resize-member@example.test', 'member');
  const refused = await member.request('POST', answerPath(session.sessionId, input.id), {
    decision: 'approve',
  });
  expect(refused.status).toBe(403);
  expect(provider.resizes.some(({ sandboxId }) => sandboxId === session.sandboxId)).toBe(false);

  const admin = await joinOrganization('resize-admin@example.test', 'admin');
  const adminId = (await admin.json<Me>('GET', '/api/auth/me')).id;
  expect(
    await admin.json('POST', answerPath(session.sessionId, input.id), { decision: 'approve' }),
  ).toMatchObject({ state: 'applying' });
  expect((await settled(session, input.id)).request?.state).toBe('approved');
  const decision = await decisionAudit(input.id);
  expect(decision.actor_user_id).toBe(adminId);
  expect(decision.metadata).toMatchObject({ decidedAs: 'organization_admin', state: 'applying' });
});

it('grants up to the automatic maximum, asks up to the approval maximum, refuses above', async () => {
  const session = await attach('Tier boundaries');
  const decide = (id: string) =>
    replica.json('POST', answerPath(session.sessionId, id), { decision: 'deny' });

  const atAuto = { id: randomUUID(), ...TIERS.autoApproveMax };
  const automatic = await submit(session, atAuto);
  expect(automatic.request).toMatchObject({ tiers: TIERS });
  expect(automatic.request?.state).not.toBe('pending');
  expect((await settled(session, atAuto.id)).request?.state).toBe('approved');

  for (const over of [
    { cpus: 3.001, memoryBytes: 5 * GIB },
    { cpus: 3, memoryBytes: 5 * GIB + 1 },
    TIERS.approvalMax,
  ]) {
    const input = { id: randomUUID(), ...over };
    const pending = (await submit(session, input)).request;
    expect(pending).toMatchObject({ state: 'pending', tiers: TIERS });
    await decide(input.id);
  }

  for (const [over, message] of [
    [
      { cpus: 4.001, memoryBytes: 6 * GIB },
      'The request exceeds the approval maximum of 4 vCPU · 6 GiB, set by the organization policy.',
    ],
    [
      { cpus: 4, memoryBytes: 6 * GIB + 1 },
      'The request exceeds the approval maximum of 4 vCPU · 6 GiB, set by the organization policy.',
    ],
  ] as const) {
    const denied = (await submit(session, { id: randomUUID(), ...over })).request;
    expect(denied).toMatchObject({ state: 'denied', message, tiers: TIERS });
  }
  const sessionView = await api.json<SessionDetail>('GET', `/api/sessions/${session.sessionId}`);
  expect(sessionView.resourceRequests?.find(({ id }) => id === atAuto.id)?.tiers).toEqual(TIERS);
});

it('applies organization tier and project tier changes to new requests without a restart', async () => {
  const session = await attach('Tier changes');
  const path = `/api/projects/${project.id}`;
  try {
    await api.json('PATCH', path, {
      settings: {
        sandboxResources: { ...PROJECT_LIMITS, approvalMax: { cpus: 3.5, memoryBytes: 6 * GIB } },
      },
    });
    const lowered = (await submit(session, { id: randomUUID(), ...ORGANIZATION_LIMITS })).request;
    expect(lowered).toMatchObject({
      state: 'denied',
      message:
        'The request exceeds the approval maximum of 3.5 vCPU · 6 GiB, set by the project settings.',
      tiers: { approvalMax: { cpus: 3.5, memoryBytes: 6 * GIB } },
    });

    // A project value above the inherited tier is clamped, never raised.
    await api.json('PATCH', path, {
      settings: {
        sandboxResources: {
          default: { cpus: 3, memoryBytes: 5 * GIB },
          autoApproveMax: { cpus: 6, memoryBytes: 8 * GIB },
        },
      },
    });
    await api.json('PUT', organizationPolicyPath, {
      sandboxResources: {
        autoApproveMax: { cpus: 3.5, memoryBytes: 5 * GIB },
        approvalMax: ORGANIZATION_LIMITS,
      },
    });
    const input = { id: randomUUID(), cpus: 3.5, memoryBytes: 5 * GIB };
    const automatic = (await submit(session, input)).request;
    expect(automatic?.tiers?.autoApproveMax).toEqual({ cpus: 3.5, memoryBytes: 5 * GIB });
    expect(automatic?.state).not.toBe('pending');
    expect((await settled(session, input.id)).request?.state).toBe('approved');
    const above = { id: randomUUID(), cpus: 3.6, memoryBytes: 5 * GIB };
    expect((await submit(session, above)).request?.state).toBe('pending');
    await replica.json('POST', answerPath(session.sessionId, above.id), { decision: 'deny' });
  } finally {
    await api.json('PATCH', path, { settings: { sandboxResources: PROJECT_LIMITS } });
    await api.json('PUT', organizationPolicyPath, organizationPolicy(ORGANIZATION_LIMITS));
  }
});

it('records the approver role of the locked recheck, not of the first check', async () => {
  const session = await attach('Role recheck');
  const input = { id: randomUUID(), cpus: 4, memoryBytes: 5 * GIB };
  expect((await submit(session, input)).request?.state).toBe('pending');
  // Emulate an invitation removed between the first check and the locked recheck.
  const service = ResourceRequestsService.prototype as unknown as {
    approverRole: () => Promise<string>;
  };
  const role = vi
    .spyOn(service, 'approverRole')
    .mockResolvedValueOnce('session_writer')
    .mockResolvedValueOnce('organization_admin');
  try {
    expect(
      await api.json('POST', answerPath(session.sessionId, input.id), { decision: 'deny' }),
    ).toMatchObject({ state: 'denied' });
    expect(role).toHaveBeenCalledTimes(2);
  } finally {
    role.mockRestore();
  }
  expect(await decisionAudit(input.id)).toMatchObject({
    metadata: { decidedAs: 'organization_admin' },
  });
});

it('keeps the approval maximum minimum equal to the wake floor', () => {
  expect(sandboxResizeFloor({ cpus: 0, memoryBytes: 0 })).toEqual(SANDBOX_APPROVAL_MAX_MINIMUM);
});
