import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  AutomationApiErrorSchema,
  AgentSettingsApiErrorSchema,
  AutomationRunPageSchema,
  AutomationRunSchema,
  AutomationSchema,
  MAX_AUTOMATIONS_PER_PROJECT,
  MIN_AUTOMATION_INTERVAL_MINUTES,
  AUTOMATION_RUN_HISTORY_LIMIT,
  type AutomationRun,
  type CreateAutomationRequest,
  type EventBody,
  type Project,
  type SessionDetail,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import {
  AUTOMATION_FIRING_PRUNE_LIMIT,
  AUTOMATION_FIRING_RETENTION_DAYS,
  AutomationRunsService,
} from '../src/automations/automation-runs.service.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { JobsService } from '../src/jobs/jobs.service.js';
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

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let server: RunningServer;
let config: ReturnType<typeof testConfig>;
let db: Db;
let api: ApiClient;
let other: ApiClient;
const provider = new StubSandboxProvider();
const runners: FakeRunner[] = [];
const initialTime = Date.parse('2026-01-21T01:10:00.000Z');
const minimumIntervalMs = MIN_AUTOMATION_INTERVAL_MINUTES * 60_000;
let currentTime = initialTime;
const now = () => new Date(currentTime);
const schedule = { cron: '0 6 * * *', timeZone: 'Europe/Paris' };

async function boot() {
  server = await startTestServer(config, provider, now);
  db = server.app.get<Db>(DATABASE);
  api = new ApiClient(server.url);
  expect((await api.login()).status).toBe(200);
}

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  await boot();
  await db
    .insertInto('users')
    .values({
      id: randomUUID(),
      email: 'automation-other@example.com',
      password_hash: await hashPassword('test-other-password'),
    })
    .execute();
  other = new ApiClient(server.url);
  expect((await other.login('automation-other@example.com', 'test-other-password')).status).toBe(
    200,
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  currentTime = initialTime;
  for (const runner of runners.splice(0)) await runner.close();
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

function project(): Promise<Project> {
  return api.json('POST', '/api/projects', {
    name: `Automation ${randomUUID().slice(0, 8)}`,
    repoUrl: 'https://example.com/automation/project.git',
  });
}

async function create(projectId: string, patch: Partial<CreateAutomationRequest> = {}) {
  const response = await api.json(
    'POST',
    `/api/projects/${projectId}/automations`,
    {
      name: 'Daily triage',
      prompt: 'Summarize issues.',
      schedule,
      agent: { driver: 'fake' },
      ...patch,
    },
    [201],
  );
  return AutomationSchema.parse(response);
}

function jobs() {
  return server.app.get(JobsService);
}

async function history(id: string, query = '') {
  return AutomationRunPageSchema.parse(
    await api.json('GET', `/api/automations/${id}/runs${query}`),
  );
}

async function manual(id: string) {
  return AutomationRunSchema.parse(
    await api.json('POST', `/api/automations/${id}/run`, undefined, [201]),
  );
}

async function runState(id: string, runId: string, status: AutomationRun['status']) {
  return waitFor(
    async () => (await history(id)).runs.find((run) => run.id === runId && run.status === status),
    `automation run ${status}`,
  );
}

async function connect(run: AutomationRun, supportsSource = true) {
  const session = await api.json<SessionDetail>('GET', `/api/sessions/${run.sessionId ?? ''}`);
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(api, session.id);
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(runner);
  await runner.connect(
    [],
    supportsSource ? ['automation.prompts', 'session.configure', 'approval_modes', 'scripts'] : [],
  );
  const attach = await runner.nextCommand('session.attach');
  const prompt = await runner.nextCommand('session.prompt');
  await runner.emit(session.id, 2, [
    {
      type: 'session.ready',
      payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
    },
    {
      type: 'user.message',
      payload: {
        commandId: prompt.commandId,
        text: prompt.text,
        ...(prompt.source === undefined ? {} : { source: prompt.source }),
      },
    },
  ]);
  return { session, runner, prompt, attach };
}

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(AutomationApiErrorSchema.parse(await response.json())).toMatchObject({
    code,
    statusCode: status,
  });
}

