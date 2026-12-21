import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  queuedPrompts,
  SESSION_RECOVERY_CAPABILITY,
  type EventBody,
  type OrchestratorHome,
  type Project,
  type SessionDetail,
  type SessionEvent,
} from '@app/protocol';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { DATABASE, type Db } from '../src/db/database.js';
import { pendingSessionPermissions } from '../src/events/pending-permissions.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import type { RunningServer } from '../src/server.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let server: RunningServer;
let provider: StubSandboxProvider;
let api: ApiClient;
let config: ReturnType<typeof testConfig>;
const runners: FakeRunner[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  provider = new StubSandboxProvider();
  server = await startTestServer(config, provider);
  api = new ApiClient(server.url);
  await api.login();
});

afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.close()));
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

async function connect(sandboxId: string, workspaces: string[] = [], extra: string[] = []) {
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(runner);
  await runner.connect(
    [],
    [SESSION_RECOVERY_CAPABILITY, 'orchestrator.tools', 'prompt.source', 'git.branches', ...extra],
    workspaces,
  );
  return runner;
}

const ready: EventBody = {
  type: 'session.ready',
  payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
};

async function setup(session?: Pick<SessionDetail, 'id' | 'sandboxId'>) {
  session ??= await api.json<SessionDetail>('POST', '/api/sessions', { name: 'recovery' });
  const sandboxId = session.sandboxId!;
  await waitForSandboxStart(api, session.id);
  const old = await connect(sandboxId);
  const attach = await old.nextCommand('session.attach');
  expect(attach.nextSeq).toBe(2);
  await old.emit(session.id, 2, [ready]);
  expect(old.acked.get(session.id)).toBe(2);
  return { sessionId: session.id, sandboxId, old, attach };
}

function history(sessionId: string) {
  return api.json<{ events: SessionEvent[] }>('GET', `/api/sessions/${sessionId}/events`);
}

it('fences the old buffer, resets runtime state and durably reattaches from the stored sequence', async () => {
  const { sessionId, sandboxId, old } = await setup();
  const turnId = 'turn';
  const runningId = randomUUID();
  const queuedId = randomUUID();
  const pending = await api.json<{ commandId: string }>(
    'POST',
    `/api/sessions/${sessionId}/prompts`,
    { text: 'This unacknowledged command must be retired' },
  );
  const bodies: EventBody[] = [
    { type: 'user.message', payload: { commandId: runningId, text: 'Running' } },
    { type: 'turn.started', payload: { turnId, commandId: runningId } },
    {
      type: 'permission.requested',
      payload: {
        turnId,
        requestId: 'request',
        toolCallId: 'tool',
        title: 'Allow?',
        description: null,
        options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }],
      },
    },
    { type: 'user.message', payload: { commandId: queuedId, text: 'Queued in the lost buffer' } },
  ];
  await old.emit(sessionId, 3, bodies);
  expect(old.acked.get(sessionId)).toBe(6);
  const before = (await history(sessionId)).events;

  const first = await connect(sandboxId, [sessionId]);
  const recoveryFrame = await waitFor(
    () => first.received.find((frame) => frame.type === 'command'),
    'replacement attach without acknowledging it',
  );
  const recovery = recoveryFrame.command;
  expect(recovery).toMatchObject({ recovery: true, nextSeq: 8 });
  expect(first.acked.get(sessionId)).toBe(7);
  expect((await api.json<SessionDetail>('GET', `/api/sessions/${sessionId}`)).status).toBe(
    'provisioning',
  );
  await first.close();

  const replacement = await connect(sandboxId, [sessionId]);
  expect(await replacement.nextCommand('session.attach')).toEqual(recovery);
  expect(replacement.acked.get(sessionId)).toBe(7);
  const db = server.app.get<Db>(DATABASE);
  expect(await pendingSessionPermissions(db, sessionId, 7)).toEqual(new Set());
  expect(
    await db
      .selectFrom('runner_commands')
      .select(['status', 'error'])
      .where('id', '=', pending.commandId)
      .executeTakeFirstOrThrow(),
  ).toEqual({ status: 'rejected', error: 'runner buffer lost' });

  await replacement.emit(sessionId, 8, [ready]);
  expect(replacement.acked.get(sessionId)).toBe(8);
  const after = (await history(sessionId)).events;
  expect(after.slice(0, 6)).toEqual(before);
  expect(after.slice(6).map(({ type, seq }) => [type, seq])).toEqual([
    ['session.recovering', 7],
    ['session.ready', 8],
  ]);
  expect(queuedPrompts(after)).toEqual([]);
  expect((await api.json<SessionDetail>('GET', `/api/sessions/${sessionId}`)).status).toBe('ready');
});

