import { randomBytes, randomUUID } from 'node:crypto';
import {
  type BudgetUsage,
  type BudgetUsageQueryInput,
  BudgetUsageSchema,
  budgetUsagePath,
  budgetUsageSearch,
  type Me,
  type UsageMeter,
} from '@app/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  attach,
  createProject,
  createSession,
  READY,
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
} from '../../test/settings-harness.js';
import { recordModelRequest } from '../usage/usage-model-requests.js';
import { BudgetRollups } from './budget-rollups.service.js';

const EMAIL = 'subscription-owner@example.test';
const month = new Date().toISOString().slice(0, 7);

let test: SettingsTestServer;
let organization: string;
let owner: Me;
let member: Me;

beforeEach(async () => {
  test = await startSettingsServer({
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
  });
  owner = await test.api.json('GET', '/api/auth/me');
  member = await test.other.json('GET', '/api/auth/me');
  const current = owner.currentOrganization;
  if (current == null) throw new Error('Missing fixture organization');
  organization = current.id;
});

afterEach(async () => {
  await stopSettingsServer(test);
});

function usagePath(query: Omit<BudgetUsageQueryInput, 'month'>, exportCsv = false): string {
  return `${budgetUsagePath(organization)}${exportCsv ? '/export' : ''}?${budgetUsageSearch({ month, ...query })}`;
}

async function report(query: Omit<BudgetUsageQueryInput, 'month'>): Promise<BudgetUsage> {
  return BudgetUsageSchema.parse(await test.api.json('GET', usagePath(query)));
}

const meter: UsageMeter = {
  meterId: 'five_hour',
  label: '5-hour limit',
  model: null,
  windowSeconds: 18_000,
  usedPercent: 42,
  resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
  status: 'ok',
};

/**
 * One project session paid by an organization account (a driver-reported
 * turn), plus two gateway requests: one without an account and one with the
 * member's personal account.
 */
async function seed() {
  const project = await createProject(test.api, { organizationId: organization });
  const teamAccount = randomUUID();
  const personalAccount = randomUUID();
  await test.db
    .insertInto('agent_accounts')
    .values([
      {
        id: teamAccount,
        organization_id: organization,
        agent: 'claude-code',
        kind: 'cli_login',
        label: 'Team Max',
        signed_in: true,
        email: EMAIL,
      },
      {
        id: personalAccount,
        user_id: member.id,
        agent: 'codex',
        kind: 'cli_login',
        label: 'Member plus',
        signed_in: true,
        email: EMAIL,
      },
    ])
    .execute();
  const session = await createSession(test.api, { projectId: project.id });
  await test.db
    .updateTable('sessions')
    .set({
      model: 'model-a',
      agent_account_id: teamAccount,
      agent_account_selected_by: owner.id,
    })
    .where('id', '=', session.id)
    .execute();
  const { runner, command } = await attach(test, session);
  await runner.emit(session.id, command.nextSeq, READY);
  const turnSeq = command.nextSeq + READY.length;
  await runner.emit(session.id, turnSeq, [
    { type: 'turn.started', payload: { turnId: 'turn-1' } },
    {
      type: 'turn.completed',
      payload: {
        turnId: 'turn-1',
        stopReason: 'end_turn',
        usage: { inputTokens: 60, outputTokens: 40 },
      },
    },
  ]);
  const request = {
    userId: owner.id,
    sessionId: session.id,
    operation: 'messages',
    status: 200,
    outcome: 'completed',
    startedAt: new Date(),
    finishedAt: new Date(),
  } as const;
  await recordModelRequest(test.db, {
    ...request,
    accountId: null,
    api: 'anthropic',
    model: 'claude-x',
    inputTokens: 10,
    outputTokens: 20,
    cacheReadInputTokens: 5,
    cacheCreationInputTokens: null,
  });
  await recordModelRequest(test.db, {
    ...request,
    accountId: personalAccount,
    api: 'openai',
    model: 'gpt-y',
    inputTokens: 7,
    outputTokens: 3,
    cacheReadInputTokens: null,
    cacheCreationInputTokens: null,
  });
  for (const [accountId, userId, driver] of [
    [teamAccount, owner.id, 'claude-code'],
    [personalAccount, member.id, 'codex'],
  ] as const) {
    await test.db
      .insertInto('usage_reports')
      .values({
        user_id: userId,
        driver,
        account_label: EMAIL,
        account_id: accountId,
        plan_label: 'Max',
        meters: JSON.stringify([meter]),
        session_id: session.id,
        project_id: project.id,
        reported_at: new Date(),
        seq: turnSeq + 1,
      })
      .execute();
  }
  return { project, session, teamAccount, personalAccount };
}