it('creates, lists by name, reads, validates, patches, previews and deletes schedules', async () => {
  const { id } = await project();
  const enabled = await create(id, { name: 'Z triage' });
  const disabled = await create(id, { name: 'A triage', enabled: false });
  expect(enabled).toMatchObject({ nextRunAt: '2026-01-21T05:00:00.000Z', lastRun: null });
  expect(disabled.nextRunAt).toBeNull();
  expect((await jobs().automationSchedules()).find((row) => row.key === enabled.id)).toMatchObject({
    cron: schedule.cron,
    timezone: schedule.timeZone,
    data: { automationId: enabled.id },
  });
  expect((await jobs().automationSchedules()).some((row) => row.key === disabled.id)).toBe(false);
  expect(await api.json('GET', `/api/automations?projectId=${id}`)).toEqual([disabled, enabled]);
  expect(await api.json('GET', `/api/automations/${enabled.id}`)).toEqual(enabled);
  expect(await api.json('POST', '/api/automations/preview', { schedule, count: 2 })).toEqual({
    nextRuns: ['2026-01-21T05:00:00.000Z', '2026-01-22T05:00:00.000Z'],
  });
  expect(
    (
      await api.request('POST', '/api/automations/preview', {
        schedule: { ...schedule, cron: '* * * * *' },
      })
    ).status,
  ).toBe(400);
  vi.spyOn(jobs(), 'previewSchedule').mockImplementationOnce(() => {
    throw new Error('Bad zone');
  });
  await expectError(
    await api.request('POST', '/api/automations/preview', { schedule }),
    422,
    'invalid_schedule',
  );

  const refused = await api.request('PATCH', `/api/automations/${enabled.id}`, {
    agent: { driver: 'claude-code' },
  });
  expect(refused.status).toBe(422);
  expect(AgentSettingsApiErrorSchema.parse(await refused.json()).problems).toEqual([
    { role: 'worker', field: 'driver', code: 'driver_unavailable' },
  ]);
  const patched = AutomationSchema.parse(
    await api.json('PATCH', `/api/automations/${enabled.id}`, {
      enabled: false,
      schedule: { cron: '15 6 * * *', timeZone: 'UTC' },
    }),
  );
  expect(patched.nextRunAt).toBeNull();
  expect((await jobs().automationSchedules()).some((row) => row.key === enabled.id)).toBe(false);
  expect(
    AutomationSchema.parse(
      await api.json('PATCH', `/api/automations/${enabled.id}`, { enabled: true }),
    ).nextRunAt,
  ).toBe('2026-01-21T06:15:00.000Z');
  expect((await api.request('DELETE', `/api/automations/${enabled.id}`)).status).toBe(204);
  expect((await api.request('GET', `/api/automations/${enabled.id}`)).status).toBe(404);
  expect((await jobs().automationSchedules()).some((row) => row.key === enabled.id)).toBe(false);
});

it('validates automation agents against the project owner’s reported models', async () => {
  const { id } = await project();
  const { id: ownerId } = await api.json<{ id: string }>('GET', '/api/auth/me');
  const { id: otherId } = await other.json<{ id: string }>('GET', '/api/auth/me');
  const report = (userId: string, model: string) =>
    db
      .insertInto('driver_model_catalogs')
      .values({
        user_id: userId,
        driver: 'fake',
        models: JSON.stringify([
          { id: model, label: model, isDefault: true, supportedEfforts: [] },
        ]),
      })
      .execute();

  try {
    await report(otherId, 'other-model');
    const automation = await create(id, {
      agent: { driver: 'fake', model: 'own-model' },
      enabled: false,
    });
    await report(ownerId, 'own-model');
    const refused = await api.request('PATCH', `/api/automations/${automation.id}`, {
      agent: { driver: 'fake', model: 'other-model' },
    });
    expect(refused.status).toBe(422);
    expect(AgentSettingsApiErrorSchema.parse(await refused.json()).problems).toEqual([
      { role: 'worker', field: 'model', code: 'unknown_model' },
    ]);
  } finally {
    await db
      .deleteFrom('driver_model_catalogs')
      .where('user_id', 'in', [ownerId, otherId])
      .where('driver', '=', 'fake')
      .execute();
  }
});

