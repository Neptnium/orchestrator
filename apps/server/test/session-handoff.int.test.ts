import { randomBytes, randomUUID } from 'node:crypto';
import {
  AgentCredentialResponseSchema,
  runnerAgentCredentialPath,
  SANDBOX_WAKE_ATTEMPT_ENV,
} from '@app/protocol';
import type {
  AgentAccount,
  AuditEventPage,
  Continuation,
  CreatedInvitation,
  EventBody,
  HandoffReceiver,
  Me,
  NotificationList,
  OrganizationRole,
  Project,
  SessionDetail,
  SessionSummary,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { AgentLoginsService } from '../src/agent-accounts/agent-logins.service.js';
import {
  AGENT_CREDENTIAL_PROVIDER,
  type AgentCredentialProvider,
} from '../src/agent-credentials/agent-credential-provider.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import { ApiClient, FakeRunner, waitFor, waitForSandboxStart } from './harness.js';
import {
  attach,
  createProject,
  createSession,
  history,
  READY,
  startSettingsServer,
  stopSettingsServer,
  waitForStatus,
  type SettingsTestServer,
} from './settings-harness.js';

const PASSWORD = 'handoff-fixture-password';
const CAPABILITIES = [
  'session.transfer',
  'git.branches',
  'session.configure',
  'agent_credential.fetch',
  'model_gateway',
  'sandbox.sleep',
];
let test: SettingsTestServer;
let owner: Me;

beforeAll(async () => {
  test = await startSettingsServer({
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
    ORCH_SANDBOX_AGENTS_IMAGE: 'test-agents-image',
    ORCH_SANDBOX_IDLE_STOP_MINUTES: '1',
    ORCH_MONITOR_INTERVAL_MS: '60000',
  });
  owner = await test.api.json('GET', '/api/auth/me');
});

beforeEach(async () => {
  await test.db.deleteFrom('login_attempts').execute();
});

afterEach(async () => {
  for (const close of test.cleanups.splice(0).reverse()) await close();
});

afterAll(async () => {
  await stopSettingsServer(test);
});

function handoff(id: string, suffix: string): string {
  return `/api/sessions/${id}/handoff/${suffix}`;
}

async function member(
  project: Project,
  role: OrganizationRole,
): Promise<{ api: ApiClient; me: Me }> {
  const invitation = await test.api.json<CreatedInvitation>(
    'POST',
    `/api/organizations/${project.organizationId}/invitations`,
    { email: `${randomUUID()}@example.test`, role },
  );
  const api = new ApiClient(test.server.url);
  const me = await api.json<Me>('POST', '/api/invitations/register', {
    token: invitation.token,
    password: PASSWORD,
  });
  expect((await api.login(invitation.email, PASSWORD)).status).toBe(200);
  return { api, me };
}

async function readyWorker(project: Project, driver: SessionDetail['driver'] = 'fake') {
  const session = await createSession(test.api, { projectId: project.id, driver });
  const { runner, command } = await attach(test, session, CAPABILITIES);
  await runner.emit(session.id, command.nextSeq, READY);
  const snapshot = await waitForStatus(test.api, session.id, 'ready');
  return { session: snapshot, runner, seq: snapshot.lastSeq + 1 };
}

function tickSandboxes() {
  return test.server.app.get(SandboxesService).monitorTick();
}

async function sleepWorker(session: SessionDetail, runner: FakeRunner, seq: number) {
  const sandboxId = session.sandboxId!;
  const past = sql<Date>`clock_timestamp() - interval '2 minutes'`;
  await test.db
    .updateTable('sessions')
    .set({ updated_at: past })
    .where('id', '=', session.id)
    .execute();
  await test.db
    .updateTable('sandboxes')
    .set({ idle_activity_at: past })
    .where('id', '=', sandboxId)
    .execute();
  await test.db
    .updateTable('runner_commands')
    .set({ created_at: past })
    .where('sandbox_id', '=', sandboxId)
    .execute();
  await tickSandboxes();
  const { commandId } = await runner.nextCommand('sandbox.sleep');
  await runner.emit(session.id, seq, [{ type: 'session.sleeping', payload: { commandId } }]);
  await tickSandboxes();
  await waitFor(async () => {
    const snapshot = await test.api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
    return snapshot.sandbox?.status === 'sleeping' ? snapshot : undefined;
  }, 'source sandbox asleep');
  return seq + 1;
}

async function resumeWorker(session: SessionDetail, api: ApiClient, seq: number) {
  const sandboxId = session.sandboxId!;
  await tickSandboxes();
  await waitForSandboxStart(api, session.id);
  const runner = new FakeRunner(test.server.url, sandboxId, test.provider.tokenOf(sandboxId));
  test.cleanups.push(() => runner.close());
  await runner.connect([{ sessionId: session.id, lastSeq: seq - 1 }], CAPABILITIES);
  const attemptId = test.provider.specs.get(sandboxId)?.env[SANDBOX_WAKE_ATTEMPT_ENV];
  expect(attemptId).toBeTruthy();
  await runner.emit(session.id, seq, [
    { type: 'session.resume_result', payload: { attemptId: attemptId!, error: null } },
  ]);
  await tickSandboxes();
  return runner;
}

async function fetchCredential(session: SessionDetail) {
  const requestId = randomUUID();
  const response = await fetch(`${test.server.url}${runnerAgentCredentialPath(session.id)}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${test.provider.tokenOf(session.sandboxId ?? '')}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ requestId }),
  });
  expect(response.status).toBe(200);
  return AgentCredentialResponseSchema.parse(await response.json());
}

function addCodexKey(api: ApiClient): Promise<AgentAccount> {
  return api.json('POST', '/api/agent-accounts', {
    agent: 'codex',
    secret: `sk-${randomBytes(35).toString('hex')}`,
  });
}

function noteTurn(command: { commandId: string; text: string }, response: string): EventBody[] {
  return [
    { type: 'user.message', payload: { commandId: command.commandId, text: command.text } },
    { type: 'turn.started', payload: { commandId: command.commandId, turnId: 'draft-turn' } },
    {
      type: 'assistant.delta',
      payload: { turnId: 'draft-turn', messageId: 'note', text: response },
    },
    {
      type: 'turn.completed',
      payload: { turnId: 'draft-turn', stopReason: 'end_turn', usage: null },
    },
  ];
}

it('moves ownership and the notification, preserving access through the project', async () => {
  const project = await createProject(test.api, { visibility: 'private' });
  const receiver = await member(project, 'member');
  const admin = await member(project, 'admin');
  const viewer = await member(project, 'viewer');
  test.cleanups.push(async () => {
    await test.api.json(
      'PATCH',
      `/api/organizations/${project.organizationId}/members/${admin.me.id}`,
      {
        role: 'member',
      },
    );
  });
  await test.api.json('PATCH', `/api/projects/${project.id}/access`, {
    memberIds: [receiver.me.id, viewer.me.id],
  });
  const outsider = await test.other.json<Me>('GET', '/api/auth/me');
  const { session, runner, seq } = await readyWorker(project);
  const transfer = handoff(session.id, 'transfer');
  const receivers = handoff(session.id, 'receivers');
  const choices = await test.api.json<HandoffReceiver[]>('GET', receivers);
  expect(choices.map(({ id }) => id).sort()).toEqual([receiver.me.id, admin.me.id].sort());
  expect((await receiver.api.request('GET', receivers)).status).toBe(403);
  expect((await viewer.api.request('POST', transfer, { receiverId: receiver.me.id })).status).toBe(
    403,
  );
  expect((await test.other.request('GET', receivers)).status).toBe(404);
  for (const id of [viewer.me.id, outsider.id, owner.id]) {
    expect((await test.api.request('POST', transfer, { receiverId: id })).status).toBe(403);
  }

  await admin.api.json('POST', transfer, {
    receiverId: receiver.me.id,
    note: 'Pick up the tests.',
  });
  const {
    kind: _kind,
    sessionId: _sessionId,
    conversationContext: _context,
    ...payload
  } = await runner.nextCommand('session.transfer');
  const events = await runner.emit(session.id, seq, [{ type: 'session.transferred', payload }]);
  runner.send({ type: 'events', sessionId: session.id, events });
  expect(
    await receiver.api.json<SessionSummary[]>(
      'GET',
      `/api/sessions?projectId=${project.id}&mine=true`,
    ),
  ).toMatchObject([{ id: session.id, ownerId: receiver.me.id }]);
  expect(await test.api.json('GET', `/api/sessions?projectId=${project.id}&mine=true`)).toEqual([]);
  expect(await test.api.json('GET', `/api/sessions/${session.id}`)).toMatchObject({
    ownerId: receiver.me.id,
  });
  expect(
    (await history(receiver.api, session.id)).filter(({ type }) => type === 'session.transferred'),
  ).toMatchObject([
    {
      payload: {
        actorId: admin.me.id,
        fromUserId: owner.id,
        toUserId: receiver.me.id,
        note: 'Pick up the tests.',
      },
    },
  ]);
  const { notifications } = await receiver.api.json<NotificationList>('GET', '/api/notifications');
  expect(notifications).toMatchObject([{ sessionId: session.id, type: 'session_transferred' }]);
  const { events: audit } = await admin.api.json<AuditEventPage>(
    'GET',
    `/api/audit/events?action=session.transfer&organizationId=${project.organizationId}`,
  );
  expect(audit).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        action: 'session.transfer',
        outcome: 'success',
        organizationId: project.organizationId,
        target: { kind: 'session', id: session.id },
      }),
    ]),
  );
});

it('uses private project access for both the receiver picker and transfer', async () => {
  const project = await createProject(test.api, { visibility: 'private' });
  const invited = await member(project, 'member');
  const unselected = await member(project, 'member');
  const admin = await member(project, 'admin');
  await test.api.json('PATCH', `/api/projects/${project.id}/access`, {
    memberIds: [invited.me.id],
  });
  const { session } = await readyWorker(project);
  const path = handoff(session.id, 'receivers');
  const receivers = await test.api.json<HandoffReceiver[]>('GET', path);
  expect(receivers.map(({ id }) => id).sort()).toEqual([invited.me.id, admin.me.id].sort());
  expect((await unselected.api.request('GET', path)).status).toBe(404);
  const transfer = handoff(session.id, 'transfer');
  expect((await test.api.request('POST', transfer, { receiverId: unselected.me.id })).status).toBe(
    403,
  );
  await test.api.json('POST', transfer, { receiverId: invited.me.id });
  expect(await invited.api.json('GET', `/api/sessions/${session.id}`)).toMatchObject({
    ownerId: invited.me.id,
  });
});

it('transfers a sleeping sandbox and refreshes ownership when the receiver wakes it', async () => {
  const project = await createProject(test.api);
  const receiver = await member(project, 'member');
  const { session, runner, seq } = await readyWorker(project);
  const wakeSeq = await sleepWorker(session, runner, seq);
  await test.api.json('POST', handoff(session.id, 'transfer'), { receiverId: receiver.me.id });
  await tickSandboxes();
  expect(await receiver.api.json('GET', `/api/sessions/${session.id}`)).toMatchObject({
    ownerId: receiver.me.id,
    sandbox: { status: 'sleeping' },
  });

  const tree = await receiver.api.request('GET', `/api/sessions/${session.id}/workspace/tree`);
  expect(tree.status).toBe(503);
  await tree.body?.cancel();
  const resumed = await resumeWorker(session, receiver.api, wakeSeq);
  const {
    kind: _kind,
    sessionId: _sessionId,
    conversationContext: _context,
    ...payload
  } = await resumed.nextCommand('session.transfer');
  await resumed.emit(session.id, wakeSeq + 1, [{ type: 'session.transferred', payload }]);
  expect(
    (await history(receiver.api, session.id)).filter(({ type }) => type === 'session.transferred'),
  ).toMatchObject([{ payload: { fromUserId: owner.id, toUserId: receiver.me.id } }]);
  await receiver.api.json('POST', `/api/sessions/${session.id}/prompts`, { text: 'Keep going' });
  expect(await resumed.nextCommand('session.prompt')).toMatchObject({ text: 'Keep going' });
});

it('wakes a sleeping source to draft a note and can launch once the source sleeps again', async () => {
  const project = await createProject(test.api);
  const { session, runner, seq } = await readyWorker(project);
  const wakeSeq = await sleepWorker(session, runner, seq);
  const path = handoff(session.id, 'continuation');
  const draft = await test.api.json<Continuation>('POST', path);
  expect(draft.status).toBe('writing');
  const resumed = await resumeWorker(session, test.api, wakeSeq);
  const prompt = await resumed.nextCommand('session.prompt');
  const noteEvents = noteTurn(prompt, 'Notes from the sleeping source');
  await resumed.emit(session.id, wakeSeq + 1, noteEvents);
  expect(await test.api.json('GET', path)).toMatchObject({
    status: 'draft',
    note: 'Notes from the sleeping source',
  });
  await sleepWorker(session, resumed, wakeSeq + 1 + noteEvents.length);

  const started = await test.api.json<Continuation>('POST', `${path}/start`, {
    draftId: draft.id,
    note: 'Reviewed note',
    driver: 'fake',
    model: null,
  });
  const successor = await test.api.json<SessionDetail>(
    'GET',
    `/api/sessions/${started.successorId}`,
  );
  const next = await attach(test, successor, CAPABILITIES);
  expect(next.command).toMatchObject({ baseBranch: session.branch, requireBranch: true });
  expect((await test.provider.inspect(session.sandboxId!)).status).toBe('missing');
  await next.runner.emit(successor.id, next.command.nextSeq, READY);
  expect(await next.runner.nextCommand('session.prompt')).toMatchObject({ text: 'Reviewed note' });
  await waitForStatus(test.api, session.id, 'stopped');
  expect((await test.provider.inspect(session.sandboxId!)).status).toBe('missing');
  expect(await history(test.api, session.id)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'session.continued_in',
        payload: { sessionId: successor.id },
      }),
    ]),
  );
  expect(await history(test.api, successor.id)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'session.continued_from',
        payload: { sessionId: session.id },
      }),
    ]),
  );
});

it('refuses transfers while a prompt is acknowledged but not started or while its turn is open', async () => {
  const project = await createProject(test.api);
  const receiver = await member(project, 'member');
  const { session, runner, seq } = await readyWorker(project);
  const path = handoff(session.id, 'transfer');
  await test.api.json('POST', `/api/sessions/${session.id}/prompts`, { text: 'Work in progress' });
  const prompt = await runner.nextCommand('session.prompt');
  expect((await test.api.request('POST', path, { receiverId: receiver.me.id })).status).toBe(409);
  await runner.emit(session.id, seq, noteTurn(prompt, 'Finished').slice(0, 2));
  expect((await test.api.request('POST', path, { receiverId: receiver.me.id })).status).toBe(409);
  await runner.emit(session.id, seq + 2, noteTurn(prompt, 'Finished').slice(2));
  expect((await test.api.request('POST', path, { receiverId: receiver.me.id })).status).toBe(202);
});

it('refuses to transfer Codex after it was allowed to use a sandbox-local login', async () => {
  const project = await createProject(test.api);
  const receiver = await member(project, 'member');
  const { session } = await readyWorker(project, 'codex');
  expect((await fetchCredential(session)).sealed).toBeNull();

  const path = handoff(session.id, 'transfer');
  const input = { receiverId: receiver.me.id };
  const response = await test.api.request('POST', path, input);
  expect(response.status).toBe(409);
  expect(await response.text()).toContain('Continue in a new session');

  const key = await addCodexKey(test.api);
  try {
    expect((await fetchCredential(session)).sealed).toBeNull();
    const next = await readyWorker(project, 'codex');
    expect(next.session.accountId).toBe(key.id);
    expect((await fetchCredential(next.session)).sealed).not.toBeNull();
    expect((await test.api.request('POST', path, input)).status).toBe(409);
    expect(await test.api.json('GET', `/api/sessions/${session.id}`)).toMatchObject({
      ownerId: owner.id,
    });
  } finally {
    await test.api.json('DELETE', `/api/agent-accounts/${key.id}`, undefined, [204]);
  }
});

it('transfers gateway-only Codex and uses the receiver’s API account', async () => {
  const project = await createProject(test.api);
  const receiver = await member(project, 'member');
  const sourceKey = await addCodexKey(test.api);
  const receiverKey = await addCodexKey(receiver.api);
  try {
    const { session } = await readyWorker(project, 'codex');
    expect((await fetchCredential(session)).sealed).not.toBeNull();

    await test.api.json('POST', handoff(session.id, 'transfer'), { receiverId: receiver.me.id });
    expect((await fetchCredential(session)).sealed).not.toBeNull();
    const provider = test.server.app.get<AgentCredentialProvider>(AGENT_CREDENTIAL_PROVIDER);
    expect(await provider.apiKeyFor({ sessionId: session.id, driver: 'codex' })).toMatchObject({
      accountId: receiverKey.id,
    });
  } finally {
    await test.api.json('DELETE', `/api/agent-accounts/${sourceKey.id}`, undefined, [204]);
    await receiver.api.json('DELETE', `/api/agent-accounts/${receiverKey.id}`, undefined, [204]);
  }
});

it('refuses a teammate without a usable Claude Code credential and leaves ownership intact', async () => {
  const project = await createProject(test.api);
  const missing = await member(project, 'member');
  const eligible = await member(project, 'member');
  const addClaudeKey = (api: ApiClient) =>
    api.json<AgentAccount>('POST', '/api/agent-accounts', {
      agent: 'claude-code',
      secret: `sk-ant-api03-${randomBytes(35).toString('hex')}`,
    });
  const sourceKey = await addClaudeKey(test.api);
  const receiverKey = await addClaudeKey(eligible.api);
  try {
    const { session } = await readyWorker(project, 'claude-code');
    expect((await fetchCredential(session)).sealed).not.toBeNull();

    const rejected = await test.api.request('POST', handoff(session.id, 'transfer'), {
      receiverId: missing.me.id,
    });
    expect(rejected.status).toBe(409);
    expect(await rejected.text()).toContain('Agent accounts');
    expect(await test.api.json('GET', `/api/sessions/${session.id}`)).toMatchObject({
      ownerId: owner.id,
      status: 'ready',
    });
    expect(await test.api.json('GET', handoff(session.id, 'receivers'))).toEqual([
      { id: eligible.me.id, email: eligible.me.email },
    ]);
  } finally {
    await test.api.json('DELETE', `/api/agent-accounts/${sourceKey.id}`, undefined, [204]);
    await eligible.api.json('DELETE', `/api/agent-accounts/${receiverKey.id}`, undefined, [204]);
  }
});

it('switches direct credentials and refuses a receiver or source with a CLI login mount', async () => {
  const project = await createProject(test.api);
  const receiver = await member(project, 'member');
  const credentials = test.server.app.get<AgentCredentialProvider>(AGENT_CREDENTIAL_PROVIDER);
  const token = () => `sk-ant-oat01-${randomBytes(35).toString('hex')}`;
  const previous = token();
  const next = token();
  const sourceAccount = await test.api.json<AgentAccount>('POST', '/api/agent-accounts', {
    agent: 'claude-code',
    secret: previous,
  });
  const receiverAccount = await receiver.api.json<AgentAccount>('POST', '/api/agent-accounts', {
    agent: 'claude-code',
    secret: next,
  });
  const { session, runner, seq } = await readyWorker(project, 'claude-code');
  const subject = { sessionId: session.id, driver: 'claude-code' } as const;
  expect(await credentials.credentialFor(subject)).toEqual([
    { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: previous },
  ]);
  const transfer = handoff(session.id, 'transfer');
  await test.api.json('POST', transfer, { receiverId: receiver.me.id });
  await test.server.app.get(AgentLoginsService).tick();
  const path = `/api/sessions/${session.id}`;
  expect(await receiver.api.json<SessionDetail>('GET', path)).toMatchObject({
    ownerId: receiver.me.id,
    accountId: receiverAccount.id,
  });
  expect(
    await test.db
      .selectFrom('agent_account_deliveries')
      .select('account_id')
      .where('session_id', '=', session.id)
      .execute(),
  ).toEqual([{ account_id: sourceAccount.id }]);
  const {
    kind: _kind,
    sessionId: _sessionId,
    conversationContext: _context,
    ...payload
  } = await runner.nextCommand('session.transfer');
  await runner.emit(session.id, seq, [{ type: 'session.transferred', payload }]);
  expect(await credentials.credentialFor(subject)).toEqual([
    { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: next },
  ]);
  expect(
    await test.db
      .selectFrom('agent_account_deliveries')
      .select('account_id')
      .where('session_id', '=', session.id)
      .execute(),
  ).toEqual([{ account_id: receiverAccount.id }]);

  const mountedId = randomUUID();
  await test.db
    .insertInto('agent_accounts')
    .values({
      id: mountedId,
      user_id: owner.id,
      agent: 'claude-code',
      kind: 'cli_login',
      label: 'Fixture sign-in',
      signed_in: true,
      sealed: null,
      key_id: null,
      hint: null,
    })
    .execute();
  await test.api.json('PUT', '/api/agent-accounts/default', {
    agent: 'claude-code',
    accountId: mountedId,
  });
  const refusal = await receiver.api.request('POST', transfer, { receiverId: owner.id });
  expect(refusal.status).toBe(409);
  expect(await refusal.text()).toContain('Continue in a new session');
  const mounted = await readyWorker(project, 'claude-code');
  const sandbox = await test.db
    .selectFrom('sandboxes')
    .select('agent_home_account_id')
    .where('id', '=', mounted.session.sandboxId ?? '')
    .executeTakeFirstOrThrow();
  expect(sandbox.agent_home_account_id).toBe(mountedId);
  expect(
    (
      await test.api.request('POST', handoff(mounted.session.id, 'transfer'), {
        receiverId: receiver.me.id,
      })
    ).status,
  ).toBe(409);
  await test.db
    .deleteFrom('agent_accounts')
    .where('user_id', 'in', [owner.id, receiver.me.id])
    .execute();
});

it('persists and edits a note from a normal turn, then links the sessions and stops the source after readiness', async () => {
  const project = await createProject(test.api);
  const { session, runner, seq } = await readyWorker(project);
  const base = handoff(session.id, 'continuation');
  const asked = await test.api.json<Continuation>('POST', base);
  expect(asked).toMatchObject({ status: 'writing', note: null });
  expect(await test.api.json('POST', base)).toEqual(asked);
  const prompt = await runner.nextCommand('session.prompt');
  expect(prompt.text).toContain('state of the branch');
  const responses = noteTurn(prompt, 'Generated note');
  responses.splice(2, 0, {
    type: 'assistant.delta',
    payload: { turnId: 'draft-turn', messageId: 'preamble', text: 'I will summarize the work.' },
  });
  await runner.emit(session.id, seq, responses);
  const draft = await test.api.json<Continuation>('GET', base);
  expect(draft).toMatchObject({ id: asked.id, status: 'draft', note: 'Generated note' });

  const edited = {
    draftId: draft.id,
    note: 'Edited note',
    driver: 'fake',
    model: 'selected-model',
  };
  const started = await test.api.json<Continuation>('POST', `${base}/start`, edited);
  expect(started).toMatchObject({
    status: 'starting',
    note: edited.note,
    successorId: expect.any(String) as string,
  });
  expect(await test.api.json('POST', `${base}/start`, edited)).toEqual(started);
  expect(
    (await test.api.request('POST', `/api/sessions/${session.id}/prompts`, { text: 'Too late' }))
      .status,
  ).toBe(409);
  const successorId = started.successorId ?? '';
  const successor = await test.api.json<SessionDetail>('GET', `/api/sessions/${successorId}`);
  expect(successor).toMatchObject({
    projectId: project.id,
    ownerId: owner.id,
    driver: 'fake',
    model: edited.model,
  });
  const next = await attach(test, successor, CAPABILITIES);
  expect(next.command).toMatchObject({
    baseBranch: session.branch,
    requireBranch: true,
    nextSeq: 3,
  });
  expect(await next.runner.nextCommand('session.prompt')).toMatchObject({ text: edited.note });
  expect(await test.api.json('GET', base)).toMatchObject({ status: 'starting' });
  expect(
    runner.received.some(
      (message) => message.type === 'command' && message.command.kind === 'session.detach',
    ),
  ).toBe(false);

  await next.runner.emit(successorId, next.command.nextSeq, READY);
  await runner.nextCommand('session.detach');
  await runner.emit(session.id, seq + responses.length, [
    { type: 'session.detached', payload: { reason: 'stop_requested' } },
  ]);
  await waitForStatus(test.api, session.id, 'stopped');
  expect(await test.api.json('GET', base)).toMatchObject({ status: 'continued', successorId });
  expect(await history(test.api, session.id)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'session.continued_in',
        payload: { sessionId: successorId },
      }),
    ]),
  );
  expect(await history(test.api, successorId)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'session.continued_from',
        payload: { sessionId: session.id },
      }),
    ]),
  );
  const actions = await test.db
    .selectFrom('audit_events')
    .select('action')
    .where('target_id', '=', session.id)
    .where('outcome', '=', 'success')
    .execute();
  expect(actions.map(({ action }) => action)).toEqual(
    expect.arrayContaining(['session.continuation_request', 'session.continuation_start']),
  );
});

it('leaves the source running when the successor fails to check out its branch', async () => {
  const project = await createProject(test.api);
  const { session, runner, seq } = await readyWorker(project);
  const base = handoff(session.id, 'continuation');
  const asked = await test.api.json<Continuation>('POST', base);
  await runner.emit(
    session.id,
    seq,
    noteTurn(await runner.nextCommand('session.prompt'), 'Ready to retry.'),
  );
  const writing = await test.api.json<Continuation>('POST', `${base}/start`, {
    draftId: asked.id,
    note: 'Preserve this note.',
    driver: 'fake',
    model: null,
  });
  const successor = await test.api.json<SessionDetail>(
    'GET',
    `/api/sessions/${writing.successorId ?? ''}`,
  );
  const next = await attach(test, successor, CAPABILITIES);
  await next.runner.emit(successor.id, next.command.nextSeq, [
    {
      type: 'agent.error',
      payload: {
        turnId: null,
        code: 'continuation_branch_failed',
        message: 'Fixture checkout failed',
        fatal: true,
      },
    },
  ]);
  await next.runner.nextCommand('session.detach');
  await next.runner.emit(successor.id, next.command.nextSeq + 1, [
    { type: 'session.detached', payload: { reason: 'driver_failed' } },
  ]);
  await waitFor(async () => {
    const current = await test.api.json<Continuation>('GET', base);
    return current.status === 'failed' ? current : undefined;
  }, 'failed continuation');
  expect(await test.api.json('GET', base)).toMatchObject({
    status: 'failed',
    note: 'Preserve this note.',
  });
  expect(await test.api.json('GET', `/api/sessions/${session.id}`)).toMatchObject({
    status: 'ready',
  });
});
