import {
  budgetUsagePath,
  type BudgetLimits,
  type CommandAccepted,
  type KillSwitchImpact,
  killSwitchImpactPath,
  killSwitchPath,
  type Me,
  type SessionDetail,
  turnAdmissionPath,
  type UpdateBudget,
} from '@app/protocol';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { KillSwitchService } from '../src/kill-switch/kill-switch.service.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import { waitFor } from './harness.js';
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
  concurrentSessions: null,
  concurrentSandboxes: null,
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
  for (const cleanup of test.cleanups.splice(0).reverse()) await cleanup();
});

afterAll(async () => {
  await stopSettingsServer(test);
});

function limit(scope: 'member' | 'organization', id: string, input: Partial<UpdateBudget>) {
  return test.api.request('PUT', `${budgetUsagePath(organization.id)}/limits/${scope}/${id}`, {
    ...NO_LIMITS,
    ...input,
  });
}

function sandbox(id: string) {
  return test.db.selectFrom('sandboxes').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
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
  await test.api.json('POST', `/api/sessions/${session.id}/prompts`, { text: 'Later' }, [202]);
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
});

it('applies member concurrency limits to standalone chats', async () => {
  expect((await limit('member', other.id, { concurrentSessions: 1 })).status).toBe(204);
  await createSession(test.other, { name: 'first chat' });
  const second = await test.other.request('POST', '/api/sessions', { name: 'second chat' });
  expect(second.status).toBe(429);
  expect(await second.json()).toMatchObject({
    code: 'quota_exhausted',
    scope: 'member',
    resource: 'session',
  });
});

it('applies member token limits at the turn admission of a standalone chat', async () => {
  const { session, runner, seq } = await readyChat();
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