it('checks project ownership on every scoped route and enforces the project limit', async () => {
  const { id } = await project();
  const automation = await create(id, { enabled: false });
  for (const [method, path, body] of [
    ['GET', `/api/automations?projectId=${id}`],
    ['POST', `/api/projects/${id}/automations`, { name: 'No', prompt: 'No', schedule }],
    ['GET', `/api/automations/${automation.id}`],
    ['PATCH', `/api/automations/${automation.id}`, { enabled: true }],
    ['DELETE', `/api/automations/${automation.id}`],
    ['POST', `/api/automations/${automation.id}/run`],
    ['GET', `/api/automations/${automation.id}/runs`],
  ] as const) {
    expect((await other.request(method, path, body)).status).toBe(404);
  }
  expect(await other.json('GET', '/api/automations')).toEqual([]);
  const projectOwner = await db
    .selectFrom('projects')
    .select('owner_id')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  await db
    .insertInto('automations')
    .values(
      Array.from({ length: MAX_AUTOMATIONS_PER_PROJECT - 1 }, () => ({
        id: randomUUID(),
        project_id: id,
        name: 'Limit',
        created_by: projectOwner.owner_id,
        prompt: 'Test',
        cron: schedule.cron,
        time_zone: schedule.timeZone,
        agent: '{}',
        enabled: false,
      })),
    )
    .execute();
  await expectError(
    await api.request('POST', `/api/projects/${id}/automations`, {
      name: 'Over limit',
      prompt: 'Test',
      schedule,
    }),
    409,
    'limit_reached',
  );
});

it('removes schedules on archive and records a skipped firing for an archived project', async () => {
  const { id } = await project();
  const automation = await create(id);
  const archived = await api.json<Project>('PATCH', `/api/projects/${id}`, {
    archived: true,
    settings: { workerAutomation: { autoReview: true } },
  });
  expect(archived.settings.workerAutomation.autoReview).toBe(true);
  expect((await jobs().automationSchedules()).some((row) => row.key === automation.id)).toBe(false);
  expect(
    AutomationSchema.parse(await api.json('GET', `/api/automations/${automation.id}`)).nextRunAt,
  ).toBeNull();
  await expectError(
    await api.request('PATCH', `/api/automations/${automation.id}`, { enabled: true }),
    409,
    'project_archived',
  );
  await expectError(
    await api.request('POST', `/api/automations/${automation.id}/run`),
    409,
    'project_archived',
  );
  await jobs().send('automation.run', { automationId: automation.id });
  const skipped = await waitFor(
    async () => (await history(automation.id)).runs.find((run) => run.trigger === 'schedule'),
    'skipped firing',
  );
  expect(skipped).toMatchObject({ status: 'skipped', reason: 'project_archived', sessionId: null });
  await api.json('PATCH', `/api/projects/${id}`, { archived: false });
  expect((await jobs().automationSchedules()).some((row) => row.key === automation.id)).toBe(true);
});

it('records a failed scheduled run when its creator loses session creation access', async () => {
  const { id } = await project();
  const projectRow = await db
    .selectFrom('projects')
    .select('organization_id')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  const creator = await db
    .selectFrom('users')
    .select('id')
    .where('email', '=', 'automation-other@example.com')
    .executeTakeFirstOrThrow();
  const organizationId = projectRow.organization_id;
  await db
    .insertInto('organization_members')
    .values({
      organization_id: organizationId,
      user_id: creator.id,
      role: 'admin',
    })
    .execute();
  try {
    const automation = AutomationSchema.parse(
      await other.json('POST', `/api/projects/${id}/automations`, {
        name: 'Creator access',
        prompt: 'Summarize issues.',
        schedule,
        agent: { driver: 'fake' },
      }),
    );
    await api.json('PATCH', `/api/organizations/${organizationId}/members/${creator.id}`, {
      role: 'viewer',
    });
    await jobs().send('automation.run', { automationId: automation.id });
    const run = await waitFor(
      async () => (await history(automation.id)).runs.find(({ status }) => status === 'failed'),
      'failed scheduled run',
    );
    expect(run).toMatchObject({
      trigger: 'schedule',
      sessionId: null,
      reason: 'session_not_created',
    });
    expect(typeof run.message).toBe('string');
  } finally {
    await db
      .deleteFrom('organization_members')
      .where('organization_id', '=', organizationId)
      .where('user_id', '=', creator.id)
      .execute();
  }
});

