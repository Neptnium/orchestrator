// Event-triggered automations end to end inside the real server: the events
// the pull request sync, the session log and the automation runs record,
// their delivery to the automations of the project (filters, one run per
// event and automation, rate limit, loop prevention) and the prompt each run
// sends. Real Postgres, the fake GitHub, no runner unless a test needs one.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type AutomationEventKind,
  type AutomationEventTriggerInput,
  type AutomationRun,
  AutomationRunPageSchema,
  AutomationRunSchema,
  AutomationSchema,
  type CreateAutomationRequest,
  type Project,
  type RunnerCommand,
  type SessionDetail,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AutomationEventsService } from '../src/automations/automation-events.service.js';
import {
  AutomationRunsService,
  EMPTY_PROMPT_MESSAGE,
} from '../src/automations/automation-runs.service.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { EventLogService } from '../src/events/event-log.service.js';
import { JobsService } from '../src/jobs/jobs.service.js';
import { PullRequestSyncService } from '../src/pull-requests/pull-request-sync.service.js';
import type { PullRequestRow } from '../src/pull-requests/pull-request-tables.js';
import { PullRequestsService } from '../src/pull-requests/pull-requests.service.js';
import type { RunningServer } from '../src/server.js';
import { FakeGitHub, type FakePullRequest, type FakeRepository } from './fake-github.js';
import { grantTestRepository } from './repository-grant-fixtures.js';
import {
  ApiClient,
  createTestDatabase,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
} from './harness.js';

const WEB = 'https://github.example';
const REPO_URL = `${WEB}/acme/widgets`;
const WEBHOOK_SECRET = 'synthetic-webhook-secret-events';
const HOUR = 60 * 60_000;
const MINUTE = 60_000;
const PULL_REQUEST_KINDS: AutomationEventKind[] = [
  'ci.failed',
  'ci.passed',
  'pull_request.opened',
  'pull_request.review_requested',
  'pull_request.changes_requested',
  'pull_request.merged',
];

let fake: FakeGitHub;
let widgets: FakeRepository;
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let config: ReturnType<typeof testConfig>;
let server: RunningServer;
let api: ApiClient;
let db: Db;
const sandboxes = new StubSandboxProvider();
let currentTime = Date.parse('2026-01-21T01:10:00.000Z');
const now = () => new Date(currentTime);

function jobs(): JobsService {
  return server.app.get(JobsService);
}

function sync(): PullRequestSyncService {
  return server.app.get(PullRequestSyncService);
}

beforeAll(async () => {
  fake = await FakeGitHub.start({ webOrigin: WEB });
  fake.addInstallation({ account: 'acme' });
  widgets = fake.addRepository({ owner: 'acme', name: 'widgets' });
  database = await createTestDatabase();
  config = testConfig(database.url, {
    ORCH_GITHUB_APP_ID: fake.appId,
    ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem.trim().replaceAll('\n', '\\n'),
    ORCH_GITHUB_API_URL: fake.url,
    ORCH_GITHUB_HOST: 'github.example',
    ORCH_GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    ORCH_PUSH_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
  });
  server = await startTestServer(config, sandboxes, now);
  // The tests run each dispatcher pass themselves.
  sync().stop();
  db = server.app.get<Db>(DATABASE);
  api = new ApiClient(server.url);
  expect((await api.login()).status).toBe(200);
  await grantTestRepository(api);
});

beforeEach(async () => {
  // Pull requests of earlier tests stay quiet: a pass syncs only what the
  // running test made due.
  await db.updateTable('pull_requests').set({ next_sync_at: null }).execute();
});

