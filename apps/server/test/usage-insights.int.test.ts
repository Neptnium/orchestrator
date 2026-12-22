import { randomBytes, randomUUID } from 'node:crypto';
import {
  budgetUsagePath,
  type Me,
  type UpdateBudget,
  type UsageInsights,
  type UsageInsightsQueryInput,
  UsageInsightsQuerySchema,
  UsageInsightsSchema,
  UsageLimitStatusSchema,
  usageInsightsPath,
  usageInsightsSearch,
  usageLimitStatusPath,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { checkBudget } from '../src/budgets/budget-accounting.js';
import { backfillUsageFacts } from '../src/db/migrations/0925-usage-limits.js';
import { usageInsights } from '../src/budgets/usage-insights.js';
import { recordModelRequest } from '../src/usage/usage-model-requests.js';
import {
  attach,
  createProject,
  createSession,
  READY,
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
} from './settings-harness.js';

const blank: UpdateBudget = {
  monthlyTokens: null,
  monthlyUsd: null,
  dailyTokens: null,
  dailyUsd: null,
  softPercent: 80,
};

let test: SettingsTestServer;
let organization: string;
let owner: Me;
let member: Me;

beforeEach(async () => {
  test = await startSettingsServer({ ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64') });
  owner = await test.api.json('GET', '/api/auth/me');
  member = await test.other.json('GET', '/api/auth/me');
  const current = owner.currentOrganization;
  if (current == null) throw new Error('Missing fixture organization');
  organization = current.id;
});

afterEach(async () => {
  await stopSettingsServer(test);
});

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

async function insights(query: Partial<UsageInsightsQueryInput> = {}): Promise<UsageInsights> {
  const search = usageInsightsSearch({ from: today(), to: today(), ...query });
  return UsageInsightsSchema.parse(
    await test.api.json('GET', `${usageInsightsPath(organization)}?${search}`),
  );
}

function limit(scope: string, id: string, input: Partial<UpdateBudget>) {
  return test.api.request('PUT', `${budgetUsagePath(organization)}/limits/${scope}/${id}`, {
    ...blank,
    ...input,
  });
}

async function account(label: string, owned: { userId?: string } = {}): Promise<string> {
  const id = randomUUID();
  await test.db
    .insertInto('agent_accounts')
    .values({
      id,
      ...(owned.userId === undefined
        ? { organization_id: organization }
        : { user_id: owned.userId }),
      agent: 'claude-code',
      kind: 'cli_login',
      label,
      signed_in: true,
    })
    .execute();
  return id;
}

/** A project session billed to an agent account, with one attached runner. */
async function billedSession(accountId: string, model = 'model-a') {
  const project = await createProject(test.api, { organizationId: organization });
  const session = await createSession(test.api, { projectId: project.id });
  await test.db
    .updateTable('sessions')
    .set({ model, agent_account_id: accountId, agent_account_selected_by: owner.id })
    .where('id', '=', session.id)
    .execute();
  const { runner, command } = await attach(test, session);
  await runner.emit(session.id, command.nextSeq, READY);
  let seq = command.nextSeq + READY.length;
  const turn = async (inputTokens: number, outputTokens: number) => {
    const turnId = `turn-${String(seq)}`;
    await runner.emit(session.id, seq, [
      { type: 'turn.started', payload: { turnId } },
      {
        type: 'turn.completed',
        payload: { turnId, stopReason: 'end_turn', usage: { inputTokens, outputTokens } },
      },
    ]);
    seq += 2;
  };
  return { project, session, turn };
}

it('aggregates usage per member, agent account, project, model and session, with filters', async () => {
  expect(
    (await limit('organization', organization, { rates: { inputUsd: 1, outputUsd: 2 } })).status,
  ).toBe(204);
  const team = await account('Team key');
  const { project, session, turn } = await billedSession(team);
  await turn(600, 400);
  await recordModelRequest(test.db, {
    userId: owner.id,
    sessionId: session.id,
    accountId: null,
    api: 'anthropic',
    operation: 'messages',
    model: 'model-b',
    status: 200,
    outcome: 'completed',
    inputTokens: 100,
    outputTokens: 50,
    cacheReadInputTokens: 30,
    cacheCreationInputTokens: 20,
    startedAt: new Date(),
    finishedAt: new Date(),
  });

  const report = await insights({ stackBy: 'model' });
  expect(report.granularity).toBe('hour');
  expect(report.buckets).toHaveLength(24);
  expect(report.totals).toEqual({
    inputTokens: '750',
    outputTokens: '450',
    cacheReadTokens: '30',
    cacheWriteTokens: '20',
    turns: '1',
    requests: '1',
    estimatedUsd: '0.00165',
    sessions: '1',
    activeMembers: '1',
  });
  expect(report.members).toEqual([
    expect.objectContaining({
      id: owner.id,
      label: owner.email,
      inputTokens: '750',
      sessions: '1',
    }),
  ]);
  expect(report.accounts).toEqual([
    expect.objectContaining({
      accountId: team,
      label: 'Team key',
      owner: 'organization',
      inputTokens: '600',
      members: '1',
    }),
    expect.objectContaining({
      accountId: null,
      driver: 'fake',
      inputTokens: '150',
      cacheReadTokens: '30',
    }),
  ]);
  expect(report.projects).toEqual([
    expect.objectContaining({ id: project.id, label: project.name }),
  ]);
  expect(report.models.map(({ model, inputTokens }) => [model, inputTokens])).toEqual([
    ['model-a', '600'],
    ['model-b', '150'],
  ]);
  expect(report.sessions).toEqual([
    expect.objectContaining({ id: session.id, projectId: project.id, memberId: owner.id }),
  ]);
  expect(report.stacks.map(({ key }) => key)).toEqual(['model-a', 'model-b']);
  expect(report.series.reduce((total, point) => total + Number(point.tokens), 0)).toBe(1200);
  expect(report.facets.accounts.map(({ id }) => id)).toEqual([team]);
  expect(report.targets).toContainEqual(
    expect.objectContaining({ scope: 'agent_account', id: team, label: 'Team key' }),
  );

  const filtered = await insights({ accountId: team });
  expect(filtered.totals).toMatchObject({ inputTokens: '600', requests: '0' });
  expect(filtered.facets.models).toEqual(['model-a', 'model-b']);
  expect((await insights({ model: 'model-b' })).totals.inputTokens).toBe('150');
  expect((await insights({ memberId: member.id })).totals.turns).toBe('0');
  expect((await insights({ provider: 'codex' })).members).toEqual([]);

  // A handoff moves the session to another owner in place; the backfill keeps
  // the payer recorded with each turn.
  await test.db
    .updateTable('sessions')
    .set({ owner_id: member.id })
    .where('id', '=', session.id)
    .execute();
  await sql`delete from usage_facts`.execute(test.db);
  await backfillUsageFacts(test.db as never);
  expect((await insights({ accountId: team })).members).toEqual([
    expect.objectContaining({ id: owner.id, turns: '1' }),
  ]);
  await test.db
    .updateTable('sessions')
    .set({ owner_id: owner.id })
    .where('id', '=', session.id)
    .execute();

  const week = await insights({ preset: '7d' });
  expect(week).toMatchObject({ preset: '7d', granularity: 'day', to: today() });
  expect(week.buckets).toHaveLength(7);
  expect(week.totals.turns).toBe('1');
});

it('groups periods at the boundaries of the organization time zone', async () => {
  const project = await createProject(test.api, { organizationId: organization });
  const facts: [string, number][] = [
    ['2026-03-09T22:45:00Z', 1], // 23:45 in Paris on the 9th
    ['2026-03-09T23:00:00Z', 10], // 00:00 in Paris on the 10th
    ['2026-03-10T18:15:00Z', 5], // 23:45 in Kolkata on the 10th
    ['2026-03-10T18:30:00Z', 50], // 00:00 in Kolkata on the 11th
    ['2026-03-10T22:45:00Z', 100], // 23:45 in Paris on the 10th
    ['2026-03-10T23:00:00Z', 1000], // 00:00 in Paris on the 11th
  ];
  for (const [bucket, tokens] of facts) {
    await sql`
      insert into usage_facts (bucket, source, organization_id, project_id, user_id,
        input_tokens, turns, last_at)
      values (${bucket}::timestamptz, 'turn', ${organization}, ${project.id}, ${owner.id},
        ${tokens}, 1, ${bucket}::timestamptz)
    `.execute(test.db);
  }
  const range = { from: '2026-03-10', to: '2026-03-10' };
  expect((await insights(range)).totals.inputTokens).toBe('1155');

  expect((await limit('organization', organization, { timeZone: 'Europe/Paris' })).status).toBe(
    204,
  );
  const paris = await insights(range);
  expect(paris.timeZone).toBe('Europe/Paris');
  expect(paris.totals.inputTokens).toBe('165');
  expect(paris.previous.inputTokens).toBe('1');
  expect(paris.series.map(({ bucket, tokens }) => [bucket, tokens])).toEqual([
    ['2026-03-10T00:00', '10'],
    ['2026-03-10T19:00', '55'],
    ['2026-03-10T23:00', '100'],
  ]);
  const days = await insights({ from: '2026-03-09', to: '2026-03-11' });
  expect(days.series.map(({ bucket, tokens }) => [bucket, tokens])).toEqual([
    ['2026-03-09', '1'],
    ['2026-03-10', '165'],
    ['2026-03-11', '1000'],
  ]);

  // A half-hour offset (UTC+05:30) still splits exactly on 15-minute buckets.
  expect((await limit('organization', organization, { timeZone: 'Asia/Kolkata' })).status).toBe(
    204,
  );
  expect((await insights(range)).totals.inputTokens).toBe('16');
  expect((await insights({ from: '2026-03-11', to: '2026-03-11' })).totals.inputTokens).toBe(
    '1150',
  );

  expect((await limit('organization', organization, { timeZone: 'Mars/Olympus' })).status).toBe(
    400,
  );
  const audit = await test.db
    .selectFrom('audit_events')
    .select('metadata')
    .where('action', '=', 'budget.update')
    .orderBy('occurred_at', 'desc')
    .executeTakeFirstOrThrow();
  expect(audit.metadata).toMatchObject({ timeZone: 'Asia/Kolkata' });
});

it('denies members who may not read the organization usage', async () => {
  const response = await test.other.request(
    'GET',
    `${usageInsightsPath(organization)}?${usageInsightsSearch({ from: today(), to: today() })}`,
  );
  expect(response.status).toBe(403);
  const edit = await test.other.request(
    'PUT',
    `${budgetUsagePath(organization)}/limits/member/${member.id}`,
    { ...blank, dailyTokens: 1_000_000 },
  );
  expect(edit.status).toBe(403);
});

it('warns, refuses and resets on an agent account limit at admission', async () => {
  const shared = await account('Shared key');
  const { session, turn } = await billedSession(shared);
  const prompt = () =>
    test.api.request('POST', `/api/sessions/${session.id}/prompts`, { text: 'Run the fake agent' });
  const status = async () =>
    UsageLimitStatusSchema.parse(await test.api.json('GET', usageLimitStatusPath(session.id)));

  expect(
    // A concurrency quota, which moved to Settings › Sandboxes, is refused.
    (
      await limit('agent_account', shared, {
        concurrentSessions: 1,
        dailyTokens: 1000,
      } as unknown as Partial<UpdateBudget>)
    ).status,
  ).toBe(400);
  expect((await limit('agent_account', shared, { dailyTokens: 1000 })).status).toBe(204);
  const audit = await test.db
    .selectFrom('audit_events')
    .select(['target_kind', 'target_id', 'metadata'])
    .where('action', '=', 'budget.update')
    .orderBy('occurred_at', 'desc')
    .executeTakeFirstOrThrow();
  expect(audit).toMatchObject({
    target_kind: 'agent_account',
    target_id: shared,
    metadata: { scope: 'agent_account', dailyUnits: 1000 },
  });

  await turn(500, 300);
  expect((await status()).limits).toEqual([
    expect.objectContaining({
      scope: 'agent_account',
      label: 'Shared key',
      window: 'day',
      unit: 'tokens',
      used: '800',
      percent: 80,
      exceeded: false,
    }),
  ]);
  expect((await prompt()).status).toBe(202);

  await turn(150, 50);
  const refused = await prompt();
  expect(refused.status).toBe(429);
  const body = (await refused.json()) as Record<string, unknown>;
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  expect(body).toMatchObject({
    code: 'budget_exhausted',
    scope: 'agent_account',
    scopeId: shared,
    window: 'day',
    unit: 'tokens',
    limit: 1000,
    resetsAt: `${tomorrow}T00:00:00Z`,
  });
  expect(body.message).toBe(
    `The agent account "Shared key" daily token limit (1,000) has been reached. It resets at ${tomorrow} 00:00 UTC.`,
  );
  expect((await status()).limits[0]).toMatchObject({ exceeded: true });
  // Another member who can read the session sees the limits that bill its next turn.
  const other = UsageLimitStatusSchema.parse(
    await test.other.json('GET', usageLimitStatusPath(session.id)),
  );
  expect(other.limits[0]).toMatchObject({ scope: 'agent_account', exceeded: true });

  // The next UTC day starts a new window.
  await sql`update usage_facts set bucket = bucket - interval '1 day'
    where account_id = ${shared}`.execute(test.db);
  expect((await status()).limits).toEqual([]);
  expect((await prompt()).status).toBe(202);

  // A monthly limit still counts yesterday's usage; admins can raise it.
  expect((await limit('agent_account', shared, { monthlyTokens: 1000 })).status).toBe(204);
  if (new Date().getUTCDate() > 1) expect((await prompt()).status).toBe(429);
  expect((await limit('agent_account', shared, { monthlyTokens: 1_000_000 })).status).toBe(204);
  expect((await prompt()).status).toBe(202);
});

it('reads 100k turns of usage through the bucket index, never scanning session events', async () => {
  const projects = await Promise.all(
    Array.from({ length: 4 }, () => createProject(test.api, { organizationId: organization })),
  );
  const team = await account('Volume key');
  const sessions = Array.from({ length: 400 }, () => randomUUID());
  // 100k turns over 29 days: 400 sessions, 4 projects, 6 models, 2 drivers.
  await sql`
    insert into usage_facts (bucket, source, organization_id, project_id, user_id, session_id,
      account_id, driver, model, input_tokens, output_tokens, turns, requests, last_at)
    select b, 'turn', ${organization}, project_id, ${owner.id}::uuid, session_id, account_id,
      driver, model, sum(input_tokens), sum(output_tokens), count(*), 0, max(b)
    from (
      select to_timestamp(floor((extract(epoch from now()) - n * 25) / 900) * 900) as b,
        (${sql.val(projects.map(({ id }) => id))}::uuid[])[1 + (n / 400) % 4] as project_id,
        (${sql.val(sessions)}::uuid[])[1 + n % 400] as session_id,
        case when n % 3 = 0 then ${team}::uuid end as account_id,
        case when n % 2 = 0 then 'claude-code' else 'codex' end as driver,
        'model-' || (n % 6) as model, 1000 + n % 500 as input_tokens, 200 + n % 100 as output_tokens
      from generate_series(1, 100000) n
    ) f
    group by b, project_id, session_id, account_id, driver, model
  `.execute(test.db);
  await sql`analyze usage_facts`.execute(test.db);
  const from = new Date(Date.now() - 29 * 86_400_000).toISOString().slice(0, 10);
  // A generous sanity bound only: the structure below is what keeps the page
  // fast, a wall-clock limit fails on a loaded machine.
  const started = performance.now();
  const report = await insights({ from, stackBy: 'project' });
  expect(report.totals.turns).toBe('100000');
  expect(performance.now() - started).toBeLessThan(10_000);

  // The page's statement reads the facts, never session events: the
  // transaction's own counters show no sequential scan of them.
  const scans = await test.db.transaction().execute(async (tx) => {
    const sessionEventScans = async () =>
      (
        await sql<{ seq_scan: string | null }>`
          select coalesce(sum(seq_scan), 0)::text as seq_scan from pg_stat_xact_user_tables
          where relname = 'session_events'
        `.execute(tx)
      ).rows[0]?.seq_scan;
    const before = await sessionEventScans();
    const query = UsageInsightsQuerySchema.parse({ from, to: today(), stackBy: 'project' });
    const direct = await usageInsights(tx, organization, query, null, 'UTC', owner.id);
    expect(direct.totals.turns).toBe('100000');
    return { before, after: await sessionEventScans() };
  });
  expect(scans.after).toBe(scans.before);

  // The whole table is the 30-day range, where a sequential scan of the facts
  // is right; a narrower range must use the bucket index.
  const { rows } = await sql<{ 'QUERY PLAN': unknown }>`
    explain (format json) select sum(input_tokens) from usage_facts
    where organization_id = ${organization}
      and bucket >= now() - interval '1 day' and bucket < now()
  `.execute(test.db);
  const nodes: Record<string, unknown>[] = [];
  const walk = (node: Record<string, unknown>) => {
    nodes.push(node);
    for (const child of (node.Plans ?? []) as Record<string, unknown>[]) walk(child);
  };
  const [explained] = (rows[0]?.['QUERY PLAN'] ?? []) as { Plan: Record<string, unknown> }[];
  if (explained === undefined) throw new Error('Missing query plan');
  walk(explained.Plan);
  expect(nodes.some((node) => node['Index Name'] === 'usage_facts_key')).toBe(true);
  expect(nodes.filter((node) => node['Node Type'] === 'Seq Scan')).toEqual([]);
});

it('backfills 100k turns from the retained events in one statement', async () => {
  const sessions = await Promise.all(
    Array.from({ length: 4 }, async () => {
      const project = await createProject(test.api, { organizationId: organization });
      return createSession(test.api, { projectId: project.id });
    }),
  );
  const ids = sessions.map(({ id }) => id);
  // 100k turns over 4 sessions, half from older runners without a usage source.
  await sql`
    insert into session_events (session_id, seq, type, payload, created_at)
    select (${sql.val(ids)}::uuid[])[1 + n % 4], 1000 + n * 2 + k,
      case k when 0 then 'turn.started' else 'turn.completed' end,
      case k when 0 then jsonb_build_object('turnId', 't' || n)
        else jsonb_build_object('turnId', 't' || n, 'stopReason', 'end_turn',
          'usage', jsonb_build_object('inputTokens', 100, 'outputTokens', 10))
          || case when n % 2 = 0 then '{"usageSource":"driver"}'::jsonb else '{}'::jsonb end
      end,
      now() - (n || ' seconds')::interval
    from generate_series(1, 100000) n cross join generate_series(0, 1) k
  `.execute(test.db);
  await recordModelRequest(test.db, {
    userId: owner.id,
    sessionId: ids[0] ?? '',
    accountId: null,
    api: 'anthropic',
    operation: 'messages',
    model: 'model-a',
    status: 200,
    outcome: 'completed',
    inputTokens: 5,
    outputTokens: 5,
    cacheReadInputTokens: null,
    cacheCreationInputTokens: null,
    startedAt: new Date(),
    finishedAt: new Date(),
  });
  await sql`delete from usage_facts`.execute(test.db);
  await sql`analyze`.execute(test.db);
  const started = performance.now();
  await backfillUsageFacts(test.db as never);
  const elapsed = performance.now() - started;
  const { rows } = await sql<{ turns: string; requests: string; input: string }>`
    select sum(turns)::text as turns, sum(requests)::text as requests,
      sum(input_tokens)::text as input
    from usage_facts where organization_id = ${organization}
  `.execute(test.db);
  expect(rows[0]).toEqual({ turns: '100000', requests: '1', input: '10000005' });
  console.info(`backfill of 100k turns: ${elapsed.toFixed(0)} ms`);
  expect(elapsed).toBeLessThan(30_000);
});

it('counts and limits project-less sessions that bill an organization key', async () => {
  const shared = await account('Org key');
  const session = await createSession(test.api);
  expect(session.projectId).toBeNull();
  await test.db
    .updateTable('sessions')
    .set({
      model: 'model-a',
      agent_account_id: shared,
      agent_account_selected_by: owner.id,
      agent_account_organization_id: organization,
    })
    .where('id', '=', session.id)
    .execute();
  const { runner, command } = await attach(test, session);
  await runner.emit(session.id, command.nextSeq, READY);
  const seq = command.nextSeq + READY.length;
  await runner.emit(session.id, seq, [
    { type: 'turn.started', payload: { turnId: 'solo' } },
    {
      type: 'turn.completed',
      payload: {
        turnId: 'solo',
        stopReason: 'end_turn',
        usage: { inputTokens: 700, outputTokens: 300 },
      },
    },
  ]);
  await recordModelRequest(test.db, {
    userId: owner.id,
    sessionId: session.id,
    accountId: shared,
    api: 'anthropic',
    operation: 'messages',
    model: 'model-a',
    status: 200,
    outcome: 'completed',
    inputTokens: 10,
    outputTokens: 5,
    cacheReadInputTokens: null,
    cacheCreationInputTokens: null,
    startedAt: new Date(),
    finishedAt: new Date(),
  });
  const report = await insights({ accountId: shared });
  expect(report.totals).toMatchObject({ inputTokens: '710', turns: '1', requests: '1' });
  expect(report.sessions).toEqual([
    expect.objectContaining({ id: session.id, projectId: null, title: 'task', visible: true }),
  ]);

  const prompt = () =>
    test.api.request('POST', `/api/sessions/${session.id}/prompts`, { text: 'Run the fake agent' });
  // A standalone chat billing a key of its organization spends that
  // organization's budgets: its member budget applies too.
  expect((await limit('member', owner.id, { monthlyTokens: 1 })).status).toBe(204);
  const overMember = await prompt();
  expect(overMember.status).toBe(429);
  expect(await overMember.json()).toMatchObject({ scope: 'member', scopeId: owner.id });
  expect((await limit('member', owner.id, {})).status).toBe(204);
  expect((await prompt()).status).toBe(202);

  expect((await limit('agent_account', shared, { dailyTokens: 1000 })).status).toBe(204);
  const refused = await prompt();
  expect(refused.status).toBe(429);
  expect(await refused.json()).toMatchObject({ scope: 'agent_account', scopeId: shared });
  // The gateway checks with the session's tenant, which has no project organization.
  await expect(
    test.db.transaction().execute((tx) =>
      checkBudget(tx, {
        organizationId: null,
        projectId: null,
        userId: owner.id,
        sessionId: session.id,
      }),
    ),
  ).rejects.toMatchObject({ status: 429 });
  expect(
    UsageLimitStatusSchema.parse(await test.api.json('GET', usageLimitStatusPath(session.id)))
      .limits,
  ).toEqual([expect.objectContaining({ scope: 'agent_account', exceeded: true })]);

  // The backfill counts them under the key's organization too.
  await sql`delete from usage_facts`.execute(test.db);
  await backfillUsageFacts(test.db as never);
  expect((await insights({ accountId: shared })).totals).toMatchObject({
    inputTokens: '710',
    turns: '1',
    requests: '1',
  });
});

it('never refuses project-less sessions on a personal account', async () => {
  const personal = await account('My Max', { userId: owner.id });
  // An organization may cap a member's account in its projects; it does not
  // reach the member's sessions outside them.
  expect((await limit('agent_account', personal, { dailyTokens: 1 })).status).toBe(204);
  const session = await createSession(test.api);
  await test.db
    .updateTable('sessions')
    .set({ agent_account_id: personal, agent_account_selected_by: owner.id })
    .where('id', '=', session.id)
    .execute();
  const { runner, command } = await attach(test, session);
  await runner.emit(session.id, command.nextSeq, READY);
  await runner.emit(session.id, command.nextSeq + READY.length, [
    { type: 'turn.started', payload: { turnId: 'mine' } },
    {
      type: 'turn.completed',
      payload: {
        turnId: 'mine',
        stopReason: 'end_turn',
        usage: { inputTokens: 50, outputTokens: 50 },
      },
    },
  ]);
  expect(
    (await test.api.request('POST', `/api/sessions/${session.id}/prompts`, { text: 'Go on' }))
      .status,
  ).toBe(202);
  await test.db.transaction().execute((tx) =>
    checkBudget(tx, {
      organizationId: null,
      projectId: null,
      userId: owner.id,
      sessionId: session.id,
      accountId: personal,
    }),
  );
  expect((await insights({ accountId: personal })).totals.turns).toBe('0');
  expect(
    UsageLimitStatusSchema.parse(await test.api.json('GET', usageLimitStatusPath(session.id))),
  ).toEqual({ limits: [] });
});

it("keeps a member's private chat unnamed for admins while counting it", async () => {
  const shared = await account('Org key');
  const chat = await createSession(test.other, { name: 'My salary negotiation' });
  await test.db
    .updateTable('sessions')
    .set({
      agent_account_id: shared,
      agent_account_selected_by: member.id,
      agent_account_organization_id: organization,
    })
    .where('id', '=', chat.id)
    .execute();
  await recordModelRequest(test.db, {
    userId: member.id,
    sessionId: chat.id,
    accountId: shared,
    api: 'anthropic',
    operation: 'messages',
    model: 'model-a',
    status: 200,
    outcome: 'completed',
    inputTokens: 5,
    outputTokens: 5,
    cacheReadInputTokens: null,
    cacheCreationInputTokens: null,
    startedAt: new Date(),
    finishedAt: new Date(),
  });
  // The owner may not read this chat.
  expect((await test.api.request('GET', `/api/sessions/${chat.id}`)).status).toBe(404);
  const report = await insights({ accountId: shared });
  expect(report.totals.requests).toBe('1');
  expect(report.sessions).toEqual([
    expect.objectContaining({ id: chat.id, title: null, visible: false, memberId: member.id }),
  ]);
  expect(JSON.stringify(report)).not.toContain('salary');
});

it("records the driver's default model when the session has none", async () => {
  const project = await createProject(test.api, { organizationId: organization });
  const session = await createSession(test.api, { projectId: project.id });
  const { runner, command } = await attach(test, session);
  await runner.emit(session.id, command.nextSeq, READY);
  let seq = command.nextSeq + READY.length;
  // The runner reports the driver's models; the session keeps the default (no model).
  await runner.emit(session.id, seq++, [
    {
      type: 'agent.models',
      payload: {
        driver: session.driver,
        models: [
          { id: 'fake-large', label: 'Fake large', isDefault: false, supportedEfforts: [] },
          { id: 'fake-default', label: 'Fake default', isDefault: true, supportedEfforts: [] },
        ],
        currentModelId: 'fake-default',
      },
    },
  ]);
  await runner.emit(session.id, seq, [
    { type: 'turn.started', payload: { turnId: 'default-model' } },
    {
      type: 'turn.completed',
      payload: {
        turnId: 'default-model',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5 },
      },
    },
  ]);
  const report = await insights({ projectId: project.id });
  expect(report.models.map(({ model }) => model)).toEqual(['fake-default']);
});

it("takes the model from the completing session's own report, not a shared catalog", async () => {
  const project = await createProject(test.api, { organizationId: organization });
  const started = async (defaultModel: string | null) => {
    const session = await createSession(test.api, { projectId: project.id });
    const { runner, command } = await attach(test, session);
    await runner.emit(session.id, command.nextSeq, READY);
    let seq = command.nextSeq + READY.length;
    if (defaultModel !== null) {
      await runner.emit(session.id, seq++, [
        {
          type: 'agent.models',
          payload: {
            driver: session.driver,
            models: [
              { id: defaultModel, label: defaultModel, isDefault: true, supportedEfforts: [] },
            ],
            currentModelId: defaultModel,
          },
        },
      ]);
    }
    return {
      session,
      turn: async (turnId: string) => {
        await runner.emit(session.id, seq, [
          { type: 'turn.started', payload: { turnId } },
          {
            type: 'turn.completed',
            payload: {
              turnId,
              stopReason: 'end_turn',
              usage: { inputTokens: 10, outputTokens: 5 },
            },
          },
        ]);
        seq += 2;
      },
    };
  };
  // Same owner and driver: the second report overwrites the shared catalog.
  const first = await started('thread-a-default');
  const second = await started('thread-b-default');
  const silent = await started(null);
  await first.turn('a');
  await second.turn('b');
  await silent.turn('c');
  const report = await insights({ projectId: project.id });
  const bySession = new Map(
    (
      await sql<{ session_id: string; model: string | null }>`
        select session_id::text, model from usage_facts where project_id = ${project.id}
      `.execute(test.db)
    ).rows.map(({ session_id, model }) => [session_id, model]),
  );
  expect(bySession.get(first.session.id)).toBe('thread-a-default');
  expect(bySession.get(second.session.id)).toBe('thread-b-default');
  expect(bySession.get(silent.session.id)).toBeNull();
  expect(report.models.map(({ model }) => model)).toHaveLength(3);
  expect(report.models.map(({ model }) => model)).toEqual(
    expect.arrayContaining(['thread-a-default', 'thread-b-default', null]),
  );

  // The lookup addUsageFact runs can probe the partial index of agent.models
  // events (on this tiny table the planner would rather scan it, so the check
  // turns sequential scans off).
  const rows = await test.db.transaction().execute(async (tx) => {
    await sql`set local enable_seqscan = off`.execute(tx);
    return (
      await sql<{ 'QUERY PLAN': unknown }>`
        explain (format json) select payload from session_events
        where session_id = ${first.session.id} and type = 'agent.models'
        order by seq desc limit 1
      `.execute(tx)
    ).rows;
  });
  const indexes: unknown[] = [];
  const walk = (node: Record<string, unknown>) => {
    indexes.push(node['Index Name']);
    for (const child of (node.Plans ?? []) as Record<string, unknown>[]) walk(child);
  };
  const [explained] = (rows[0]?.['QUERY PLAN'] ?? []) as { Plan: Record<string, unknown> }[];
  if (explained === undefined) throw new Error('Missing query plan');
  walk(explained.Plan);
  expect(indexes).toContain('session_events_agent_models_idx');
});