it('deduplicates concurrent firings, prevents overlaps and pages history', async () => {
  const { id } = await project();
  const automation = await create(id);
  const run = await manual(automation.id);
  const active = await runState(automation.id, run.id, 'running');
  await expectError(
    await api.request('POST', `/api/automations/${automation.id}/run`),
    409,
    'run_in_progress',
  );
  await db.transaction().execute(async (tx) => {
    const first = await jobs().send('automation.run', { automationId: automation.id }, { db: tx });
    const second = await jobs().send('automation.run', { automationId: automation.id }, { db: tx });
    await sql`update pgboss.job set created_on = ${now()} where id in (${first}, ${second})`.execute(
      tx,
    );
  });
  const skipped = await waitFor(
    async () => (await history(automation.id)).runs.find((run) => run.trigger === 'schedule'),
    'skipped overlapping firing',
  );
  expect(skipped).toMatchObject({
    scheduledFor: now().toISOString(),
    status: 'skipped',
    reason: 'previous_run_active',
  });
  await waitFor(async () => {
    const { rows } = await sql<{ count: number }>`
      select count(*)::int as count from pgboss.job where name = 'automation.run'
      and data->>'automationId' = ${automation.id} and state = 'completed'
    `.execute(db);
    return rows[0]?.count === 2 ? true : undefined;
  }, 'both duplicate jobs settled');
  const page = await history(automation.id, '?limit=1');
  expect(page).toEqual({ runs: [skipped], hasMore: true });
  const rest = await history(automation.id, `?before=${skipped.id}&limit=2`);
  expect(rest.runs).toEqual([
    expect.objectContaining({ trigger: 'manual', reason: 'previous_run_active' }),
    active,
  ]);
  expect(rest.hasMore).toBe(false);
  expect(
    AutomationSchema.parse(await api.json('GET', `/api/automations/${automation.id}`)).lastRun,
  ).toEqual(skipped);
});

it.each([
  ['end_turn', 'succeeded', null],
  ['cancelled', 'cancelled', 'stopped'],
  ['error', 'failed', 'turn_failed'],
  ['refusal', 'failed', 'turn_failed'],
  ['max_tokens', 'failed', 'turn_failed'],
] as const)('follows a prompt turn ending with %s', async (stopReason, status, reason) => {
  const { id } = await project();
  const automation = await create(id, { enabled: false });
  const run = await manual(automation.id);
  const active = await runState(automation.id, run.id, 'running');
  const { session, runner, prompt } = await connect(active, stopReason !== 'cancelled');
  expect(session).toMatchObject({
    role: 'worker',
    name: 'daily-triage',
    title: automation.name,
    projectId: id,
  });
  if (stopReason === 'cancelled') expect(prompt.source).toBeUndefined();
  else
    expect(prompt.source).toEqual({
      kind: 'automation',
      automationId: automation.id,
      runId: run.id,
      name: automation.name,
    });
  const events: EventBody[] = [
    {
      type: 'turn.started',
      payload: {
        turnId: 'turn',
        ...(stopReason === 'cancelled' ? {} : { commandId: prompt.commandId }),
      },
    },
    { type: 'turn.completed', payload: { turnId: 'turn', stopReason, usage: null } },
  ];
  await runner.emit(session.id, 4, events);
  expect(await runState(automation.id, run.id, status)).toMatchObject({
    reason,
    finishedAt: now().toISOString(),
  });
  expect((await api.request('DELETE', `/api/automations/${automation.id}`)).status).toBe(204);
  expect((await api.request('GET', `/api/sessions/${session.id}`)).status).toBe(200);
});

