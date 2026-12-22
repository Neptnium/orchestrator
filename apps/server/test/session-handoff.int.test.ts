import { randomBytes, randomUUID } from 'node:crypto';
import {
  AgentCredentialResponseSchema,
  IdSchema,
  organizationTeamsPath,
  resourceTeamsPath,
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
  HandoffRequest,
  Me,
  NotificationList,
  OrganizationRole,
  Project,
  SessionDetail,
  SessionPerson,
  SessionSummary,
  TeamIdentity,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { JobsService } from '../src/jobs/jobs.service.js';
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
  'session.handoff',
  'git.branches',
  'session.configure',
  'agent_credential.fetch',
  'model_gateway',
  'sandbox.sleep',
];
const SETTINGS_OVERRIDES = {
  ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
  ORCH_SANDBOX_AGENTS_IMAGE: 'test-agents-image',
  ORCH_SANDBOX_IDLE_STOP_MINUTES: '1',
  ORCH_MONITOR_INTERVAL_MS: '60000',
  ORCH_SANDBOX_SUSPEND_ON_SHUTDOWN: 'none',
  ORCH_MODEL_GATEWAY_ANTHROPIC_API_KEY_HANDOFF: `fixture-${randomUUID()}`,
};
let test: SettingsTestServer;
let owner: Me;

