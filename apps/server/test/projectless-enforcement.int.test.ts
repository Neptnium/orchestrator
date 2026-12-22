import { randomUUID } from 'node:crypto';
import {
  budgetUsagePath,
  type BudgetLimits,
  type CommandAccepted,
  type KillSwitchImpact,
  SANDBOX_WAKE_ATTEMPT_ENV,
  killSwitchImpactPath,
  killSwitchPath,
  type Me,
  SANDBOX_SETTINGS_ROUTE,
  type SessionDetail,
  turnAdmissionPath,
  type UpdateBudget,
} from '@app/protocol';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { KillSwitchService } from '../src/kill-switch/kill-switch.service.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import { CommandsService } from '../src/sessions/commands.service.js';
import { FakeRunner, waitFor, waitForSandboxStart } from './harness.js';
import {
  attach,
  createSession,
  READY,
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
  waitForStatus,
} from './settings-harness.js';

/*
 * Sessions without a project (standalone chats) belong to the organization
 * they were started in (`sessions.agent_account_organization_id`): its kill
 * switch and its member limits apply to them like to project sessions.
 */

const NO_LIMITS: BudgetLimits = {
  monthlyTokens: null,
  monthlyUsd: null,
  dailyTokens: null,
  dailyUsd: null,
  softPercent: 80,
};

let test: SettingsTestServer;
let owner: Me;
let other: Me;
let organization: { id: string; name: string };

beforeAll(async () => {
  // The monitor runs only when a test calls it, so wakes happen on cue.
  test = await startSettingsServer({ ORCH_MONITOR_INTERVAL_MS: '600000' });
  owner = await test.api.json('GET', '/api/auth/me');
  const current = owner.currentOrganization;
  if (current == null) throw new Error('Missing fixture organization');
  organization = { id: current.id, name: current.name };
  other = await test.other.json('GET', '/api/auth/me');
  await test.db
    .insertInto('organization_members')
    .values({ organization_id: organization.id, user_id: other.id, role: 'member' })
    .onConflict((conflict) =>
      conflict.columns(['organization_id', 'user_id']).doUpdateSet({ role: 'member' }),
    )
    .execute();
});

afterEach(async () => {
  await test.api.request('DELETE', killSwitchPath(organization.id));
  for (const id of [owner.id, other.id]) await limit('member', id, {});
  await test.api.request('PUT', SANDBOX_SETTINGS_ROUTE, { 'sandboxes.sessionsPerPerson': null });
  for (const cleanup of test.cleanups.splice(0).reverse()) await cleanup();
});

afterAll(async () => {
  await stopSettingsServer(test);
});

function limit(
  scope: 'member' | 'organization' | 'agent_account',
  id: string,
  input: Partial<UpdateBudget>,
) {
  return test.api.request('PUT', `${budgetUsagePath(organization.id)}/limits/${scope}/${id}`, {
    ...NO_LIMITS,
    ...input,
  });
}

function sandbox(id: string) {
  return test.db.selectFrom('sandboxes').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
}

/**
 * Queues a prompt as a background producer does (a worker report, a CI fix):
 * a user's prompt is refused while the switch is on, such prompts are held.
 * @param session - Session.
 * @param text - Prompt.
 * @returns The command id.
 */
async function queueInBackground(session: SessionDetail, text: string): Promise<string> {
  const commands = test.server.app.get(CommandsService);
  const sandboxId = session.sandboxId ?? '';
  const command = await commands.enqueue(test.db, sandboxId, {
    kind: 'session.prompt',
    sessionId: session.id,
    text,
  });
  commands.notify(sandboxId);
  return command.commandId;
}

