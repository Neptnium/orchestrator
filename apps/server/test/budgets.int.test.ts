import { randomBytes } from 'node:crypto';
import {
  type BudgetLimits,
  BudgetUsageSchema,
  budgetUsagePath,
  type CommandAccepted,
  type Me,
  type PolicySettings,
  NotificationListSchema,
  SANDBOX_SETTINGS_ROUTE,
  type SandboxSettingsUpdate,
  type SessionDetail,
  turnAdmissionPath,
  type UpdateBudget,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addBudgetUsage } from '../src/budgets/budget-accounting.js';
import { BudgetRollups } from '../src/budgets/budget-rollups.service.js';
import { chatMessage } from '../src/notifications/chat-messages.js';
import { ChatTransport } from '../src/notifications/chat-transport.js';
import { waitFor } from './harness.js';
import { subscribeToTestPush } from './notification-fixtures.js';
import {
  attach,
  createProject,
  createSession,
  READY,
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
  waitForStatus,
} from './settings-harness.js';

const limits: BudgetLimits = {
  monthlyTokens: null,
  monthlyUsd: null,
  dailyTokens: null,
  dailyUsd: null,
  softPercent: 80,
};

let primary: SettingsTestServer;
let secondary: SettingsTestServer;
let organization: string;
let organizationLabel: string;
let owner: Me;
let member: Me;
const cleanups: (() => Promise<void>)[] = [];