it('follows a dropped prompt and a sandbox crash', async () => {
  const { id } = await project();
  const automation = await create(id, { enabled: false });
  const run = await manual(automation.id);
  const first = await connect(await runState(automation.id, run.id, 'running'));
  await first.runner.emit(first.session.id, 4, [
    {
      type: 'prompt.cancelled',
      payload: { commandId: first.prompt.commandId, reason: 'user' },
    },
  ]);
  expect(await runState(automation.id, run.id, 'cancelled')).toMatchObject({ reason: 'stopped' });
  currentTime += minimumIntervalMs;
  const secondRun = await manual(automation.id);
  const second = await connect(await runState(automation.id, secondRun.id, 'running'));
  const sandboxId = second.session.sandboxId ?? '';
  const state = provider.states.get(sandboxId);
  if (state === undefined) throw new Error('Expected sandbox');
  provider.states.set(sandboxId, { ...state, status: 'exited', exitCode: 137, oomKilled: true });
  expect(await runState(automation.id, secondRun.id, 'failed')).toMatchObject({
    reason: 'session_failed',
  });
});

it('prunes old history and records session creation refusals', async () => {
  const { id } = await project();
  const automation = await create(id, { enabled: false });
  await db
    .insertInto('automation_runs')
    .values(
      Array.from({ length: AUTOMATION_RUN_HISTORY_LIMIT }, () => ({
        id: randomUUID(),
        automation_id: automation.id,
        trigger: 'manual' as const,
        scheduled_for: now(),
        started_at: now(),
        finished_at: now(),
        status: 'succeeded' as const,
        session_id: null,
        reason: null,
        message: null,
        prompt_command_id: null,
      })),
    )
    .execute();
  await db
    .updateTable('automations')
    .set({ agent: JSON.stringify({ driver: 'claude-code' }) })
    .where('id', '=', automation.id)
    .execute();
  const run = await manual(automation.id);
  const failed = await runState(automation.id, run.id, 'failed');
  expect(failed).toMatchObject({ sessionId: null, reason: 'session_not_created' });
  expect(typeof failed.message).toBe('string');
  const count = await db
    .selectFrom('automation_runs')
    .select((eb) => eb.fn.countAll().as('count'))
    .where('automation_id', '=', automation.id)
    .executeTakeFirstOrThrow();
  expect(Number(count.count)).toBe(AUTOMATION_RUN_HISTORY_LIMIT);
});

it('reconciles schedules and resumes a reservation without creating a duplicate session on restart', async () => {
  const { id } = await project();
  const automation = await create(id);
  const orphan = randomUUID();
  await jobs().scheduleAutomation(db, orphan, schedule.cron, schedule.timeZone);
  await jobs().unscheduleAutomation(db, automation.id);
  // Start without consuming launch jobs so the persisted launch waits across the restart.
  await server.close();
  // Forward every registration with its original service receiver and generic handler.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const originalWork = JobsService.prototype.work;
  const worker = vi.spyOn(JobsService.prototype, 'work').mockImplementation(function (
    this: JobsService,
    name,
    handler,
  ) {
    return name === 'automation.launch'
      ? Promise.resolve()
      : originalWork.call(this, name, handler);
  });
  await boot();
  expect(
    (await jobs().automationSchedules()).find((row) => row.key === automation.id),
  ).toBeDefined();
  expect((await jobs().automationSchedules()).find((row) => row.key === orphan)).toBeUndefined();
  const run = await manual(automation.id);
  expect(run.status).toBe('starting');
  expect((await history(automation.id)).runs).toEqual([run]);
  expect(
    await db.selectFrom('sessions').select('id').where('project_id', '=', id).execute(),
  ).toEqual([]);
  await server.close();
  worker.mockRestore();
  await boot();
  await runState(automation.id, run.id, 'running');
  const duplicate = await jobs().send('automation.launch', { runId: run.id });
  await waitFor(async () => {
    const { rows } = await sql<{
      state: string;
    }>`select state from pgboss.job where id = ${duplicate}`.execute(db);
    return rows[0]?.state === 'completed' ? true : undefined;
  }, 'duplicate launch settled');
  expect(
    await db.selectFrom('sessions').select('id').where('project_id', '=', id).execute(),
  ).toHaveLength(1);
  expect((await history(automation.id)).runs).toHaveLength(1);
});