function admit(session: SessionDetail, commandId: string, throughSeq: number) {
  return fetch(`${test.server.url}${turnAdmissionPath(session.id)}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${test.provider.tokenOf(session.sandboxId ?? '')}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ commandId, throughSeq }),
  });
}

/**
 * Adds an agent account owned by the organization (an organization key).
 * @returns Its id.
 */
async function organizationKey(): Promise<string> {
  const key = randomUUID();
  await test.db
    .insertInto('agent_accounts')
    .values({
      id: key,
      organization_id: organization.id,
      agent: 'claude-code',
      kind: 'cli_login',
      label: 'Shared key',
      signed_in: true,
    })
    .execute();
  return key;
}

/**
 * Makes a session bill an agent account.
 * @param sessionId - Session.
 * @param accountId - Account.
 */
async function bill(sessionId: string, accountId: string): Promise<void> {
  await test.db
    .updateTable('sessions')
    .set({ agent_account_id: accountId, agent_account_selected_by: owner.id })
    .where('id', '=', sessionId)
    .execute();
}

/**
 * A ready standalone chat with a connected runner.
 * @param api - Its owner's client.
 * @returns The session, its runner and the runner's next event seq.
 */
async function readyChat(api = test.api) {
  const session = await createSession(api, { name: 'standalone chat' });
  expect(session.projectId).toBeNull();
  const { runner, command } = await attach(test, session);
  await runner.emit(session.id, command.nextSeq, READY);
  return { session, runner, seq: command.nextSeq + READY.length };
}

it('stops, holds and refuses standalone chats while the kill switch is on', async () => {
  const { session, runner, seq } = await readyChat();
  const sandboxId = session.sandboxId ?? '';
  const queued = await test.api.json<CommandAccepted>(
    'POST',
    `/api/sessions/${session.id}/prompts`,
    { text: 'Queued' },
    [202],
  );
  await runner.nextCommand('session.prompt');
  await runner.emit(session.id, seq, [
    { type: 'turn.started', payload: { turnId: 'chat-turn' } },
    { type: 'user.message', payload: { commandId: queued.commandId, text: 'Queued' } },
  ]);
  await waitForStatus(test.api, session.id, 'running');
  const lastSeq = seq + 1;
  expect(
    await test.api.json<KillSwitchImpact>('GET', killSwitchImpactPath(organization.id)),
  ).toMatchObject({ runningTurns: 1, liveSandboxes: 1 });

  const engaged = await test.api.request('POST', killSwitchPath(organization.id), {
    confirmName: organization.name,
  });
  expect(engaged.status).toBe(200);
  // The running turn is interrupted, the queued prompt held.
  expect(await runner.nextCommand('session.cancel')).toMatchObject({ sessionId: session.id });
  const held = await admit(session, queued.commandId, lastSeq);
  expect(held.status).toBe(409);
  expect(await held.json()).toMatchObject({ code: 'kill_switch_engaged' });
  // A new standalone chat is refused.
  const created = await test.api.request('POST', '/api/sessions', { name: 'refused chat' });
  expect(created.status).toBe(429);
  expect(await created.json()).toMatchObject({ code: 'kill_switch_engaged' });
  // Its sandbox is suspended, and a wake is refused.
  const killSwitch = test.server.app.get(KillSwitchService);
  await killSwitch.sweep(new Date(Date.now() + 16_000));
  await killSwitch.drain();
  expect((await sandbox(sandboxId)).status).toBe('sleeping');
  await queueInBackground(session, 'Later');
  await test.server.app.get(SandboxesService).monitorTick();
  const refused = await sandbox(sandboxId);
  expect(refused.status).toBe('wake_failed');
  expect(refused.status_reason).toMatch(/^Stopped by /);
  // Lifting holds its wake until fresh activity.
  expect((await test.api.request('DELETE', killSwitchPath(organization.id))).status).toBe(200);
  const hold = await test.db
    .selectFrom('kill_switch_wake_holds')
    .select('sandbox_id')
    .where('sandbox_id', '=', sandboxId)
    .executeTakeFirst();
  expect(hold).toBeDefined();
  // After the lift: new chats start, and a fresh prompt wakes the session,
  // whose queued prompt is admitted.
  await createSession(test.api, { name: 'after the lift' });
  await test.api.json('POST', `/api/sessions/${session.id}/prompts`, { text: 'Resume' }, [202]);
  const monitor = test.server.app.get(SandboxesService);
  await monitor.monitorTick();
  await waitForSandboxStart(test.api, session.id);
  const woken = new FakeRunner(test.server.url, sandboxId, test.provider.tokenOf(sandboxId));
  test.cleanups.push(() => woken.close());
  await woken.connect([{ sessionId: session.id, lastSeq }]);
  const attemptId = test.provider.specs.get(sandboxId)?.env[SANDBOX_WAKE_ATTEMPT_ENV] ?? '';
  await woken.emit(session.id, lastSeq + 1, [
    { type: 'session.resume_result', payload: { attemptId, error: null } },
  ]);
  await monitor.monitorTick();
  expect((await admit(session, queued.commandId, lastSeq + 1)).status).toBe(204);
});

it('applies the per-person session limit to standalone chats', async () => {
  // Settings › Sandboxes › Running at once, where the members' quotas moved.
  expect(
    (await test.api.request('PUT', SANDBOX_SETTINGS_ROUTE, { 'sandboxes.sessionsPerPerson': 1 }))
      .status,
  ).toBe(200);
  await createSession(test.other, { name: 'first chat' });
  const second = await test.other.request('POST', '/api/sessions', { name: 'second chat' });
  expect(second.status).toBe(429);
  expect(await second.json()).toMatchObject({
    code: 'quota_exhausted',
    scope: 'member',
    resource: 'session',
  });
});

it('applies member token limits to a standalone chat that bills an organization key', async () => {
  const { session, runner, seq } = await readyChat();
  await bill(session.id, await organizationKey());
  const first = await test.api.json<CommandAccepted>(
    'POST',
    `/api/sessions/${session.id}/prompts`,
    { text: 'First' },
    [202],
  );
  await runner.nextCommand('session.prompt');
  expect((await admit(session, first.commandId, seq - 1)).status).toBe(204);
  const events = await runner.emit(session.id, seq, [
    { type: 'turn.started', payload: { turnId: 'billed-turn' } },
    {
      type: 'turn.completed',
      payload: {
        turnId: 'billed-turn',
        stopReason: 'end_turn',
        usage: { inputTokens: 60, outputTokens: 40 },
      },
    },
  ]);
  expect(events).toHaveLength(2);
  const second = await test.api.json<CommandAccepted>(
    'POST',
    `/api/sessions/${session.id}/prompts`,
    { text: 'Second' },
    [202],
  );
  expect((await limit('member', owner.id, { monthlyTokens: 100 })).status).toBe(204);
  // The queued prompt is refused at admission, a new one when it is sent.
  const admission = await waitFor(async () => {
    const response = await admit(session, second.commandId, seq + 1);
    return response.status === 409 ? undefined : response;
  }, 'admission past the usage events');
  expect(admission.status).toBe(429);
  expect(await admission.json()).toMatchObject({ code: 'budget_exhausted', scope: 'member' });
  const third = await test.api.request('POST', `/api/sessions/${session.id}/prompts`, {
    text: 'Third',
  });
  expect(third.status).toBe(429);
  expect(await third.json()).toMatchObject({ code: 'budget_exhausted', scope: 'member' });
});

it('applies the limits of an organization key to a standalone chat that bills it', async () => {
  const key = await organizationKey();
  const { session, runner, seq } = await readyChat();
  await bill(session.id, key);
  await runner.emit(session.id, seq, [
    { type: 'turn.started', payload: { turnId: 'key-turn' } },
    {
      type: 'turn.completed',
      payload: {
        turnId: 'key-turn',
        stopReason: 'end_turn',
        usage: { inputTokens: 600, outputTokens: 400 },
      },
    },
  ]);
  expect((await limit('agent_account', key, { dailyTokens: 100 })).status).toBe(204);
  const refused = await test.api.request('POST', `/api/sessions/${session.id}/prompts`, {
    text: 'Over the key limit',
  });
  expect(refused.status).toBe(429);
  expect(await refused.json()).toMatchObject({
    code: 'budget_exhausted',
    scope: 'agent_account',
  });
  expect((await limit('agent_account', key, {})).status).toBe(204);
});

it('never refuses a personal session that belongs to no organization', async () => {
  const { session, runner, seq } = await readyChat();
  const sandboxId = session.sandboxId ?? '';
  // A legacy standalone chat: started before sessions recorded an organization.
  await test.db
    .updateTable('sessions')
    .set({ agent_account_organization_id: null })
    .where('id', '=', session.id)
    .execute();
  const queued = await test.api.json<CommandAccepted>(
    'POST',
    `/api/sessions/${session.id}/prompts`,
    { text: 'Personal' },
    [202],
  );
  await runner.nextCommand('session.prompt');
  await runner.emit(session.id, seq, [
    { type: 'turn.started', payload: { turnId: 'personal-turn' } },
  ]);
  await waitForStatus(test.api, session.id, 'running');
  expect((await limit('member', owner.id, { monthlyTokens: 1 })).status).toBe(204);
  expect(
    (await test.api.request('PUT', SANDBOX_SETTINGS_ROUTE, { 'sandboxes.sessionsPerPerson': 0 }))
      .status,
  ).toBe(200);
  const engaged = await test.api.request('POST', killSwitchPath(organization.id), {
    confirmName: organization.name,
  });
  expect(engaged.status).toBe(200);
  const killSwitch = test.server.app.get(KillSwitchService);
  await killSwitch.sweep(new Date(Date.now() + 16_000));
  await killSwitch.drain();
  // Not interrupted, not suspended, and its prompts admitted.
  expect((await sandbox(sandboxId)).status).toBe('running');
  const cancels = await test.db
    .selectFrom('runner_commands')
    .select('id')
    .where('session_id', '=', session.id)
    .where('kind', '=', 'session.cancel')
    .execute();
  expect(cancels).toEqual([]);
  expect((await admit(session, queued.commandId, seq)).status).toBe(204);
});

it('refuses to reset a standalone chat sandbox to a clean image while the switch is on', async () => {
  const { session } = await readyChat();
  const sandboxId = session.sandboxId ?? '';
  const engaged = await test.api.request('POST', killSwitchPath(organization.id), {
    confirmName: organization.name,
  });
  expect(engaged.status).toBe(200);
  const killSwitch = test.server.app.get(KillSwitchService);
  await killSwitch.sweep(new Date(Date.now() + 16_000));
  await killSwitch.drain();
  expect((await sandbox(sandboxId)).status).toBe('sleeping');
  // Resetting a suspended sandbox starts compute, like a wake.
  const outcome = await test.server.app
    .get(SandboxesService)
    .resetToCleanImage(sandboxId, 'The sandbox was reset by an admin.');
  expect(outcome).toEqual({ quota: expect.stringMatching(/^Stopped by /) as unknown });
  expect((await sandbox(sandboxId)).status).toBe('sleeping');
});

it('asks the runner of a standalone chat to check admission before each turn', async () => {
  const { session, runner } = await readyChat();
  // The runner then asks the server before starting any queued prompt, so the
  // kill switch and the budgets reach prompts queued behind a running turn.
  expect(runner.welcome?.turnAdmission).toBe(true);
  // A session that belongs to no organization is never refused: no check.
  await test.db
    .updateTable('sessions')
    .set({ agent_account_organization_id: null })
    .where('id', '=', session.id)
    .execute();
  const sandboxId = session.sandboxId ?? '';
  const again = new FakeRunner(test.server.url, sandboxId, test.provider.tokenOf(sandboxId));
  test.cleanups.push(() => again.close());
  await again.connect([{ sessionId: session.id, lastSeq: runner.acked.get(session.id) ?? 0 }]);
  expect(again.welcome?.turnAdmission).toBeUndefined();
});