it('reattaches with the agent options in effect, not those of the first attach', async () => {
  const created = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'options recovery',
    agentOptions: { autoCompactWindow: '1m' },
  });
  const options = ['session.configure', 'agent_options'];
  const sessionId = created.id;
  const sandboxId = created.sandboxId!;
  await waitForSandboxStart(api, sessionId);
  const old = await connect(sandboxId, [], options);
  const attach = await old.nextCommand('session.attach');
  expect(attach.agentOptions).toEqual({ autoCompactWindow: '1m' });
  await old.emit(sessionId, 2, [ready]);
  await old.emit(sessionId, 3, [
    {
      type: 'session.configured',
      payload: {
        commandId: randomUUID(),
        model: null,
        effort: null,
        approvalMode: 'approve_for_me',
        agentOptions: { fastMode: true },
      },
    },
  ]);
  const first = await connect(sandboxId, [sessionId], options);
  const recoveryFrame = await waitFor(
    () => first.received.find((frame) => frame.type === 'command'),
    'replacement attach',
  );
  expect(recoveryFrame.command).toMatchObject({
    recovery: true,
    agentOptions: { fastMode: true },
  });
  await first.close();
});

it('supplies the last committed branch head to the replacement runner', async () => {
  const project = await api.json<Project>('POST', '/api/projects', {
    name: 'Branch recovery project',
    repoUrl: 'https://example.test/branch-recovery.git',
    defaultBranch: 'main',
  });
  const session = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'Branch recovery worker',
    projectId: project.id,
  });
  const { sessionId, sandboxId, old, attach } = await setup(session);
  const branch = attach.branch;
  if (branch === undefined) throw new Error('Expected the assigned branch in the attach');
  const baseCommit = 'a'.repeat(40);
  const headCommit = 'b'.repeat(40);
  await old.emit(sessionId, 3, [
    { type: 'branch.created', payload: { branch, baseBranch: 'main', baseCommit } },
    {
      type: 'branch.pushed',
      payload: {
        branch,
        headCommit,
        previousCommit: null,
        forced: false,
        commitCount: 0,
        commits: [],
      },
    },
  ]);
  expect(old.acked.get(sessionId)).toBe(4);

  const replacement = await connect(sandboxId, [sessionId]);
  expect(await replacement.nextCommand('session.attach')).toMatchObject({
    nextSeq: 6,
    recovery: true,
    recoveryBranch: { branch, baseBranch: 'main', baseCommit, headCommit },
  });
});

it('supplies a recovering orchestrator with recent committed conversation context', async () => {
  const project = await api.json<Project>('POST', '/api/projects', {
    name: 'Recovery project',
    repoUrl: 'https://example.test/recovery.git',
    defaultBranch: 'main',
  });
  const { session } = await api.json<OrchestratorHome>(
    'POST',
    `/api/projects/${project.id}/orchestrator`,
    { driver: 'fake' },
  );
  if (session === null) throw new Error('Expected an orchestrator session');

  const { sessionId, sandboxId, old } = await setup(session);
  const commandId = randomUUID();
  await old.emit(sessionId, 3, [
    { type: 'user.message', payload: { commandId, text: 'Keep this conversation' } },
    { type: 'turn.started', payload: { turnId: 'turn', commandId } },
    {
      type: 'assistant.delta',
      payload: { turnId: 'turn', messageId: 'reply', text: 'Saved reply' },
    },
    { type: 'user.message', payload: { commandId: randomUUID(), text: 'Still queued' } },
  ]);
  expect(old.acked.get(sessionId)).toBe(6);

  const replacement = await connect(sandboxId, [sessionId]);
  expect(await replacement.nextCommand('session.attach')).toMatchObject({
    nextSeq: 8,
    recovery: true,
    conversationContext: JSON.stringify([
      { role: 'user', text: 'Keep this conversation' },
      { role: 'assistant', text: 'Saved reply' },
    ]),
  });
});

it('ends a session with saved history when a connected runner has neither its buffer nor workspace', async () => {
  const { sessionId, sandboxId } = await setup();
  const replacement = await connect(sandboxId);
  expect(replacement.acked.has(sessionId)).toBe(false);
  const events = (await history(sessionId)).events;
  expect(events.slice(-2)).toMatchObject([
    {
      seq: 3,
      type: 'session.history_incomplete',
      payload: { reason: 'runner_buffer_lost', lastStoredSeq: 2 },
    },
    { seq: 4, type: 'session.failed', payload: { reason: 'workspace_unavailable' } },
  ]);
  await waitFor(
    () => provider.removed.find((entry) => entry.sandboxId === sandboxId),
    'sandbox cleaned up',
  );
});

it('labels a missing sandbox volume and retains the committed history', async () => {
  const { sessionId, sandboxId } = await setup();
  const state = provider.states.get(sandboxId)!;
  provider.states.set(sandboxId, { ...state, status: 'missing', volumeMissing: true });
  await server.app.get(SandboxesService).monitorTick();
  const events = await waitFor(async () => {
    const { events } = await history(sessionId);
    return events.at(-1)?.type === 'session.crashed' ? events : undefined;
  }, 'volume loss is visible');
  expect(events.slice(-3)).toMatchObject([
    { seq: 2, type: 'session.ready' },
    { seq: 3, type: 'session.history_incomplete' },
    { seq: 4, type: 'session.crashed', payload: { reason: 'volume_missing' } },
  ]);
});