beforeEach(async () => {
  const config = {
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
    ORCH_PUBLIC_ORIGIN: 'https://app.example.test',
  };
  primary = await startSettingsServer(config);
  cleanups.push(() => stopSettingsServer(primary));
  secondary = await startSettingsServer(config, {
    database: primary.database,
    provider: primary.provider,
  });
  cleanups.push(() => stopSettingsServer(secondary, true));
  owner = await primary.api.json('GET', '/api/auth/me');
  member = await primary.other.json('GET', '/api/auth/me');
  const current = owner.currentOrganization;
  if (current == null) throw new Error('Missing fixture organization');
  organization = current.id;
  organizationLabel = current.name;
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

function limit(
  scope: 'organization' | 'project' | 'member',
  id: string,
  input: Partial<UpdateBudget>,
) {
  return primary.api.request('PUT', `${budgetUsagePath(organization)}/limits/${scope}/${id}`, {
    ...limits,
    ...input,
  });
}

/**
 * Saves limits of Settings › Sandboxes › Running at once, where the budgets'
 * concurrency quotas moved.
 * @param update - The settings to change.
 * @returns The response.
 */
function running(update: SandboxSettingsUpdate) {
  return primary.api.request('PUT', SANDBOX_SETTINGS_ROUTE, update);
}

function usagePath(period: 'day' | 'month', exportCsv = false): string {
  const month = new Date().toISOString().slice(0, 7);
  return `${budgetUsagePath(organization)}${exportCsv ? '/export' : ''}?month=${month}&period=${period}`;
}

async function refusal(response: Response, code: string, scope?: string, resource?: string) {
  expect(response.status).toBe(429);
  expect(await response.json()).toMatchObject({
    code,
    ...(scope === undefined ? {} : { scope }),
    ...(resource === undefined ? {} : { resource }),
  });
}

it('serializes competing organization quota admissions across servers and releases terminal slots', async () => {
  const project = await createProject(primary.api, { organizationId: organization });
  expect((await running({ 'sandboxes.sessionsTotal': 1 })).status).toBe(200);
  const responses = await Promise.all(
    [primary, secondary].map(({ api }) =>
      api.request('POST', '/api/sessions', { name: 'Concurrent admission', projectId: project.id }),
    ),
  );
  expect(responses.map(({ status }) => status).sort()).toEqual([201, 429]);
  const accepted = responses.find(({ status }) => status === 201);
  const rejected = responses.find(({ status }) => status === 429);
  expect(accepted && rejected).toBeTruthy();
  await refusal(rejected!, 'quota_exhausted', 'organization', 'session');
  const session = (await accepted!.json()) as SessionDetail;
  expect((await primary.api.request('POST', `/api/sessions/${session.id}/stop`)).ok).toBe(true);
  await waitForStatus(primary.api, session.id, 'stopped');

  expect(
    (await running({ 'sandboxes.sessionsTotal': null, 'sandboxes.runningTotal': 1 })).status,
  ).toBe(200);
  const next = await createSession(secondary.api, { projectId: project.id });
  await refusal(
    await primary.api.request('POST', '/api/sessions', {
      name: 'Blocked sandbox',
      projectId: project.id,
    }),
    'quota_exhausted',
    'organization',
    'sandbox',
  );
  expect((await primary.api.request('POST', `/api/sessions/${next.id}/stop`)).ok).toBe(true);
  await waitForStatus(primary.api, next.id, 'stopped');
  expect((await running({ 'sandboxes.runningTotal': null })).status).toBe(200);

  expect((await running({ 'sandboxes.sessionsPerPerson': 0 })).status).toBe(200);
  await refusal(
    await secondary.other.request('POST', '/api/sessions', {
      name: 'Blocked member session',
      projectId: project.id,
    }),
    'quota_exhausted',
    'member',
    'session',
  );
  expect(
    (await running({ 'sandboxes.sessionsPerPerson': null, 'sandboxes.runningPerPerson': 0 }))
      .status,
  ).toBe(200);
  await refusal(
    await secondary.other.request('POST', '/api/sessions', {
      name: 'Blocked member sandbox',
      projectId: project.id,
    }),
    'quota_exhausted',
    'member',
    'sandbox',
  );
});

it('shares project and per-user sandbox limits across concurrent replicas', async () => {
  const project = await createProject(primary.api, { organizationId: organization });
  const otherProject = await createProject(primary.api, { organizationId: organization });
  expect(
    (await running({ 'sandboxes.runningPerPerson': 1, 'sandboxes.runningPerProject': 1 })).status,
  ).toBe(200);

  const projectRace = await Promise.all([
    primary.api.request('POST', '/api/sessions', { name: 'owner', projectId: project.id }),
    secondary.other.request('POST', '/api/sessions', { name: 'member', projectId: project.id }),
  ]);
  expect(projectRace.map(({ status }) => status).sort()).toEqual([201, 429]);
  const projectRefusal = projectRace.find(({ status }) => status === 429)!;
  const projectError = (await projectRefusal.json()) as { message: string };
  expect(projectError).toMatchObject({
    code: 'quota_exhausted',
    scope: 'project',
    resource: 'sandbox',
    limit: 1,
  });
  expect(projectError.message).toBe(
    'Limit reached: 1 sandbox running at once per project, set on Settings › Sandboxes › Running at once. Stop a session to free capacity.',
  );
  const occupiedByOwner = projectRace[0].status === 201;
  const [blocked, available] = await Promise.all([
    (occupiedByOwner ? secondary.api : primary.other).request('POST', '/api/sessions', {
      name: 'same user elsewhere',
      projectId: otherProject.id,
    }),
    (occupiedByOwner ? secondary.other : primary.api).request('POST', '/api/sessions', {
      name: 'different user',
      projectId: otherProject.id,
    }),
  ]);
  await refusal(blocked, 'quota_exhausted', 'member', 'sandbox');
  expect(available.status).toBe(201);
  const usage = BudgetUsageSchema.parse(await primary.api.json('GET', usagePath('month')));
  expect(usage.targets.find(({ id }) => id === project.id)?.activeSandboxes).toBe(1);
  const created = [projectRace.find(({ status }) => status === 201)!, available];
  const clients = occupiedByOwner ? [primary.api, primary.other] : [primary.other, primary.api];
  for (const [index, response] of created.entries()) {
    const session = (await response.json()) as SessionDetail;
    const client = clients[index]!;
    expect((await client.request('POST', `/api/sessions/${session.id}/stop`)).ok).toBe(true);
    await waitForStatus(client, session.id, 'stopped');
  }

  const memberRace = await Promise.all([
    primary.api.request('POST', '/api/sessions', { name: 'first project', projectId: project.id }),
    secondary.api.request('POST', '/api/sessions', {
      name: 'second project',
      projectId: otherProject.id,
    }),
  ]);
  expect(memberRace.map(({ status }) => status).sort()).toEqual([201, 429]);
  await refusal(
    memberRace.find(({ status }) => status === 429)!,
    'quota_exhausted',
    'member',
    'sandbox',
  );
  const winner = (await memberRace.find(({ status }) => status === 201)!.json()) as SessionDetail;
  expect((await primary.api.request('POST', `/api/sessions/${winner.id}/stop`)).ok).toBe(true);
  await waitForStatus(primary.api, winner.id, 'stopped');
});

it('refuses a concurrency limit in the policy and the budgets: it moved to Settings › Sandboxes', async () => {
  const project = await createProject(primary.api, { organizationId: organization });
  const otherProject = await createProject(primary.api, { organizationId: organization });
  const session = await createSession(primary.api, { projectId: project.id });
  const policyPath = `/api/organizations/${organization}/policies`;
  const { policy } = await primary.api.json<PolicySettings>('GET', policyPath);
  try {
    // The former Policies form: empty accepted, a limit refused and named.
    await primary.api.json('PUT', policyPath, { ...policy, sandboxConcurrency: {} });
    const moved = await primary.api.request('PUT', policyPath, {
      ...policy,
      sandboxConcurrency: { perUser: 1 },
    });
    expect(moved.status).toBe(400);
    expect(await moved.json()).toMatchObject({ code: 'sandbox_concurrency_moved' });
    // A budget client of the previous version: empty accepted, a limit refused.
    expect((await limit('member', member.id, { concurrentSessions: null })).status).toBe(204);
    const quota = await primary.api.request(
      'PUT',
      `${budgetUsagePath(organization)}/limits/member/${member.id}`,
      { ...limits, concurrentSandboxes: 1 },
    );
    expect(quota.status).toBe(400);
    expect(await quota.text()).toContain('Settings › Sandboxes › Running at once');

    expect(
      (await running({ 'sandboxes.runningPerPerson': 1, 'sandboxes.runningPerProject': 1 })).status,
    ).toBe(200);

    const [userRefusal, projectRefusal] = await Promise.all([
      secondary.api.request('POST', '/api/sessions', {
        name: 'same user in another project',
        projectId: otherProject.id,
      }),
      secondary.other.request('POST', '/api/sessions', {
        name: 'another user in the same project',
        projectId: project.id,
      }),
    ]);
    expect([userRefusal.status, projectRefusal.status]).toEqual([429, 429]);
    expect(await userRefusal.json()).toMatchObject({
      code: 'quota_exhausted',
      scope: 'member',
      resource: 'sandbox',
      limit: 1,
    });
    expect(await projectRefusal.json()).toMatchObject({
      code: 'quota_exhausted',
      scope: 'project',
      resource: 'sandbox',
      limit: 1,
    });
  } finally {
    await running({ 'sandboxes.runningPerPerson': null, 'sandboxes.runningPerProject': null });
    expect((await primary.api.request('POST', `/api/sessions/${session.id}/stop`)).ok).toBe(true);
    await waitForStatus(primary.api, session.id, 'stopped');
  }
});

it('counts replayed usage once, blocks queued and new prompts, and exports authorized day/month breakdowns', async () => {
  const project = await createProject(primary.api, { name: '=2+2', organizationId: organization });
  expect(
    (
      await limit('organization', organization, {
        rates: { inputUsd: 500, outputUsd: 1000 },
      })
    ).status,
  ).toBe(204);
  expect((await limit('project', project.id, { monthlyUsd: 0.06 })).status).toBe(204);
  const session = await createSession(primary.api, { projectId: project.id });
  const { runner, command } = await attach(primary, session);
  await runner.emit(session.id, command.nextSeq, READY);
  const prompt = (api: SettingsTestServer['api']) =>
    api.request('POST', `/api/sessions/${session.id}/prompts`, { text: 'Run the fake agent' });
  const queued = await prompt(primary.api);
  expect(queued.status).toBe(202);
  const { commandId } = (await queued.json()) as CommandAccepted;
  const admission = (throughSeq: number) =>
    fetch(`${secondary.server.url}${turnAdmissionPath(session.id)}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${primary.provider.tokenOf(session.sandboxId ?? '')}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ commandId, throughSeq }),
    });
  const browser = await primary.api.request('POST', turnAdmissionPath(session.id), {
    commandId,
    throughSeq: command.nextSeq,
  });
  expect(browser.status).toBe(401);
  expect((await admission(command.nextSeq + READY.length - 1)).status).toBe(204);
  const firstUsageSeq = command.nextSeq + READY.length;
  expect((await admission(firstUsageSeq)).status).toBe(409);
  const events = await runner.emit(session.id, firstUsageSeq, [
    { type: 'turn.started', payload: { turnId: 'earlier-turn' } },
    {
      type: 'turn.completed',
      payload: {
        turnId: 'earlier-turn',
        stopReason: 'end_turn',
        usage: { inputTokens: 60, outputTokens: 40 },
      },
    },
  ]);
  runner.send({ type: 'events', sessionId: session.id, events });
  await refusal(await admission(firstUsageSeq + 1), 'budget_exhausted', 'project');
  await refusal(await prompt(secondary.api), 'budget_exhausted', 'project');

  expect((await limit('project', project.id, {})).status).toBe(204);
  expect((await limit('member', owner.id, { monthlyTokens: 100 })).status).toBe(204);
  await refusal(await prompt(secondary.api), 'budget_exhausted', 'member');
  expect((await limit('organization', organization, { monthlyTokens: 100 })).status).toBe(204);
  await refusal(await prompt(secondary.api), 'budget_exhausted', 'organization');

  const jobs = [primary, secondary].map(({ server }) => server.app.get(BudgetRollups));
  await Promise.all(jobs.map((job) => job.refresh()));
  expect(await jobs[0]?.refresh()).toBe(0);
  for (const period of ['day', 'month'] as const) {
    const report = BudgetUsageSchema.parse(await secondary.api.json('GET', usagePath(period)));
    expect(report.rows).toHaveLength(3);
    expect(report.rows.map(({ scope }) => scope)).toEqual(['organization', 'project', 'member']);
    for (const row of report.rows) {
      expect(row).toMatchObject({
        inputTokens: '60',
        outputTokens: '40',
        turns: '1',
        requests: '0',
        estimatedUsd: '0.07',
      });
    }
  }
  const csv = await primary.api.request('GET', usagePath('month', true));
  expect(csv.headers.get('content-type')).toContain('text/csv');
  expect(await csv.text()).toContain(`,"'=2+2",60,40,1,0,0.07`);
  expect((await primary.other.request('GET', usagePath('month', true))).status).toBe(403);
  expect(
    (
      await primary.other.request(
        'PUT',
        `${budgetUsagePath(organization)}/limits/organization/${organization}`,
        limits,
      )
    ).status,
  ).toBe(403);
  const audit = await primary.db
    .selectFrom('audit_events')
    .selectAll()
    .where('action', '=', 'budget.update')
    .where('organization_id', '=', organization)
    .execute();
  expect(audit).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        target_kind: 'project',
        target_id: project.id,
        outcome: 'success',
      }),
      expect.objectContaining({ target_kind: 'user', target_id: owner.id, outcome: 'success' }),
    ]),
  );

  // Record this fixture's warnings before the next test configures chat destinations.
  await primary.server.app.get(BudgetRollups).warn();
});

it('delivers warnings once per scope across instances using in-app, push, Slack and Teams', async () => {
  const slack = {
    kind: 'slack_webhook',
    webhookUrl: 'https://hooks.slack.com/services/TEST/TEST/BUDGET',
  } as const;
  const teams = {
    kind: 'teams_webhook',
    webhookUrl:
      'https://example.logic.azure.com/workflows/example/triggers/manual/paths/invoke?sig=example',
  } as const;
  const send = vi.spyOn(ChatTransport.prototype, 'send').mockResolvedValue('accepted');
  const push = await subscribeToTestPush(primary.api);
  try {
    expect((await primary.api.request('PUT', '/api/notifications/chat/slack', slack)).status).toBe(
      204,
    );
    expect((await primary.api.request('PUT', '/api/notifications/chat/teams', teams)).status).toBe(
      204,
    );
    // The soft threshold is crossed, while the hard budget still has capacity.
    expect((await limit('organization', organization, { monthlyTokens: 110 })).status).toBe(204);
    await primary.db.transaction().execute((tx) =>
      addBudgetUsage(
        tx,
        { organizationId: organization, projectId: null, userId: owner.id },
        {
          inputTokens: '60',
          outputTokens: '40',
          turns: 1,
          requests: 0,
        },
      ),
    );
    const jobs = [primary, secondary].map(({ server }) => server.app.get(BudgetRollups));
    await Promise.all(jobs.map((job) => job.warn()));
    const list = NotificationListSchema.parse(await primary.api.json('GET', '/api/notifications'));
    const notices = list.notifications.filter(
      (notice) => notice.type === 'budget_threshold' && notice.context === organizationLabel,
    );
    expect(notices).toHaveLength(1);
    const notice = notices[0]!;
    expect(notice).toMatchObject({ sessionId: null, projectId: null, readAt: null });
    await push.expectOne(primary.db, notice);

    // Other budget scopes use the same warning title.
    const bodies = [slack, teams].map((destination) =>
      JSON.stringify(chatMessage(destination, { ...notice, url: null })),
    );
    const deliveries = () =>
      send.mock.calls.filter(([, body]) => bodies.includes(JSON.stringify(body)));
    const chatJobs = await waitFor(async () => {
      const { rows } = await sql<{ state: string }>`
        select state from pgboss.job
        where name = 'notifications.chat' and data->>'notificationId' = ${notice.id}
      `.execute(primary.db);
      return rows.every(({ state }) => state === 'completed') ? rows : undefined;
    }, 'Slack and Teams budget delivery jobs').catch((cause: unknown) => {
      throw new Error(`expected 2 sends, saw ${deliveries().length}`, { cause });
    });
    const providers = deliveries().map(([destination]) => destination.kind);
    expect(providers.sort(), `expected 2 sends, saw ${providers.length}`).toEqual([
      'slack_webhook',
      'teams_webhook',
    ]);
    expect(chatJobs).toHaveLength(2);
    await primary.api.request('DELETE', '/api/notifications');
    await primary.server.app.get(BudgetRollups).warn();
    const cleared = NotificationListSchema.parse(
      await secondary.api.json('GET', '/api/notifications'),
    );
    expect(cleared.notifications.filter(({ type }) => type === 'budget_threshold')).toEqual([]);
  } finally {
    await push.close(primary.api);
  }
});
