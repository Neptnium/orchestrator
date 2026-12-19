import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  SHARE_LINK_REDEEM_PATH,
  shareLinksPath,
  type CreatedShareLink,
  agentJobsPath,
  agentJobsSummaryPath,
  AgentJobsSchema,
  AgentJobsSummarySchema,
  type AgentJob,
  type Me,
  type OrganizationRole,
  type Project,
  type SessionDetail,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { AgentJobsService, liveSessionsQuery } from '../src/jobs/agent-jobs.service.js';
import { DATABASE, type Db } from '../src/db/database.js';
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

const provider = new StubSandboxProvider();
const runners: FakeRunner[] = [];
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let server: RunningServer;
let blobDir: string;
let db: Db;
let owner: ApiClient;
let organizationId: string;
let project: Project;

beforeAll(async () => {
  database = await createTestDatabase();
  const config = testConfig(database.url, { ORCH_MONITOR_INTERVAL_MS: '60000' });
  blobDir = config.blob.dir;
  server = await startTestServer(config, provider);
  db = server.app.get<Db>(DATABASE);
  owner = new ApiClient(server.url);
  await owner.login();
  organizationId = (await owner.json<Me>('GET', '/api/auth/me')).currentOrganization!.id;
  project = await owner.json<Project>('POST', '/api/projects', {
    name: 'Jobs',
    repoUrl: 'https://example.com/acme/app.git',
    defaultBranch: 'main',
  });
});

afterAll(async () => {
  await Promise.all(runners.map((runner) => runner.close()));
  await server.close();
  await database.drop();
  await rm(blobDir, { force: true, recursive: true });
});

async function join(email: string, role: OrganizationRole) {
  const invite = await owner.json<{ token: string }>(
    'POST',
    `/api/organizations/${organizationId}/invitations`,
    { email, role: role === 'admin' ? 'admin' : 'member' },
  );
  await db.deleteFrom('login_attempts').execute();
  const client = new ApiClient(server.url);
  const password = 'jobs-test-password';
  await client.json('POST', '/api/invitations/register', { token: invite.token, password });
  await client.login(email, password);
  const { id } = await client.json<Me>('GET', '/api/auth/me');
  if (role !== 'admin' && role !== 'member') {
    await db.updateTable('organization_members').set({ role }).where('user_id', '=', id).execute();
  }
  return { client, id };
}

async function attach(client: ApiClient, name: string, projectId = project.id) {
  const session = await client.json<SessionDetail>('POST', '/api/sessions', { projectId, name });
  await waitForSandboxStart(client, session.id);
  const runner = new FakeRunner(
    server.url,
    session.sandboxId!,
    provider.tokenOf(session.sandboxId!),
  );
  runners.push(runner);
  await runner.connect([], ['sandbox.sleep', 'command.receipts']);
  await runner.nextCommand('session.attach');
  await runner.emit(session.id, 2, [
    {
      type: 'session.ready',
      payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
    },
  ]);
  return { id: session.id, runner };
}

/** Starts a turn on the first prompt and queues a second one. */
async function runTurn(
  session: Awaited<ReturnType<typeof attach>>,
  authorId: string,
  tool = 'Run the test suite',
) {
  const running = randomUUID();
  const queued = randomUUID();
  await session.runner.emit(session.id, 3, [
    { type: 'user.message', payload: { commandId: running, authorId, text: 'Fix the build' } },
    { type: 'turn.started', payload: { turnId: 't1', commandId: running } },
    {
      type: 'tool.call',
      payload: {
        turnId: 't1',
        toolCallId: 'c1',
        name: 'Bash',
        title: 'pnpm test',
        kind: 'execute',
        input: {},
        description: tool,
      },
    },
    {
      type: 'user.message',
      payload: { commandId: queued, authorId, text: 'Then  open\na pull request' },
    },
  ]);
  await waitFor(async () => {
    const row = await db
      .selectFrom('sessions')
      .select('status')
      .where('id', '=', session.id)
      .executeTakeFirstOrThrow();
    return row.status === 'running' ? true : undefined;
  }, 'turn running');
  return { running, queued };
}

async function jobs(client: ApiClient): Promise<AgentJob[]> {
  return AgentJobsSchema.parse(await client.json('GET', agentJobsPath(organizationId))).jobs;
}

function find(list: AgentJob[], id: string) {
  return list.find((job) => job.id === id);
}