it('inherits worker settings and retains a stopped run when its session is deleted', async () => {
  const { id } = await project();
  await api.json('PATCH', `/api/projects/${id}`, {
    settings: {
      agents: {
        worker: {
          driver: 'fake',
          model: 'project-model',
          effort: null,
          approvalMode: 'auto',
        },
      },
      scripts: { setup: [{ command: 'echo setup' }] },
      workerAutomation: { autoReview: true },
    },
  });
  const automation = await create(id, { enabled: false, agent: {} });
  const run = await manual(automation.id);
  const { session, runner, attach } = await connect(
    await runState(automation.id, run.id, 'running'),
  );
  expect(attach).toMatchObject({
    model: 'project-model',
    approvalMode: 'auto',
    scripts: { setup: [expect.objectContaining({ command: 'echo setup' })] },
  });
  expect(session.automation.autoReview).toBe(true);
  await api.request('POST', `/api/sessions/${session.id}/stop`);
  await runner.nextCommand('session.detach');
  await runner.emit(session.id, 4, [
    { type: 'session.detached', payload: { reason: 'stop_requested' } },
  ]);
  await waitFor(async () => {
    const current = await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
    return current.status === 'stopped' ? true : undefined;
  }, 'session stopped');
  expect((await api.request('DELETE', `/api/sessions/${session.id}`)).status).toBe(204);
  expect(await runState(automation.id, run.id, 'cancelled')).toMatchObject({
    sessionId: null,
    reason: 'stopped',
  });
});

it('enforces the admission interval for both triggers after skips and history pruning', async () => {
  const { id } = await project();
  const automation = await create(id);
  const run = await manual(automation.id);
  const { session, runner, prompt } = await connect(
    await runState(automation.id, run.id, 'running'),
  );
  await runner.emit(session.id, 4, [
    { type: 'prompt.cancelled', payload: { commandId: prompt.commandId, reason: 'user' } },
  ]);
  await runState(automation.id, run.id, 'cancelled');

  currentTime = initialTime + minimumIntervalMs - 1;
  const manualPath = `/api/automations/${automation.id}/run`;
  await expectError(await api.request('POST', manualPath), 409, 'run_too_soon');
  await jobs().send('automation.run', { automationId: automation.id });
  const skipped = await waitFor(
    async () => (await history(automation.id)).runs.find((entry) => entry.trigger === 'schedule'),
    'scheduled cooldown skip',
  );
  expect(skipped).toMatchObject({ status: 'skipped', reason: 'minimum_interval', sessionId: null });

  await db
    .insertInto('automation_runs')
    .values(
      Array.from({ length: AUTOMATION_RUN_HISTORY_LIMIT }, () => ({
        id: randomUUID(),
        automation_id: automation.id,
        trigger: 'manual' as const,
        scheduled_for: now(),
        started_at: now(),
        finished_at: now(),
        status: 'skipped' as const,
        session_id: null,
        reason: 'minimum_interval' as const,
        message: null,
        prompt_command_id: null,
      })),
    )
    .execute();
  await expectError(await api.request('POST', manualPath), 409, 'run_too_soon');
  expect(
    await db.selectFrom('automation_runs').select('id').where('id', '=', run.id).executeTakeFirst(),
  ).toBeUndefined();
  // Even with the original admission pruned, skips cannot move its timestamp.
  await expectError(await api.request('POST', manualPath), 409, 'run_too_soon');

  currentTime += 1;
  const replies = await Promise.all([
    api.request('POST', manualPath),
    api.request('POST', manualPath),
  ]);
  const admitted = replies.find((reply) => reply.status === 201);
  const refused = replies.find((reply) => reply.status === 409);
  expect(admitted).toBeDefined();
  expect(refused).toBeDefined();
  expect(AutomationRunSchema.parse(await admitted?.json())).toMatchObject({
    startedAt: now().toISOString(),
    status: 'starting',
  });
  if (refused === undefined) throw new Error('Expected the concurrent request to be refused');
  await expectError(refused, 409, 'run_in_progress');
});