afterAll(async () => {
  await server.close();
  await fake.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

function newProject(): Promise<Project> {
  return api.json<Project>('POST', '/api/projects', {
    name: `Events ${randomUUID().slice(0, 8)}`,
    repoUrl: REPO_URL,
  });
}

async function createAutomation(
  projectId: string,
  event: AutomationEventTriggerInput,
  patch: Partial<CreateAutomationRequest> = {},
) {
  return AutomationSchema.parse(
    await api.json(
      'POST',
      `/api/projects/${projectId}/automations`,
      {
        name: 'On events',
        prompt: 'Event {{event.kind}} ({{event.id}}).',
        event,
        agent: { driver: 'fake' },
        ...patch,
      },
      [201],
    ),
  );
}

/** Every run of an automation, newest first. */
async function runsOf(automationId: string): Promise<AutomationRun[]> {
  return AutomationRunPageSchema.parse(
    await api.json('GET', `/api/automations/${automationId}/runs?limit=50`),
  ).runs;
}

/** The runs events started, oldest first. */
async function eventRunsOf(automationId: string): Promise<AutomationRun[]> {
  return (await runsOf(automationId)).filter((run) => run.trigger === 'event').reverse();
}

async function pendingJobs(): Promise<number> {
  const { rows } = await sql<{ count: number }>`
    select count(*)::int as count from pgboss.job
    where name in ('automation.event', 'automation.launch')
      and state in ('created', 'retry', 'active')
  `.execute(db);
  return rows[0]?.count ?? 0;
}

/**
 * Waits until no event delivery or run launch is queued or running, twice
 * in a row: a launch that fails records an event, whose delivery may queue
 * another launch.
 */
async function quiesce(): Promise<void> {
  let quiet = 0;
  await waitFor(async () => {
    quiet = (await pendingJobs()) === 0 ? quiet + 1 : 0;
    if (quiet >= 2) return true;
    await sleep(100);
    return undefined;
  }, 'event deliveries and launches to settle');
}

async function createSession(projectId: string, name: string): Promise<SessionDetail> {
  return api.json<SessionDetail>('POST', '/api/sessions', { name, projectId });
}

function rowOf(sessionId: string): Promise<PullRequestRow | undefined> {
  return db
    .selectFrom('pull_requests')
    .selectAll()
    .where('session_id', '=', sessionId)
    .executeTakeFirst();
}

async function settle(sessionId: string): Promise<void> {
  await waitFor(
    async () => ((await jobs().hasPending(db, 'pull_request.sync', sessionId)) ? undefined : true),
    'the sync job to end',
  );
}

/** Runs one sync of a session's pull request through the dispatcher and its job. */
async function syncNow(sessionId: string): Promise<void> {
  await settle(sessionId);
  const before = await rowOf(sessionId);
  if (before !== undefined) {
    await server.app.get(PullRequestsService).requestSync(db, [sessionId]);
  }
  await sync().tick();
  await waitFor(async () => {
    const row = await rowOf(sessionId);
    if (row === undefined) return undefined;
    const reference = before?.updated_at ?? row.created_at;
    return row.updated_at.getTime() === reference.getTime() ? undefined : row;
  }, 'the sync to store its result');
  await settle(sessionId);
}

function openPull(branch: string, draft = false): FakePullRequest {
  fake.addBranch(widgets, branch);
  return fake.addPullRequest(widgets, { head: branch, draft, title: `Work on ${branch}` });
}

function merge(pull: FakePullRequest): void {
  pull.state = 'closed';
  pull.merged = true;
  pull.closedAt = new Date(fake.now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  pull.mergedAt = pull.closedAt;
}

/** Delivers a signed webhook, as GitHub does (and does again on a redelivery). */
async function deliver(event: string, payload: unknown, deliveryId: string): Promise<void> {
  const body = JSON.stringify(payload);
  const response = await fetch(`${server.url}/api/webhooks/github`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': deliveryId,
      'x-hub-signature-256': `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')}`,
    },
    body,
  });
  expect(response.status).toBe(202);
}

/** Makes a schedule automation whose runs always fail: its agent cannot run. */
async function failingSource(projectId: string, name = 'Failing source') {
  const source = AutomationSchema.parse(
    await api.json(
      'POST',
      `/api/projects/${projectId}/automations`,
      {
        name,
        prompt: 'Fail.',
        schedule: { cron: '0 6 * * *', timeZone: 'UTC' },
        agent: { driver: 'fake' },
        enabled: false,
      },
      [201],
    ),
  );
  await unavailableAgent(source.id);
  return source;
}

async function unavailableAgent(automationId: string): Promise<void> {
  await db
    .updateTable('automations')
    .set({ agent: JSON.stringify({ driver: 'claude-code' }) })
    .where('id', '=', automationId)
    .execute();
}

async function manual(automationId: string): Promise<AutomationRun> {
  return AutomationRunSchema.parse(
    await api.json('POST', `/api/automations/${automationId}/run`, undefined, [201]),
  );
}

/** Writes the end of a session, as its stop job does. */
async function stopSession(sessionId: string): Promise<void> {
  await db.transaction().execute(async (tx) => {
    await server.app.get(EventLogService).appendServerEvent(tx, sessionId, {
      type: 'session.stopped',
      payload: { reason: 'user' },
    });
  });
}

async function promptOf(run: AutomationRun): Promise<string> {
  const sessionId = run.sessionId ?? '';
  const row = await db
    .selectFrom('runner_commands')
    .select('command')
    .where('session_id', '=', sessionId)
    .where('kind', '=', 'session.prompt')
    .executeTakeFirstOrThrow();
  return (row.command as Extract<RunnerCommand, { kind: 'session.prompt' }>).text;
}

describe('event triggers', () => {
  it('are created, switched to a schedule and back, and validated', async () => {
    const { id } = await newProject();
    const automation = await createAutomation(id, { events: ['pull_request.merged'] });
    expect(automation).toMatchObject({
      schedule: null,
      event: {
        events: ['pull_request.merged'],
        branchPattern: null,
        providers: [],
        maxRunsPerHour: 4,
      },
      nextRunAt: null,
    });
    const scheduled = (await jobs().automationSchedules()).map((row) => row.key);
    expect(scheduled).not.toContain(automation.id);

    const schedule = { cron: '0 6 * * *', timeZone: 'UTC' };
    const switched = AutomationSchema.parse(
      await api.json('PATCH', `/api/automations/${automation.id}`, { schedule }),
    );
    expect(switched).toMatchObject({ schedule, event: null });
    expect(switched.nextRunAt).not.toBeNull();
    expect((await jobs().automationSchedules()).map((row) => row.key)).toContain(automation.id);
    const back = AutomationSchema.parse(
      await api.json('PATCH', `/api/automations/${automation.id}`, {
        event: { events: ['ci.failed'], branchPattern: 'orch/**', providers: ['github'] },
      }),
    );
    expect(back).toMatchObject({
      schedule: null,
      event: { events: ['ci.failed'], branchPattern: 'orch/**', providers: ['github'] },
      nextRunAt: null,
    });
    expect((await jobs().automationSchedules()).map((row) => row.key)).not.toContain(automation.id);

    const base = { name: 'Bad', prompt: 'Bad', agent: { driver: 'fake' } };
    for (const body of [
      base,
      { ...base, schedule, event: { events: ['ci.failed'] } },
      { ...base, event: { events: [] } },
      { ...base, event: { events: ['ci.failed'], maxRunsPerHour: 21 } },
      { ...base, event: { events: ['ci.failed'], branchPattern: 'a b' } },
    ]) {
      expect((await api.request('POST', `/api/projects/${id}/automations`, body)).status).toBe(400);
    }
    expect(
      (
        await api.request('PATCH', `/api/automations/${automation.id}`, {
          schedule,
          event: { events: ['ci.failed'] },
        })
      ).status,
    ).toBe(400);

    // Run now: the prompt as written, without an event to fill it in.
    const run = await manual(automation.id);
    expect(run).toMatchObject({ trigger: 'manual', event: null });
    const running = await waitFor(
      async () => (await runsOf(automation.id)).find((r) => r.id === run.id && r.sessionId),
      'the manual run to start',
    );
    expect(await promptOf(running)).toBe('Event {{event.kind}} ({{event.id}}).');
  });

  it('fire each pull request event once, with its details in the prompt', async () => {
    const project = await newProject();
    const automation = await createAutomation(
      project.id,
      { events: PULL_REQUEST_KINDS, maxRunsPerHour: 20 },
      {
        prompt:
          'Event {{event.kind}} on {{ pullRequest.url }} ({{event.branch}}, {{event.provider}}): ' +
          'checks {{checks.failing}}; reviewer {{review.author}}.',
      },
    );
    const session = await createSession(project.id, 'pull-events');
    const branch = session.branch ?? '';
    const pull = openPull(branch, true);
    const url = `${WEB}/acme/widgets/pull/${String(pull.number)}`;

    await syncNow(session.id);
    await quiesce();
    expect((await eventRunsOf(automation.id)).map((run) => run.event?.kind)).toEqual([
      'pull_request.opened',
    ]);

    pull.draft = false;
    await syncNow(session.id);
    fake.addCheckRun(widgets, pull.head.sha, { name: 'lint', conclusion: 'success' });
    const build = fake.addCheckRun(widgets, pull.head.sha, {
      name: 'build',
      status: 'in_progress',
    });
    await syncNow(session.id);
    await quiesce();
    expect((await eventRunsOf(automation.id)).map((run) => run.event?.kind)).toEqual([
      'pull_request.opened',
      'pull_request.review_requested',
    ]);

    build.status = 'completed';
    build.conclusion = 'failure';
    await syncNow(session.id);
    // A resync and a redelivered webhook read the same state: no new event.
    await syncNow(session.id);
    const delivery = randomUUID();
    const checkRun = {
      action: 'completed',
      check_run: { head_sha: pull.head.sha, name: 'build', pull_requests: [] },
      repository: { name: 'widgets', owner: { login: 'acme' } },
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = (await rowOf(session.id))?.updated_at.getTime();
      await deliver('check_run', checkRun, delivery);
      await waitFor(
        async () => ((await rowOf(session.id))?.updated_at.getTime() === before ? undefined : true),
        'the sync the delivery asked for',
      );
      await settle(session.id);
    }
    await quiesce();
    const afterFailure = await eventRunsOf(automation.id);
    expect(afterFailure.map((run) => run.event?.kind)).toEqual([
      'pull_request.opened',
      'pull_request.review_requested',
      'ci.failed',
    ]);

    build.conclusion = 'success';
    await syncNow(session.id);
    // A rerun on the same head commit fails again: another occurrence.
    fake.addCheckRun(widgets, pull.head.sha, { name: 'build', conclusion: 'failure' });
    await syncNow(session.id);
    await syncNow(session.id);
    // And again, finished before the next reading: failing then, failing now.
    fake.addCheckRun(widgets, pull.head.sha, { name: 'build', conclusion: 'failure' });
    await syncNow(session.id);
    await syncNow(session.id);
    fake.addReview(pull, { user: 'reviewer', state: 'CHANGES_REQUESTED', body: 'Please fix' });
    await syncNow(session.id);
    merge(pull);
    await syncNow(session.id);
    await syncNow(session.id);
    await quiesce();

    const runs = await eventRunsOf(automation.id);
    expect(runs.map((run) => run.event?.kind)).toEqual([
      'pull_request.opened',
      'pull_request.review_requested',
      'ci.failed',
      'ci.passed',
      'ci.failed',
      'ci.failed',
      'pull_request.changes_requested',
      'pull_request.merged',
    ]);
    for (const run of runs) {
      expect(run.event).toMatchObject({
        provider: 'github',
        branch,
        session: { id: session.id },
        pullRequest: { number: pull.number, url },
      });
      expect(run.scheduledFor).toBe(run.event?.occurredAt);
    }
    const failed = runs[2];
    expect(failed?.event).toMatchObject({ failingChecks: ['build'] });
    expect(runs[6]?.event?.review).toMatchObject({ author: 'reviewer' });
    expect(new Set(runs.map((run) => run.event?.id)).size).toBe(runs.length);

    const started = await waitFor(async () => {
      const run = (await runsOf(automation.id)).find((r) => r.id === failed?.id);
      return run?.sessionId == null ? undefined : run;
    }, 'the ci.failed run to start');
    expect(await promptOf(started)).toBe(
      `Event ci.failed on ${url} (${branch}, github): checks build; reviewer .`,
    );
  });

  it('fire no CI event while a check source cannot be read', async () => {
    // Check runs readable, commit statuses not: the failing status is unseen.
    const limited = fake.addInstallation({
      account: 'nostatus',
      permissions: { metadata: 'read', contents: 'write', pull_requests: 'write', checks: 'read' },
    });
    const repository = fake.addRepository({ owner: 'nostatus', name: 'tool' });
    expect(limited.repositoryIds.has(repository.id)).toBe(true);
    const project = await api.json<Project>('POST', '/api/projects', {
      name: `No statuses ${randomUUID().slice(0, 8)}`,
      repoUrl: `${WEB}/nostatus/tool`,
    });
    const automation = await createAutomation(project.id, {
      events: ['ci.passed', 'ci.failed', 'pull_request.opened'],
    });
    const session = await createSession(project.id, 'no-statuses');
    fake.addBranch(repository, session.branch ?? '');
    const pull = fake.addPullRequest(repository, { head: session.branch ?? '' });
    fake.addCheckRun(repository, pull.head.sha, { name: 'build', conclusion: 'success' });
    fake.addStatus(repository, pull.head.sha, { context: 'ci/deploy', state: 'failure' });
    await syncNow(session.id);
    await syncNow(session.id);
    await quiesce();
    expect((await rowOf(session.id))?.etags.parts).toMatchObject({ statuses: 'unreadable' });
    expect((await eventRunsOf(automation.id)).map((run) => run.event?.kind)).toEqual([
      'pull_request.opened',
    ]);
  });

  it('pass the branch, provider and project filters', async () => {
    const project = await newProject();
    const other = await newProject();
    const kind = { events: ['pull_request.opened' as const] };
    const anyBranch = await createAutomation(project.id, kind, { name: 'Any' });
    const matching = await createAutomation(project.id, { ...kind, branchPattern: '**/root' });
    const release = await createAutomation(project.id, { ...kind, branchPattern: 'release/*' });
    const github = await createAutomation(project.id, { ...kind, providers: ['github'] });
    const gitlab = await createAutomation(project.id, { ...kind, providers: ['gitlab'] });
    const elsewhere = await createAutomation(other.id, kind);
    const disabled = await createAutomation(project.id, kind, { enabled: false });
    const otherKind = await createAutomation(project.id, { events: ['pull_request.merged'] });

    const session = await createSession(project.id, 'filters');
    openPull(session.branch ?? '');
    await syncNow(session.id);
    await quiesce();

    const counts = async (id: string) => (await eventRunsOf(id)).length;
    expect(await counts(anyBranch.id)).toBe(1);
    expect(await counts(matching.id)).toBe(1);
    expect(await counts(release.id)).toBe(0);
    expect(await counts(github.id)).toBe(1);
    expect(await counts(gitlab.id)).toBe(0);
    expect(await counts(elsewhere.id)).toBe(0);
    expect(await counts(disabled.id)).toBe(0);
    expect(await counts(otherKind.id)).toBe(0);
  });

  it('fire in each project that follows the pull request', async () => {
    // Two projects on one repository, a session of each on the same branch:
    // the pull request's events are each project's.
    const projects = [await newProject(), await newProject()];
    const automations = await Promise.all(
      projects.map((project) => createAutomation(project.id, { events: ['pull_request.opened'] })),
    );
    const sessions = await Promise.all(
      projects.map((project) => createSession(project.id, 'shared-branch')),
    );
    expect(sessions[0]?.branch).toBe(sessions[1]?.branch);
    openPull(sessions[0]?.branch ?? '');
    for (const session of sessions) await syncNow(session.id);
    await quiesce();
    for (const automation of automations) {
      const runs = await eventRunsOf(automation.id);
      expect(runs.map((run) => run.event?.kind)).toEqual(['pull_request.opened']);
    }
    const ids = await Promise.all(
      automations.map(async (automation) => (await eventRunsOf(automation.id))[0]?.event?.id),
    );
    expect(ids[0]).toBe(ids[1]);
  });

  it('fire session.finished and session.failed once per session', async () => {
    const project = await newProject();
    const automation = await createAutomation(project.id, {
      events: ['session.finished', 'session.failed'],
    });
    const stopped = await createSession(project.id, 'stops');
    const failed = await createSession(project.id, 'fails');
    const eventLog = server.app.get(EventLogService);
    await db.transaction().execute(async (tx) => {
      await eventLog.appendServerEvent(tx, stopped.id, {
        type: 'session.stopped',
        payload: { reason: 'user' },
      });
      await eventLog.appendServerEvent(tx, failed.id, {
        type: 'session.failed',
        payload: { reason: 'provision_failed', message: 'No image' },
      });
    });
    // A terminal session takes no other event, and recording its end again does nothing.
    const session = await db
      .selectFrom('sessions')
      .selectAll()
      .where('id', '=', stopped.id)
      .executeTakeFirstOrThrow();
    await db.transaction().execute(async (tx) => {
      await server.app.get(AutomationEventsService).recordSessionEnd(tx, session, 'stopped');
    });
    await quiesce();

    const runs = await eventRunsOf(automation.id);
    expect(
      runs.map((run) => [run.event?.kind, run.event?.session?.id, run.event?.branch]).sort(),
    ).toEqual(
      [
        ['session.failed', failed.id, failed.branch],
        ['session.finished', stopped.id, stopped.branch],
      ].sort(),
    );
  });

  it('fail a run whose prompt the event leaves empty, before creating a session', async () => {
    const project = await newProject();
    const automation = await createAutomation(
      project.id,
      { events: ['session.finished'] },
      { prompt: '{{ pullRequest.url }}' },
    );
    const session = await createSession(project.id, 'no-pull-request');
    await stopSession(session.id);
    await quiesce();
    expect(await eventRunsOf(automation.id)).toEqual([
      expect.objectContaining({
        status: 'failed',
        reason: 'session_not_created',
        message: EMPTY_PROMPT_MESSAGE,
        sessionId: null,
      }),
    ]);
  });

  it('never run an event beside an active manual run, but beside other event runs', async () => {
    const project = await newProject();
    const automation = await createAutomation(project.id, {
      events: ['session.finished'],
      maxRunsPerHour: 20,
    });
    const run = await manual(automation.id);
    await waitFor(async () => {
      const found = (await runsOf(automation.id)).find((r) => r.id === run.id);
      return found?.status === 'running' ? true : undefined;
    }, 'the manual run to start');
    await stopSession((await createSession(project.id, 'during-manual')).id);
    await quiesce();
    expect(await eventRunsOf(automation.id)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'previous_run_active' }),
    ]);
  });

  it('offer an event only to the automations that listened when it was recorded', async () => {
    const project = await newProject();
    const listening = await createAutomation(project.id, { events: ['session.finished'] });
    const session = await createSession(project.id, 'before-creation');
    const later = randomUUID();
    const owner = await api.json<{ id: string }>('GET', '/api/auth/me');
    await db.transaction().execute(async (tx) => {
      await server.app.get(EventLogService).appendServerEvent(tx, session.id, {
        type: 'session.stopped',
        payload: { reason: 'user' },
      });
      // Created after the event, before its delivery could run.
      await tx
        .insertInto('automations')
        .values({
          id: later,
          project_id: project.id,
          created_by: owner.id,
          name: 'Created later',
          prompt: 'Too late',
          cron: null,
          time_zone: null,
          event_trigger: JSON.stringify({
            events: ['session.finished'],
            branchPattern: null,
            providers: [],
            maxRunsPerHour: 4,
          }),
          agent: JSON.stringify({ driver: 'fake' }),
          enabled: true,
        })
        .execute();
    });
    await quiesce();
    expect(await eventRunsOf(listening.id)).toHaveLength(1);
    expect(await runsOf(later)).toEqual([]);
  });

  it('rest while their project is archived, as schedules do', async () => {
    const project = await newProject();
    const automation = await createAutomation(project.id, { events: ['session.finished'] });
    const session = await createSession(project.id, 'archived');
    await api.json('PATCH', `/api/projects/${project.id}`, { archived: true });
    await db.transaction().execute(async (tx) => {
      await server.app.get(EventLogService).appendServerEvent(tx, session.id, {
        type: 'session.stopped',
        payload: { reason: 'user' },
      });
    });
    await quiesce();
    expect(await runsOf(automation.id)).toEqual([]);
    const events = await db
      .selectFrom('automation_events')
      .select('id')
      .where('project_id', '=', project.id)
      .execute();
    expect(events).toEqual([]);
  });

  it('start an automation once per event, whatever delivers it again', async () => {
    const project = await newProject();
    const automation = await createAutomation(project.id, { events: ['session.finished'] });
    const session = await createSession(project.id, 'redelivered');
    await db.transaction().execute(async (tx) => {
      await server.app.get(EventLogService).appendServerEvent(tx, session.id, {
        type: 'session.stopped',
        payload: { reason: 'user' },
      });
    });
    await quiesce();
    const [run] = await eventRunsOf(automation.id);
    const eventId = run?.event?.id ?? '';
    expect(eventId).toBe(`session.finished:${session.id}`);

    // The delivery job again, twice at once.
    await jobs().send('automation.event', { projectId: project.id, eventId });
    await jobs().send('automation.event', { projectId: project.id, eventId });
    await quiesce();
    expect(await eventRunsOf(automation.id)).toHaveLength(1);
    const receipts = await db
      .selectFrom('automation_event_deliveries')
      .selectAll()
      .where('event_id', '=', eventId)
      .execute();
    expect(receipts).toHaveLength(1);
  });

  it('skip the events over the rate limit, counted over the last hour', async () => {
    const project = await newProject();
    const source = await failingSource(project.id);
    const limited = await createAutomation(project.id, {
      events: ['automation.run_failed'],
      maxRunsPerHour: 2,
    });
    const start = currentTime;
    for (const offset of [0, 15, 30, 61]) {
      currentTime = start + offset * MINUTE;
      await manual(source.id);
      await quiesce();
    }
    const runs = await eventRunsOf(limited.id);
    expect(runs.map((run) => run.reason)).toEqual([null, null, 'rate_limited', null]);
    expect(runs[2]).toMatchObject({ status: 'skipped', sessionId: null });
    expect(runs.map((run) => run.event?.failedRun?.automationId)).toEqual(
      Array.from({ length: 4 }, () => source.id),
    );
    expect(runs[0]?.event?.failedRun).toMatchObject({
      name: 'Failing source',
      reason: 'session_not_created',
    });
    currentTime = start + 2 * HOUR;
  });

  it('never start an automation from an event its own runs led to', async () => {
    const project = await newProject();
    const source = await failingSource(project.id);
    // Two automations whose runs fail, each listening to failed runs: each
    // one gets the source's failure and the other's, never its own.
    const first = await createAutomation(
      project.id,
      { events: ['automation.run_failed'], maxRunsPerHour: 20 },
      { name: 'First' },
    );
    const second = await createAutomation(
      project.id,
      { events: ['automation.run_failed'], maxRunsPerHour: 20 },
      { name: 'Second' },
    );
    await unavailableAgent(first.id);
    await unavailableAgent(second.id);
    await manual(source.id);
    await quiesce();
    await sleep(500);
    await quiesce();
    const origins = async (id: string) =>
      (await eventRunsOf(id)).map((run) => run.event?.failedRun?.name).sort();
    expect(await origins(first.id)).toEqual(['Failing source', 'Second']);
    expect(await origins(second.id)).toEqual(['Failing source', 'First']);

    // The pull request of the session a run created: another automation gets
    // its events, the automation that created it does not.
    const creator = await createAutomation(project.id, { events: ['pull_request.opened'] });
    const watcher = await createAutomation(project.id, { events: ['pull_request.opened'] });
    const run = await manual(creator.id);
    const started = await waitFor(async () => {
      const found = (await runsOf(creator.id)).find((r) => r.id === run.id);
      return found?.sessionId == null ? undefined : found;
    }, 'the creator run to start');
    const created = await api.json<SessionDetail>(
      'GET',
      `/api/sessions/${started.sessionId ?? ''}`,
    );
    openPull(created.branch ?? '');
    await syncNow(created.id);
    await quiesce();
    expect(await eventRunsOf(creator.id)).toEqual([]);
    expect((await eventRunsOf(watcher.id)).map((r) => r.event?.session?.id)).toEqual([created.id]);
  });

  // Last: it stops the run tracker, so a deletion is the first to read the run.
  it('record the failure of a run whose session is deleted before the tracker reads it', async () => {
    const project = await newProject();
    const source = AutomationSchema.parse(
      await api.json(
        'POST',
        `/api/projects/${project.id}/automations`,
        {
          name: 'Deleted session',
          prompt: 'Work.',
          schedule: { cron: '0 6 * * *', timeZone: 'UTC' },
          agent: { driver: 'fake' },
          enabled: false,
        },
        [201],
      ),
    );
    const listener = await createAutomation(project.id, { events: ['automation.run_failed'] });
    const run = await manual(source.id);
    const running = await waitFor(async () => {
      const found = (await runsOf(source.id)).find((r) => r.id === run.id);
      return found?.status === 'running' ? found : undefined;
    }, 'the run to start');
    await server.app.get(AutomationRunsService).stop();
    const sessionId = running.sessionId ?? '';
    await db.transaction().execute(async (tx) => {
      await server.app.get(EventLogService).appendServerEvent(tx, sessionId, {
        type: 'session.failed',
        payload: { reason: 'provision_failed', message: 'No image' },
      });
    });
    expect((await api.request('DELETE', `/api/sessions/${sessionId}`)).status).toBe(204);
    await quiesce();
    expect((await runsOf(source.id)).find((r) => r.id === run.id)).toMatchObject({
      status: 'failed',
      reason: 'session_failed',
    });
    const started = await eventRunsOf(listener.id);
    expect(started.map((r) => r.event?.failedRun)).toEqual([
      expect.objectContaining({ runId: run.id, reason: 'session_failed' }),
    ]);
  });
});