it('lists running turns, queued prompts and automations with rights per caller', async () => {
  const me = await owner.json<Me>('GET', '/api/auth/me');
  const session = await attach(owner, 'Build fixer');
  const { queued } = await runTurn(session, me.id);
  await owner.json('POST', `/api/projects/${project.id}/automations`, {
    name: 'Nightly triage',
    prompt: 'Triage new issues',
    schedule: { cron: '0 * * * *', timeZone: 'Europe/Paris' },
  });

  const member = await join('jobs-member@example.test', 'member');
  for (const [client, writer, manager] of [
    [owner, true, true],
    [member.client, false, false],
  ] as const) {
    const list = await jobs(client);
    expect(find(list, `turn:${session.id}`)).toMatchObject({
      group: 'running',
      kind: 'turn',
      title: 'Build fixer',
      detail: 'Run the test suite',
      projectName: 'Jobs',
      driver: 'fake',
      personId: me.id,
      actions: { stopTurn: writer, cancelPrompt: false, pauseAutomation: false },
    });
    expect(find(list, `prompt:${queued}`)).toMatchObject({
      group: 'queued',
      title: 'Then open a pull request',
      detail: 'Build fixer',
      commandId: queued,
      actions: { cancelPrompt: writer },
    });
    expect(list.find((job) => job.kind === 'automation_next')).toMatchObject({
      group: 'scheduled',
      title: 'Nightly triage',
      actions: { pauseAutomation: manager },
    });
  }
  expect(find(await jobs(owner), `prompt:${randomUUID()}`)).toBeUndefined();

  // A started prompt leaves the queue.
  await session.runner.emit(session.id, 7, [
    { type: 'turn.completed', payload: { turnId: 't1', stopReason: 'end_turn', usage: null } },
    { type: 'turn.started', payload: { turnId: 't2', commandId: queued } },
  ]);
  await waitFor(
    async () => (find(await jobs(owner), `prompt:${queued}`) ? undefined : true),
    'prompt left the queue',
  );

  expect(
    AgentJobsSummarySchema.parse(
      await member.client.json('GET', agentJobsSummaryPath(organizationId)),
    ),
  ).toMatchObject({ running: expect.any(Number) as number, waiting: 0 });
});

it('hides private orchestrator conversations and unreadable projects from admins', async () => {
  const member = await join('jobs-owner@example.test', 'member');
  const admin = await join('jobs-admin@example.test', 'admin');
  const conversation = await attach(member.client, 'Private plan');
  await runTurn(conversation, member.id, 'Think');
  await db
    .updateTable('sessions')
    .set({ role: 'orchestrator' })
    .where('id', '=', conversation.id)
    .execute();

  const hidden = await owner.json<Project>('POST', '/api/projects', {
    name: 'Secret',
    repoUrl: 'https://example.com/acme/secret.git',
    defaultBranch: 'main',
    visibility: 'private',
  });
  const secret = await attach(owner, 'Secret work', hidden.id);
  await runTurn(secret, (await owner.json<Me>('GET', '/api/auth/me')).id);

  const key = `turn:${conversation.id}`;
  expect(find(await jobs(member.client), key)).toMatchObject({ sessionRole: 'orchestrator' });
  expect(find(await jobs(admin.client), key)).toBeUndefined();
  expect(find(await jobs(owner), key)).toBeUndefined();

  expect(find(await jobs(admin.client), `turn:${secret.id}`)).toBeDefined();
  expect(find(await jobs(member.client), `turn:${secret.id}`)).toBeUndefined();

  const viewer = await join('jobs-viewer@example.test', 'viewer');
  expect(find(await jobs(viewer.client), `turn:${secret.id}`)).toBeUndefined();
  expect((await viewer.client.request('GET', agentJobsPath(randomUUID()))).status).toBe(404);
});

it('lists permission prompts and resource requests as waiting', async () => {
  const me = await owner.json<Me>('GET', '/api/auth/me');
  const session = await attach(owner, 'Needs approval');
  await runTurn(session, me.id);
  await session.runner.emit(session.id, 7, [
    {
      type: 'permission.requested',
      payload: {
        turnId: 't1',
        requestId: 'p1',
        toolCallId: 'c1',
        title: 'Run pnpm publish',
        description: null,
        options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }],
      },
    },
  ]);
  await waitFor(
    async () =>
      find(await jobs(owner), `permission:${session.id}`) === undefined ? undefined : true,
    'permission waiting',
  );
  expect(find(await jobs(owner), `permission:${session.id}`)).toMatchObject({
    group: 'waiting',
    detail: 'Run pnpm publish',
    actions: { stopTurn: true },
  });
  expect(find(await jobs(owner), `turn:${session.id}`)).toBeUndefined();
  const summary = AgentJobsSummarySchema.parse(
    await owner.json('GET', agentJobsSummaryPath(organizationId)),
  );
  expect(summary.waiting).toBeGreaterThanOrEqual(1);
});