it('allows renaming and disabling an automation after its saved agent becomes unavailable', async () => {
  const { id } = await project();
  const automation = await create(id);
  const path = `/api/automations/${automation.id}`;
  // Simulate an automation saved when this driver was available.
  await db
    .updateTable('automations')
    .set({ agent: JSON.stringify({ driver: 'claude-code' }) })
    .where('id', '=', automation.id)
    .execute();

  expect(await api.json('PATCH', path, { name: 'Renamed' })).toMatchObject({
    name: 'Renamed',
    enabled: true,
  });
  expect(await api.json('PATCH', path, { enabled: false })).toMatchObject({
    enabled: false,
    nextRunAt: null,
  });
  expect((await jobs().automationSchedules()).some((row) => row.key === automation.id)).toBe(false);
  for (const patch of [{ enabled: true }, { agent: { driver: 'claude-code' } }]) {
    const response = await api.request('PATCH', path, patch);
    expect(response.status).toBe(422);
    expect(AgentSettingsApiErrorSchema.parse(await response.json())).toMatchObject({
      code: 'invalid_agent',
    });
  }
});

it.each([
  { pickupDelay: 700, status: 'running', reason: null },
  { pickupDelay: 120_700, status: 'skipped', reason: 'minimum_interval' },
] as const)(
  'handles a scheduled pickup delay of $pickupDelay ms',
  async ({ pickupDelay, status, reason }) => {
    const { id } = await project();
    const automation = await create(id, {
      enabled: false,
      schedule: { cron: '*/15 * * * *', timeZone: 'UTC' },
    });
    // The test supplies both firings. Keep the live cron schedule out of pg-boss.
    await db
      .updateTable('automations')
      .set({ enabled: true })
      .where('id', '=', automation.id)
      .execute();
    const firstSlot = Date.parse('2026-01-21T01:15:00.000Z');
    const secondSlot = firstSlot + minimumIntervalMs;
    const fire = async (occurrence: number) => {
      const scheduledFor = new Date(occurrence);
      await db.transaction().execute(async (tx) => {
        const job = await jobs().send(
          'automation.run',
          { automationId: automation.id },
          { db: tx },
        );
        await sql`update pgboss.job set created_on = ${scheduledFor} where id = ${job}`.execute(tx);
      });
      return waitFor(
        async () =>
          (await history(automation.id)).runs.find(
            (run) => run.trigger === 'schedule' && run.scheduledFor === scheduledFor.toISOString(),
          ),
        'recorded scheduled firing',
      );
    };

    currentTime = firstSlot + pickupDelay;
    const first = await fire(firstSlot);
    const { session, runner, prompt } = await connect(
      await runState(automation.id, first.id, 'running'),
    );
    await runner.emit(session.id, 4, [
      { type: 'prompt.cancelled', payload: { commandId: prompt.commandId, reason: 'user' } },
    ]);
    await runState(automation.id, first.id, 'cancelled');

    currentTime = secondSlot + 300;
    await expectError(
      await api.request('POST', `/api/automations/${automation.id}/run`),
      409,
      'run_too_soon',
    );
    const second = await fire(secondSlot);
    const actualStatus =
      second.status === 'starting'
        ? (await runState(automation.id, second.id, 'running')).status
        : second.status;
    expect(actualStatus).toBe(status);
    expect(second).toMatchObject({ reason, startedAt: now().toISOString() });
  },
);

it.each(['manual', 'schedule'] as const)(
  'allows a %s run after the previous launch exhausted its retries',
  async (trigger) => {
    const { id } = await project();
    const automation = await create(id);
    const previousId = randomUUID();
    const previousStart = new Date(currentTime - minimumIntervalMs);

    // Persist the state left behind when the launch job reaches terminal failure.
    await db.transaction().execute(async (tx) => {
      await tx
        .insertInto('automation_runs')
        .values({
          id: previousId,
          automation_id: automation.id,
          trigger: 'manual',
          scheduled_for: previousStart,
          started_at: previousStart,
          status: 'starting',
          reason: null,
          message: null,
          finished_at: null,
          session_id: null,
          prompt_command_id: null,
        })
        .execute();
      await tx
        .updateTable('automations')
        .set({
          last_admitted_start_at: previousStart,
          last_admitted_trigger: 'manual',
        })
        .where('id', '=', automation.id)
        .execute();
      const job = await jobs().send(
        'automation.launch',
        { runId: previousId },
        {
          db: tx,
          singletonKey: previousId,
        },
      );
      await sql`update pgboss.job set state = 'failed', completed_on = now(), retry_count = retry_limit
        where id = ${job}`.execute(tx);
    });

    let next: AutomationRun;
    if (trigger === 'manual') {
      next = await manual(automation.id);
    } else {
      await jobs().send('automation.run', { automationId: automation.id });
      next = await waitFor(
        async () => (await history(automation.id)).runs.find((run) => run.trigger === 'schedule'),
        'recorded firing after exhausted launch',
      );
    }
    const previous = (await history(automation.id)).runs.find((run) => run.id === previousId);
    expect(previous).toMatchObject({
      status: 'failed',
      reason: 'session_not_created',
      sessionId: null,
      finishedAt: now().toISOString(),
    });
    expect(next.reason).toBeNull();
    expect((await runState(automation.id, next.id, 'running')).sessionId).not.toBeNull();
  },
);