const counters = (input: string, output: string, turns: string, requests: string) => ({
  inputTokens: input,
  outputTokens: output,
  turns,
  requests,
  estimatedUsd: null,
});

it('groups usage by model and by agent account, with filter choices and no credential', async () => {
  const { teamAccount, personalAccount } = await seed();

  const byModel = await report({ groupBy: 'model' });
  expect(byModel.groupBy).toBe('model');
  expect(byModel.rows).toEqual([]);
  expect(byModel.breakdown).toEqual([
    expect.objectContaining({
      date: `${month}-01`,
      group: 'model',
      model: 'model-a',
      ...counters('60', '40', '1', '0'),
    }),
    expect.objectContaining({ model: 'claude-x', ...counters('15', '20', '0', '1') }),
    expect.objectContaining({ model: 'gpt-y', ...counters('7', '3', '0', '1') }),
  ]);
  expect(byModel.plans).toEqual([]);
  expect(byModel.facets.models).toEqual(['claude-x', 'gpt-y', 'model-a']);
  expect(byModel.facets.accounts).toEqual([
    { id: personalAccount, label: 'Member plus', driver: 'codex', provider: null },
    { id: teamAccount, label: 'Team Max', driver: 'claude-code', provider: null },
  ]);

  const raw = await test.api.json('GET', usagePath({ groupBy: 'account', period: 'day' }));
  expect(JSON.stringify(raw)).not.toContain(EMAIL);
  const byAccount = BudgetUsageSchema.parse(raw);
  const today = new Date().toISOString().slice(0, 10);
  expect(byAccount.breakdown).toEqual([
    {
      date: today,
      group: 'account',
      model: null,
      accountId: teamAccount,
      label: 'Team Max',
      driver: 'claude-code',
      provider: null,
      ...counters('60', '40', '1', '0'),
    },
    expect.objectContaining({
      accountId: null,
      label: null,
      driver: 'fake',
      ...counters('15', '20', '0', '1'),
    }),
    expect.objectContaining({ accountId: personalAccount, label: 'Member plus' }),
  ]);
  // The organization's account shows its plan; another member's personal one does not.
  expect(byAccount.plans).toEqual([
    {
      accountId: teamAccount,
      planLabel: 'Max',
      meters: [meter],
      reportedAt: expect.any(String) as string,
    },
  ]);
});

it('applies project, member, model and account filters to every grouping', async () => {
  const { project, teamAccount } = await seed();

  const scoped = await report({ model: 'model-a' });
  expect(scoped.breakdown).toEqual([]);
  expect(scoped.rows.map(({ scope, id }) => [scope, id])).toEqual([
    ['organization', organization],
    ['project', project.id],
    ['member', owner.id],
  ]);
  for (const row of scoped.rows) expect(row).toMatchObject(counters('60', '40', '1', '0'));
  expect(scoped.rows[2]?.label).toBe(owner.email);

  const unaccounted = await report({ groupBy: 'model', accountId: 'none' });
  expect(unaccounted.breakdown.map(({ model }) => model)).toEqual(['claude-x']);
  const team = await report({ groupBy: 'model', accountId: teamAccount });
  expect(team.breakdown.map(({ model }) => model)).toEqual(['model-a']);
  // The filter choices list the whole month, not only the filtered rows.
  expect(team.facets.models).toHaveLength(3);

  expect((await report({ groupBy: 'account', memberId: member.id })).breakdown).toEqual([]);
  const ownProject = await report({ groupBy: 'account', projectId: project.id });
  expect(ownProject.breakdown).toHaveLength(3);
  const otherProject = await createProject(test.api, { organizationId: organization });
  expect((await report({ projectId: otherProject.id })).rows).toEqual([]);
});