it('reads the queue in the snapshot of the session read', async () => {
  const me = await owner.json<Me>('GET', '/api/auth/me');
  const shared = await owner.json<Project>('POST', '/api/projects', {
    name: 'Snapshot',
    repoUrl: 'https://example.com/acme/snapshot.git',
    defaultBranch: 'main',
  });
  const session = await attach(owner, 'Snapshot work', shared.id);
  const { queued } = await runTurn(session, me.id);
  const reader = await join('jobs-snapshot@example.test', 'member');
  const late = randomUUID();
  // Between the session read and the queue read, the reader loses access and
  // the owner queues a prompt the reader never could read.
  const service = AgentJobsService.prototype as unknown as {
    queuedPrompts: (...args: unknown[]) => Promise<unknown>;
  };
  const original = service.queuedPrompts;
  const spy = vi.spyOn(service, 'queuedPrompts').mockImplementationOnce(async function (
    this: unknown,
    ...args: unknown[]
  ) {
    await db
      .updateTable('projects')
      .set({ visibility: 'private' })
      .where('id', '=', shared.id)
      .execute();
    await sql`
      insert into session_events (session_id, seq, type, payload, created_at)
      select ${session.id}, max(seq) + 1, 'user.message',
        ${JSON.stringify({ commandId: late, authorId: me.id, text: 'Secret plan' })}::jsonb, now()
      from session_events where session_id = ${session.id}
    `.execute(db);
    return original.apply(this, args);
  });
  try {
    const list = await jobs(reader.client);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(find(list, `turn:${session.id}`)).toBeDefined();
    expect(find(list, `prompt:${queued}`)).toBeDefined();
    expect(find(list, `prompt:${late}`)).toBeUndefined();
  } finally {
    spy.mockRestore();
  }
});

async function appendEvent(sessionId: string, type: string, payload: unknown) {
  await sql`
    insert into session_events (session_id, seq, type, payload, created_at)
    select ${sessionId}, max(seq) + 1, ${type}, ${JSON.stringify(payload)}::jsonb, now()
    from session_events where session_id = ${sessionId}
  `.execute(db);
}

it('offers Stop and Cancel only to session writers, not to Write link holders', async () => {
  const me = await owner.json<Me>('GET', '/api/auth/me');
  const session = await attach(owner, 'Linked work');
  const { queued } = await runTurn(session, me.id);
  const reader = await join('jobs-link@example.test', 'member');
  const link = await owner.json<CreatedShareLink>(
    'POST',
    shareLinksPath({ kind: 'session', resourceId: session.id }),
    { role: 'write', scope: 'instance', expiresInHours: null },
  );
  await reader.client.json('POST', SHARE_LINK_REDEEM_PATH, { token: link.token });
  const list = await jobs(reader.client);
  expect(find(list, `turn:${session.id}`)?.actions.stopTurn).toBe(false);
  expect(find(list, `prompt:${queued}`)?.actions.cancelPrompt).toBe(false);
  expect(find(await jobs(owner), `prompt:${queued}`)?.actions.cancelPrompt).toBe(true);
});

it('drops prompts lost in a recovery and names the prompt author consistently', async () => {
  const me = await owner.json<Me>('GET', '/api/auth/me');
  await db
    .updateTable('users')
    .set({ display_name: 'Owner Name' })
    .where('id', '=', me.id)
    .execute();
  const author = await join('jobs-author@example.test', 'member');
  const session = await attach(owner, 'Recovered work');
  const { queued } = await runTurn(session, author.id);
  const row = find(await jobs(owner), `turn:${session.id}`);
  expect(row).toMatchObject({ personId: author.id, personName: 'jobs-author@example.test' });
  expect(find(await jobs(owner), `prompt:${queued}`)).toMatchObject({
    personId: author.id,
    personName: 'jobs-author@example.test',
  });

  // The runner lost its buffer: the queue is empty after recovery, even once a new turn starts.
  await appendEvent(session.id, 'session.recovering', { lastStoredSeq: 6, message: 'recovering' });
  const next = randomUUID();
  await appendEvent(session.id, 'user.message', { commandId: next, text: 'Retry' });
  await appendEvent(session.id, 'turn.started', { turnId: 't9', commandId: next });
  expect(find(await jobs(owner), `prompt:${queued}`)).toBeUndefined();
});