it('prunes firing receipts no delivery can need, a bounded number per run', async () => {
  // A queued `automation.run` job stays deliverable for its queue's retention.
  const { rows: queues } = await sql<{ retention: number }>`
    select retention_seconds as retention from pgboss.queue where name = 'automation.run'
  `.execute(db);
  const retentionMs = (queues[0]?.retention ?? Infinity) * 1000;
  expect(2 * retentionMs).toBeLessThanOrEqual(AUTOMATION_FIRING_RETENTION_DAYS * 86_400_000);

  const { id } = await project();
  const automation = await create(id, { enabled: false });
  // Enabled without a live cron schedule: the test delivers the firing itself.
  await db
    .updateTable('automations')
    .set({ enabled: true })
    .where('id', '=', automation.id)
    .execute();
  const runs = server.app.get(AutomationRunsService);
  // Earlier tests stored firings at the test clock's dates, long past.
  while ((await runs.pruneFirings()) > 0);

  const { rows: clock } = await sql<{ now: Date }>`select now() as now`.execute(db);
  const dbNow = clock[0]?.now.getTime() ?? 0;
  const minute = (ms: number) => new Date(Math.floor(ms / 60_000) * 60_000);
  const horizon = dbNow - AUTOMATION_FIRING_RETENTION_DAYS * 86_400_000;
  // The latest a delivery can arrive: the end of its job's retention, after its retries.
  const late = minute(dbNow - retentionMs - 5 * 60_000);
  const old = AUTOMATION_FIRING_PRUNE_LIMIT + 5;
  await sql`
    insert into automation_firings (automation_id, scheduled_for)
    select ${automation.id}::uuid, ${minute(horizon - 60_000)}::timestamptz - n * interval '1 minute'
    from generate_series(0, ${old - 1}) as n
  `.execute(db);
  await db
    .insertInto('automation_firings')
    .values({ automation_id: automation.id, scheduled_for: late })
    .execute();
  const remaining = async () =>
    (
      await db
        .selectFrom('automation_firings')
        .select('scheduled_for')
        .where('automation_id', '=', automation.id)
        .orderBy('scheduled_for')
        .execute()
    ).map((row) => row.scheduled_for.toISOString());

  expect(await runs.pruneFirings()).toBe(AUTOMATION_FIRING_PRUNE_LIMIT);
  expect(await remaining()).toHaveLength(5 + 1);

  // The scheduled job deletes the rest and keeps what a delivery may still need.
  await jobs().send('automations.retain', {});
  await waitFor(
    async () => ((await remaining()).length === 1 ? true : undefined),
    'the retention job',
  );
  expect(await remaining()).toEqual([late.toISOString()]);

  // The latest delivery of that firing still finds its receipt.
  const job = await db.transaction().execute(async (tx) => {
    const sent = await jobs().send('automation.run', { automationId: automation.id }, { db: tx });
    await sql`update pgboss.job set created_on = ${late} where id = ${sent}`.execute(tx);
    return sent;
  });
  await waitFor(async () => {
    const { rows } = await sql<{ state: string }>`
      select state from pgboss.job where id = ${job}
    `.execute(db);
    return rows[0]?.state === 'completed' ? true : undefined;
  }, 'the late delivery');
  expect((await history(automation.id)).runs).toEqual([]);
});