beforeAll(async () => {
  test = await startSettingsServer(SETTINGS_OVERRIDES);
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
  try {
    await waitForSandboxStart(api, session.id);
  } catch (cause) {
    const sandbox = await test.db
      .selectFrom('sandboxes')
      .select(['status', 'status_reason', 'generation', 'agent_home_account_id'])
      .where('id', '=', sandboxId)
      .executeTakeFirst();
    const commands = await test.db
      .selectFrom('runner_commands')
      .select(['kind', 'status', 'error'])
      .where('sandbox_id', '=', sandboxId)
      .orderBy('position')
      .execute();
    throw new Error(`The sandbox did not wake: ${JSON.stringify({ sandbox, commands })}`, {
      cause,
    });
  }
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

async function requestHandoff(sessionId: string, receiverId: string, note?: string) {
  return test.api.json<HandoffRequest>('POST', handoff(sessionId, 'transfer'), {
    receiverId,
    ...(note === undefined ? {} : { note }),
  });
}

async function confirmHandoff(runner: FakeRunner, sessionId: string, seq: number, action: string) {
  const { transition, commandId } = await runner.nextCommand('session.handoff');
  expect(transition.action).toBe(action);
  await runner.emit(sessionId, seq, [
    { type: 'session.handoff', payload: { ...transition, commandId } },
  ]);
}

it('clears the agent options when a handoff is accepted, like the effort', async () => {
  const project = await createProject(test.api, { visibility: 'private' });
  const receiver = await member(project, 'member');
  await test.api.json('PATCH', `/api/projects/${project.id}/access`, {
    memberIds: [receiver.me.id],
  });
  const { session, runner, seq } = await readyWorker(project);
  await runner.emit(session.id, seq, [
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
  const path = `/api/sessions/${session.id}`;
  expect((await test.api.json<SessionDetail>('GET', path)).agentOptions).toEqual({
    fastMode: true,
  });
  const { handoffId } = await requestHandoff(session.id, receiver.me.id);
  await confirmHandoff(runner, session.id, seq + 1, 'requested');
  await receiver.api.json('POST', handoff(session.id, 'accept'), { handoffId });
  await confirmHandoff(runner, session.id, seq + 2, 'accepted');
  // The runner drops them on the same transition; a later attach sends none.
  expect((await receiver.api.json<SessionDetail>('GET', path)).agentOptions).toBeUndefined();
});

it('lists each invite candidate once after a handoff with overlapping project access', async () => {
  const project = await createProject(test.api, { visibility: 'private' });
  const receiver = await member(project, 'member');
  const candidate = await member(project, 'member');
  await test.api.json('PATCH', `/api/projects/${project.id}/access`, {
    memberIds: [receiver.me.id, candidate.me.id],
  });
  const directory = organizationTeamsPath(IdSchema.parse(project.organizationId));
  const team = await test.api.json<TeamIdentity>('POST', directory, { name: 'Invite candidates' });
  expect(
    (await test.api.request('PUT', `${directory}/${team.id}/members/${candidate.me.id}`)).status,
  ).toBe(204);
  expect(
    (await test.api.request('PUT', resourceTeamsPath('project', project.id), { teamId: team.id }))
      .status,
  ).toBe(204);
  const { session, runner, seq } = await readyWorker(project);
  await createSession(test.api, { projectId: project.id, name: 'Another project session' });

  const { handoffId } = await requestHandoff(session.id, receiver.me.id);
  await confirmHandoff(runner, session.id, seq, 'requested');
  await receiver.api.json('POST', handoff(session.id, 'accept'), { handoffId });
  await confirmHandoff(runner, session.id, seq + 1, 'accepted');

  const path = `/api/sessions/${session.id}/collaborators`;
  const list = () => receiver.api.json<SessionPerson[]>('GET', `${path}/candidates?q=`);
  expect((await list()).map(({ id }) => id).sort()).toEqual([owner.id, candidate.me.id].sort());
  expect((await receiver.api.request('POST', path, { userId: candidate.me.id })).status).toBe(204);
  expect((await list()).map(({ id }) => id)).toEqual([owner.id]);
});

it('fences running and queued work, invites a reader, and changes ownership only after acceptance', async () => {
  const project = await createProject(test.api, { visibility: 'private' });
  const receiver = await member(project, 'member');
  const admin = await member(project, 'admin');
  const viewer = await member(project, 'viewer');
  await test.api.json('PATCH', `/api/projects/${project.id}/access`, {
    memberIds: [receiver.me.id, viewer.me.id],
  });
  const { session, runner, seq } = await readyWorker(project);
  const prompts = `/api/sessions/${session.id}/prompts`;
  await test.api.json('POST', prompts, { text: 'Work in progress' });
  const active = await runner.nextCommand('session.prompt');
  await runner.emit(session.id, seq, noteTurn(active, 'Finished').slice(0, 2));
  await test.api.json('POST', prompts, { text: 'Queued work' });
  const queued = await runner.nextCommand('session.prompt');

  const choices = await test.api.json<HandoffReceiver[]>('GET', handoff(session.id, 'receivers'));
  expect(choices.map(({ id }) => id)).toEqual(
    expect.arrayContaining([receiver.me.id, viewer.me.id]),
  );
  for (const actor of [admin.api, receiver.api, viewer.api]) {
    expect(
      (await actor.request('POST', handoff(session.id, 'transfer'), { receiverId: receiver.me.id }))
        .status,
    ).toBe(403);
  }
  expect((await test.other.request('GET', handoff(session.id, 'request'))).status).toBe(404);

  const request = await requestHandoff(session.id, receiver.me.id, 'Pick up the tests.');
  expect(request).toMatchObject({
    state: 'pending',
    paused: false,
    fromUserId: owner.id,
    toUserId: receiver.me.id,
  });
  const args = { handoffId: request.handoffId };
  expect(await test.api.json('GET', `/api/sessions/${session.id}`)).toMatchObject({
    canWrite: false,
    writeDeniedReason: 'handoff_pending',
  });
  expect((await test.api.request('POST', prompts, { text: 'Fenced' })).status).toBe(409);
  expect((await receiver.api.request('POST', handoff(session.id, 'accept'), args)).status).toBe(
    409,
  );
  expect((await test.api.request('POST', handoff(session.id, 'accept'), args)).status).toBe(403);
  expect((await admin.api.request('POST', handoff(session.id, 'cancel'), args)).status).toBe(403);
  expect((await viewer.api.request('POST', handoff(session.id, 'decline'), args)).status).toBe(403);
  expect(await receiver.api.json('GET', `/api/sessions/${session.id}`)).toMatchObject({
    ownerId: owner.id,
  });
  expect(
    (await receiver.api.json<NotificationList>('GET', '/api/notifications')).notifications,
  ).toMatchObject([{ sessionId: session.id, type: 'session_handoff_requested' }]);

  await runner.emit(session.id, seq + 2, [
    { type: 'user.message', payload: { commandId: queued.commandId, text: queued.text } },
    {
      type: 'turn.completed',
      payload: { turnId: 'draft-turn', stopReason: 'cancelled', usage: null },
    },
    { type: 'prompt.cancelled', payload: { commandId: queued.commandId, reason: 'handoff' } },
  ]);
  await confirmHandoff(runner, session.id, seq + 5, 'requested');
  expect(await receiver.api.json('GET', handoff(session.id, 'request'))).toMatchObject({
    request: { paused: true },
  });
  expect(await receiver.api.json('POST', handoff(session.id, 'accept'), args)).toMatchObject({
    state: 'accepted',
    ready: false,
  });
  expect(await receiver.api.json('GET', `/api/sessions/${session.id}`)).toMatchObject({
    canWrite: false,
    writeDeniedReason: 'handoff_pending',
  });
  expect((await receiver.api.request('POST', prompts, { text: 'Still fenced' })).status).toBe(409);
  await confirmHandoff(runner, session.id, seq + 6, 'accepted');
  expect(await receiver.api.json('GET', handoff(session.id, 'request'))).toEqual({ request: null });
  const resumed = await receiver.api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
  expect(resumed.canWrite).toBe(true);
  expect(resumed.writeDeniedReason).toBeUndefined();
  expect(
    await receiver.api.json<SessionSummary[]>(
      'GET',
      `/api/sessions?projectId=${project.id}&mine=true`,
    ),
  ).toMatchObject([{ id: session.id, ownerId: receiver.me.id }]);
  await receiver.api.json('POST', prompts, { text: 'Continue on my account' });
  expect(await runner.nextCommand('session.prompt')).toMatchObject({
    text: 'Continue on my account',
  });
  const { events: audit } = await test.api.json<AuditEventPage>(
    'GET',
    `/api/audit/events?action=session.handoff_accept&organizationId=${project.organizationId}`,
  );
  expect(audit).toContainEqual(
    expect.objectContaining({
      action: 'session.handoff_accept',
      outcome: 'success',
      target: { kind: 'session', id: session.id },
    }),
  );
});

it('limits the receiver picker to teammates who can read the session', async () => {
  const project = await createProject(test.api, { visibility: 'private' });
  const invited = await member(project, 'viewer');
  const unselected = await member(project, 'member');
  await test.api.json('PATCH', `/api/projects/${project.id}/access`, {
    memberIds: [invited.me.id],
  });
  const { session } = await readyWorker(project);
  const choices = await test.api.json<HandoffReceiver[]>('GET', handoff(session.id, 'receivers'));
  expect(choices.some(({ id }) => id === unselected.me.id)).toBe(false);
  expect(choices).toContainEqual({ id: invited.me.id, email: invited.me.email });
  expect(
    (
      await test.api.request('POST', handoff(session.id, 'transfer'), {
        receiverId: unselected.me.id,
      })
    ).status,
  ).toBe(403);
});

it.each(['declined', 'cancelled', 'expired'] as const)(
  'resumes for the sender after %s',
  async (action) => {
    const project = await createProject(test.api);
    const receiver = await member(project, 'member');
    const { session, runner, seq } = await readyWorker(project);
    const { handoffId } = await requestHandoff(session.id, receiver.me.id);
    await confirmHandoff(runner, session.id, seq, 'requested');
    if (action === 'expired') {
      await test.db
        .updateTable('session_handoff_requests')
        .set({ expires_at: new Date(0) })
        .where('id', '=', handoffId)
        .execute();
      await test.server.app
        .get(JobsService)
        .send('session.handoff_expire', { sessionId: session.id, handoffId });
    } else {
      const [api, route] = action === 'declined' ? [receiver.api, 'decline'] : [test.api, 'cancel'];
      expect(await api.json('POST', handoff(session.id, route), { handoffId })).toMatchObject({
        state: action,
      });
    }
    await confirmHandoff(runner, session.id, seq + 1, action);
    expect(await test.api.json('GET', handoff(session.id, 'request'))).toEqual({ request: null });
    expect(await test.api.json('GET', `/api/sessions/${session.id}`)).toMatchObject({
      ownerId: owner.id,
    });
    await test.api.json('POST', `/api/sessions/${session.id}/prompts`, {
      text: 'Continue with sender',
    });
    expect(await runner.nextCommand('session.prompt')).toMatchObject({
      text: 'Continue with sender',
    });
  },
);

it('wakes a sleeping sandbox to confirm its pause before accepting', async () => {
  const project = await createProject(test.api);
  const receiver = await member(project, 'member');
  const { session, runner, seq } = await readyWorker(project);
  const wakeSeq = await sleepWorker(session, runner, seq);
  const { handoffId } = await requestHandoff(session.id, receiver.me.id);
  const resumed = await resumeWorker(session, test.api, wakeSeq);
  await confirmHandoff(resumed, session.id, wakeSeq + 1, 'requested');
  await receiver.api.json('POST', handoff(session.id, 'accept'), { handoffId });
  await confirmHandoff(resumed, session.id, wakeSeq + 2, 'accepted');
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

it('reselects the recipient’s gateway account and invalidates the sender’s download while paused', async () => {
  const project = await createProject(test.api);
  const receiver = await member(project, 'member');
  const sourceKey = await addCodexKey(test.api);
  const receiverKey = await addCodexKey(receiver.api);
  try {
    const { session, runner, seq } = await readyWorker(project, 'codex');
    expect((await fetchCredential(session)).sealed).not.toBeNull();
    const { handoffId } = await requestHandoff(session.id, receiver.me.id);
    await confirmHandoff(runner, session.id, seq, 'requested');
    const blocked = await fetch(`${test.server.url}${runnerAgentCredentialPath(session.id)}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${test.provider.tokenOf(session.sandboxId!)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ requestId: randomUUID() }),
    });
    expect(blocked.ok).toBe(false);
    await blocked.body?.cancel();
    await receiver.api.json('POST', handoff(session.id, 'accept'), { handoffId });
    expect((await fetchCredential(session)).sealed).not.toBeNull();
    const provider = test.server.app.get<AgentCredentialProvider>(AGENT_CREDENTIAL_PROVIDER);
    expect(await provider.apiKeyFor({ sessionId: session.id, driver: 'codex' })).toMatchObject({
      accountId: receiverKey.id,
    });
    await confirmHandoff(runner, session.id, seq + 1, 'accepted');
  } finally {
    await test.api.json('DELETE', `/api/agent-accounts/${sourceKey.id}`, undefined, [204]);
    await receiver.api.json('DELETE', `/api/agent-accounts/${receiverKey.id}`, undefined, [204]);
  }
});

it('leaves the invitation pending while the recipient has no connected account', async () => {
  const project = await createProject(test.api);
  const receiver = await member(project, 'member');
  const sourceKey = await addCodexKey(test.api);
  try {
    const { session, runner, seq } = await readyWorker(project, 'codex');
    const { handoffId } = await requestHandoff(session.id, receiver.me.id);
    await confirmHandoff(runner, session.id, seq, 'requested');
    const response = await receiver.api.request('POST', handoff(session.id, 'accept'), {
      handoffId,
    });
    expect(response.status).toBe(409);
    expect(await response.text()).toContain('Connect your own account');
    expect(await test.api.json('GET', `/api/sessions/${session.id}`)).toMatchObject({
      ownerId: owner.id,
    });
    await receiver.api.json('POST', handoff(session.id, 'decline'), { handoffId });
    await confirmHandoff(runner, session.id, seq + 1, 'declined');
  } finally {
    await test.api.json('DELETE', `/api/agent-accounts/${sourceKey.id}`, undefined, [204]);
  }
});

it('keeps the workspace and replaces the sender’s CLI mount before the accepted runner starts', async () => {
  const project = await createProject(test.api);
  const receiver = await member(project, 'member');
  const sourceId = randomUUID();
  const destinationId = randomUUID();
  for (const [id, userId, api] of [
    [sourceId, owner.id, test.api],
    [destinationId, receiver.me.id, receiver.api],
  ] as const) {
    await test.db
      .insertInto('agent_accounts')
      .values({
        id,
        user_id: userId,
        agent: 'claude-code',
        kind: 'cli_login',
        label: 'Fixture sign-in',
        signed_in: true,
        sealed: null,
        key_id: null,
        hint: null,
      })
      .execute();
    await api.json('PUT', '/api/agent-accounts/default', { agent: 'claude-code', accountId: id });
  }
  try {
    const { session, runner, seq } = await readyWorker(project, 'claude-code');
    const sandboxId = session.sandboxId!;
    expect(test.provider.specs.get(sandboxId)?.agentHome).toMatchObject({ accountId: sourceId });
    const { handoffId } = await requestHandoff(session.id, receiver.me.id);
    await confirmHandoff(runner, session.id, seq, 'requested');
    await receiver.api.json('POST', handoff(session.id, 'accept'), { handoffId });
    const sleep = await runner.nextCommand('sandbox.sleep');
    await runner.emit(session.id, seq + 1, [
      { type: 'session.sleeping', payload: { commandId: sleep.commandId } },
    ]);
    await tickSandboxes();
    const replacement = await resumeWorker(session, receiver.api, seq + 2);
    expect(test.provider.specs.get(sandboxId)).toMatchObject({
      existingVolumeRef: `stub-${sandboxId}-data`,
      agentHome: { accountId: destinationId },
    });
    await confirmHandoff(replacement, session.id, seq + 3, 'accepted');
    expect(await receiver.api.json('GET', handoff(session.id, 'request'))).toEqual({
      request: null,
    });
  } finally {
    await test.db
      .deleteFrom('agent_accounts')
      .where('id', 'in', [sourceId, destinationId])
      .execute();
  }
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

  // The source runs in the most cautious mode: its successor, whose project
  // role would otherwise give a new session Auto, gets no more than that.
  await test.db
    .updateTable('sessions')
    .set({ approval_mode: 'approve_for_me' })
    .where('id', '=', session.id)
    .execute();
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
    approvalMode: 'approve_for_me',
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

it('accepts a handoff without a personal account when its route has a server credential alias', async () => {
  const project = await createProject(test.api);
  const organizationId = IdSchema.parse(project.organizationId);
  const receiver = await member(project, 'member');
  await test.db
    .insertInto('model_routing_settings')
    .values({
      organization_id: organizationId,
      settings: {
        anthropic: {
          provider: 'anthropic',
          baseUrl: 'https://anthropic.example.test',
          credentialAlias: 'HANDOFF',
          regions: ['eu'],
          modelMap: {},
        },
        openai: null,
        allowedRegions: null,
      },
    })
    .execute();
  try {
    const { session, runner, seq } = await readyWorker(project, 'claude-code');
    const { handoffId } = await requestHandoff(session.id, receiver.me.id);
    await confirmHandoff(runner, session.id, seq, 'requested');
    expect(await receiver.api.json('GET', handoff(session.id, 'request'))).toMatchObject({
      request: { paused: true, usesServerCredentials: true },
    });
    await receiver.api.json('POST', handoff(session.id, 'accept'), { handoffId });
    expect(await receiver.api.json('GET', `/api/sessions/${session.id}`)).toMatchObject({
      ownerId: receiver.me.id,
      accountId: null,
    });
    expect((await fetchCredential(session)).sealed).not.toBeNull();
    await confirmHandoff(runner, session.id, seq + 1, 'accepted');
    expect(await receiver.api.json('GET', handoff(session.id, 'request'))).toEqual({
      request: null,
    });
  } finally {
    await test.db
      .deleteFrom('model_routing_settings')
      .where('organization_id', '=', organizationId)
      .execute();
  }
});

it('records the accepted handoff and its note for both participants after a server restart', async () => {
  const project = await createProject(test.api);
  const { me: recipient } = await member(project, 'member');
  const { session, seq } = await readyWorker(project);
  const { database, provider } = test;
  await stopSettingsServer(test, true);
  test = await startSettingsServer(SETTINGS_OVERRIDES, { database, provider });

  const runner = new FakeRunner(
    test.server.url,
    session.sandboxId!,
    provider.tokenOf(session.sandboxId!),
  );
  test.cleanups.push(() => runner.close());
  await runner.connect([{ sessionId: session.id, lastSeq: seq - 1 }], CAPABILITIES);
  const receiver = new ApiClient(test.server.url);
  expect((await receiver.login(recipient.email, PASSWORD)).status).toBe(200);
  const note = 'Resume with the work saved before the restart.';
  const { handoffId } = await requestHandoff(session.id, recipient.id, note);
  await confirmHandoff(runner, session.id, seq, 'requested');
  await receiver.json('POST', handoff(session.id, 'accept'), { handoffId });
  await confirmHandoff(runner, session.id, seq + 1, 'accepted');

  for (const api of [test.api, receiver]) {
    const accepted = (await history(api, session.id)).find(
      (event) => event.type === 'session.handoff' && event.payload.action === 'accepted',
    );
    expect(accepted).toMatchObject({
      type: 'session.handoff',
      payload: { handoffId, note, fromUserId: owner.id, toUserId: recipient.id },
    });
  }
});