it('shows the newest open permission request and limits running and waiting rows separately', async () => {
  const me = await owner.json<Me>('GET', '/api/auth/me');
  const session = await attach(owner, 'Two requests');
  await runTurn(session, me.id);
  const request = (requestId: string, title: string) => ({
    type: 'permission.requested' as const,
    payload: {
      turnId: 't1',
      requestId,
      toolCallId: null,
      title,
      description: null,
      options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' as const }],
    },
  });
  await session.runner.emit(session.id, 7, [
    request('p1', 'Delete the build cache'),
    request('p2', 'Push to main'),
    {
      type: 'permission.resolved',
      payload: { turnId: 't1', requestId: 'p2', decision: 'deny', optionId: null, source: 'user' },
    },
  ]);
  await waitFor(
    async () => (find(await jobs(owner), `permission:${session.id}`) ? true : undefined),
    'still waiting for p1',
  );
  expect(find(await jobs(owner), `permission:${session.id}`)?.detail).toBe(
    'Delete the build cache',
  );

  // Running turns are newer than this waiting session; each group still gets its own rows.
  const newer = await attach(owner, 'Newer turn');
  await runTurn(newer, me.id);
  const running = await liveSessionsQuery(me.id, organizationId, 'running', 1).execute(db);
  const waiting = await liveSessionsQuery(me.id, organizationId, 'waiting', 1).execute(db);
  expect(running.rows.map(({ status }) => status)).toEqual(['running']);
  expect(waiting.rows).toHaveLength(1);
  expect(waiting.rows[0]?.status).toBe('waiting_permission');
});

it('lists pending merge requests the caller can read until they are settled', async () => {
  const me = await owner.json<Me>('GET', '/api/auth/me');
  const reader = await join('jobs-merge@example.test', 'member');
  const hidden = await owner.json<Project>('POST', '/api/projects', {
    name: 'Merge secret',
    repoUrl: 'https://example.com/acme/merge-secret.git',
    defaultBranch: 'main',
    visibility: 'private',
  });
  const privateSession = await owner.json<SessionDetail>('POST', '/api/sessions', {
    projectId: hidden.id,
    name: 'Private merge',
  });
  const publicSession = await owner.json<SessionDetail>('POST', '/api/sessions', {
    projectId: project.id,
    name: 'Agent merge',
  });
  const summary = async (client: ApiClient) =>
    AgentJobsSummarySchema.parse(await client.json('GET', agentJobsSummaryPath(organizationId)))
      .waiting;
  const before = { owner: await summary(owner), reader: await summary(reader.client) };

  await sql`insert into pull_requests (session_id, host, number, title)
    values (${privateSession.id}, 'github', 482, 'Make retries idempotent'),
      (${publicSession.id}, 'github', 17, 'Bump the Stripe client')`.execute(db);
  const inserted = await sql<{ id: string }>`
    insert into pull_request_merge_requests
      (session_id, origin, requester_id, pull_request_number, head_sha, method, note, after_seq)
    values
      (${privateSession.id}, 'person', ${me.id}, 482, 'aaa', 'squash', 'Ship it', 1),
      (${publicSession.id}, 'agent', null, 17, 'bbb', 'merge', null, 1)
    returning id`.execute(db);
  const [personRequest, agentRequest] = inserted.rows.map(({ id }) => `merge:${id}`);

  const ownerList = await jobs(owner);
  expect(find(ownerList, personRequest!)).toMatchObject({
    group: 'waiting',
    kind: 'merge',
    title: '#482 Make retries idempotent',
    detail: 'Asks to squash and merge: Ship it',
    sessionId: privateSession.id,
    pullRequestNumber: 482,
    personId: me.id,
  });
  expect(find(ownerList, agentRequest!)).toMatchObject({
    title: '#17 Bump the Stripe client',
    detail: 'The agent asks to merge',
    personId: null,
    pullRequestNumber: 17,
  });
  const readerList = await jobs(reader.client);
  expect(find(readerList, personRequest!)).toBeUndefined();
  expect(find(readerList, agentRequest!)).toBeDefined();
  expect(await summary(owner)).toBe(before.owner + 2);
  expect(await summary(reader.client)).toBe(before.reader + 1);

  await sql`update pull_request_merge_requests set state = 'expired', decided_at = now()
    where session_id = ${privateSession.id}`.execute(db);
  await sql`update pull_request_merge_requests set state = 'merged', decided_at = now()
    where session_id = ${publicSession.id}`.execute(db);
  const settled = await jobs(owner);
  expect(find(settled, personRequest!)).toBeUndefined();
  expect(find(settled, agentRequest!)).toBeUndefined();
  expect(await summary(owner)).toBe(before.owner);
});