it('keeps the default report on the rollups and exports the selected grouping', async () => {
  const { teamAccount } = await seed();
  await test.server.app.get(BudgetRollups).refresh();

  const defaults = BudgetUsageSchema.parse(
    await test.api.json('GET', `${budgetUsagePath(organization)}?month=${month}`),
  );
  expect(defaults.groupBy).toBe('scope');
  expect(defaults.breakdown).toEqual([]);
  // Rollups hold what budget accounting recorded: the turn, not the requests
  // this test wrote straight into the gateway's table.
  expect(defaults.rows[0]).toMatchObject({
    scope: 'organization',
    ...counters('60', '40', '1', '0'),
  });
  expect(defaults.facets.models).toHaveLength(3);

  const scopeCsv = await (await test.api.request('GET', usagePath({}, true))).text();
  expect(scopeCsv.split('\r\n')[0]).toBe(
    'date,scope,id,label,input_tokens,output_tokens,turns,gateway_requests,estimated_usd',
  );
  const modelCsv = await test.api.request('GET', usagePath({ groupBy: 'model' }, true));
  expect(modelCsv.headers.get('content-type')).toContain('text/csv');
  expect((await modelCsv.text()).split('\r\n')).toEqual([
    'date,model,input_tokens,output_tokens,turns,gateway_requests,estimated_usd',
    `${month}-01,model-a,60,40,1,0,`,
    `${month}-01,claude-x,15,20,0,1,`,
    `${month}-01,gpt-y,7,3,0,1,`,
    '',
  ]);
  const accountCsv = await (
    await test.api.request('GET', usagePath({ groupBy: 'account', accountId: teamAccount }, true))
  ).text();
  expect(accountCsv).not.toContain(EMAIL);
  expect(accountCsv.split('\r\n')).toEqual([
    'date,account_id,label,agent,provider,input_tokens,output_tokens,turns,gateway_requests,estimated_usd',
    `${month}-01,${teamAccount},Team Max,claude-code,,60,40,1,0,`,
    '',
  ]);
});

it('counts an unmarked turn the gateway metered once, through its requests', async () => {
  const project = await createProject(test.api, { organizationId: organization });
  const session = await createSession(test.api, { projectId: project.id });
  await test.db
    .updateTable('sessions')
    .set({ model: 'alias' })
    .where('id', '=', session.id)
    .execute();
  const { runner, command } = await attach(test, session);
  await runner.emit(session.id, command.nextSeq, READY);
  const seq = command.nextSeq + READY.length;
  await runner.emit(session.id, seq, [{ type: 'turn.started', payload: { turnId: 'legacy' } }]);
  // An older runner omits `usageSource`: the request inside the turn carries its tokens.
  await recordModelRequest(test.db, {
    userId: owner.id,
    sessionId: session.id,
    accountId: null,
    api: 'anthropic',
    operation: 'messages',
    model: 'claude-x',
    status: 200,
    outcome: 'completed',
    inputTokens: 10,
    outputTokens: 20,
    cacheReadInputTokens: null,
    cacheCreationInputTokens: null,
    startedAt: new Date(),
    finishedAt: new Date(),
  });
  await runner.emit(session.id, seq + 1, [
    {
      type: 'turn.completed',
      payload: {
        turnId: 'legacy',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 20 },
      },
    },
  ]);

  const byModel = await report({ groupBy: 'model' });
  expect(byModel.breakdown).toEqual([
    expect.objectContaining({ model: 'claude-x', ...counters('10', '20', '0', '1') }),
    expect.objectContaining({ model: 'alias', ...counters('0', '0', '1', '0') }),
  ]);
  const scoped = await report({ projectId: project.id });
  expect(scoped.rows[0]).toMatchObject({
    scope: 'organization',
    ...counters('10', '20', '1', '1'),
  });
});

it('refuses every grouping and export to members who may not read organization usage', async () => {
  await seed();
  const membership = await test.db
    .selectFrom('organization_members')
    .select('role')
    .where('organization_id', '=', organization)
    .where('user_id', '=', member.id)
    .executeTakeFirst();
  expect(membership?.role).toBe('member');
  for (const groupBy of ['scope', 'model', 'account'] as const) {
    for (const exportCsv of [false, true]) {
      const response = await test.other.request('GET', usagePath({ groupBy }, exportCsv));
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain('model-a');
    }
  }
  const filtered = await test.other.request(
    'GET',
    usagePath({ groupBy: 'account', memberId: member.id }),
  );
  expect(filtered.status).toBe(403);
  expect(
    (await test.api.request('GET', `${budgetUsagePath(organization)}?month=${month}&groupBy=user`))
      .status,
  ).toBe(400);
});
