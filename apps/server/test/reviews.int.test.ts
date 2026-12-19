import { randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  DEFAULT_WORKER_AUTOMATION,
  type EventBody,
  MAX_PROMPT_LENGTH,
  MAX_SESSION_REVIEW_RUNS,
  type Project,
  type ReviewComment,
  ReviewApiErrorSchema,
  type ReviewErrorCode,
  type ReviewRun,
  ReviewRunSchema,
  SANDBOX_WAKE_ATTEMPT_ENV,
  SESSION_AUTOMATION_OFF,
  type SessionDetail,
  SessionReviewsSchema,
  type SessionSummary,
  reviewStateOf,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { JsonLogger } from '../src/common/logger.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { EventLogService } from '../src/events/event-log.service.js';
import { type JobPayloads, JobsService } from '../src/jobs/jobs.service.js';
import type {
  ReviewInputs,
  ReviewPullRequest,
  ReviewPullRequestChange,
} from '../src/reviews/review-inputs.js';
import { SUBMIT_REVIEW_TOOL } from '../src/reviews/review-prompts.js';
import { ReviewsService } from '../src/reviews/reviews.service.js';
import { startServer, type RunningServer } from '../src/server.js';
import { exhaustProjectBudget } from './budget-fixtures.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  SseReader,
  StubSandboxProvider,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';
import {
  notificationObserver,
  notificationsFor,
  subscribeToTestPush,
} from './notification-fixtures.js';
import { startHandoffContinuation } from './settings-harness.js';

const HEAD = 'a'.repeat(40);
const NEW_HEAD = 'b'.repeat(40);
const REPO = 'https://example.test/team/repo.git';
const PR: ReviewPullRequest = {
  number: 12,
  title: 'Update the parser',
  headCommit: HEAD,
  state: 'open',
  draft: false,
};
const BLOCKING: ReviewComment = {
  path: 'src/parser.ts',
  line: 12,
  severity: 'blocking',
  body: 'Handle the empty input.',
};
const provider = new StubSandboxProvider();
const snapshots = new Map<string, ReviewPullRequest>();
const inputs: ReviewInputs = {
  pullRequests: { find: (_db, sessionId) => Promise.resolve(snapshots.get(sessionId) ?? null) },
};
const runners = new Set<FakeRunner>();
const streams = new Set<SseReader>();
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let config: ReturnType<typeof testConfig>;
let server: RunningServer;
let api: ApiClient;
let project: Project;

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url, {
    ORCH_PUSH_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
  });
  server = await startServer(config, provider, new JsonLogger(config.logLevel), inputs);
  api = new ApiClient(server.url);
  expect((await api.login()).status).toBe(200);
  project = await api.json<Project>('POST', '/api/projects', { name: 'Reviews', repoUrl: REPO });
});

afterEach(async () => {
  await Promise.all([...streams].map((stream) => stream.close()));
  await Promise.all([...runners].map((runner) => runner.close()));
  streams.clear();
  runners.clear();
  await db().deleteFrom('driver_model_catalogs').execute();
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

function db(): Db {
  return server.app.get<Db>(DATABASE);
}

function service(): ReviewsService {
  return server.app.get(ReviewsService);
}

async function newWorker(pr: ReviewPullRequest | null = PR): Promise<SessionDetail> {
  const worker = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'Review worker',
    projectId: project.id,
  });
  if (pr !== null) snapshots.set(worker.id, pr);
  return worker;
}

function requestPath(sessionId: string): string {
  return `/api/sessions/${sessionId}/reviews`;
}

function runPath(run: ReviewRun, operation = ''): string {
  return `/api/reviews/${run.id}${operation}`;
}

async function request(worker: SessionDetail, options: unknown = {}): Promise<ReviewRun> {
  return ReviewRunSchema.parse(await api.json('POST', requestPath(worker.id), options, [201]));
}

async function history(sessionId: string): Promise<ReviewRun[]> {
  return SessionReviewsSchema.parse(await api.json('GET', requestPath(sessionId))).runs;
}

async function status(run: ReviewRun, expected: ReviewRun['status']): Promise<ReviewRun> {
  return waitFor(async () => {
    const current = (await history(run.sessionId)).find(({ id }) => id === run.id);
    return current?.status === expected ? current : undefined;
  }, `review ${expected}`);
}

async function expectConflict(response: Promise<Response>, code: ReviewErrorCode): Promise<void> {
  const result = await response;
  expect(result.status).toBe(409);
  expect(ReviewApiErrorSchema.parse(await result.json())).toMatchObject({ statusCode: 409, code });
}

async function connect(
  sessionId: string,
  capabilities: string[],
  lastSeq?: number,
): Promise<FakeRunner> {
  await waitForSandboxStart(api, sessionId);
  const session = await api.json<SessionDetail>('GET', `/api/sessions/${sessionId}`);
  const runner = new FakeRunner(
    server.url,
    session.sandboxId!,
    provider.tokenOf(session.sandboxId!),
  );
  runners.add(runner);
  await runner.connect(lastSeq === undefined ? [] : [{ sessionId, lastSeq }], capabilities);
  return runner;
}

async function ready(sessionId: string, capabilities: string[] = ['reviews']): Promise<FakeRunner> {
  const runner = await connect(sessionId, capabilities);
  const attach = await runner.nextCommand('session.attach');
  expect(attach).toMatchObject({ sessionId, nextSeq: 2 });
  await runner.emit(sessionId, 2, [
    {
      type: 'session.ready',
      payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
    },
  ]);
  return runner;
}

function submit(
  reviewId: string,
  verdict: 'approved' | 'changes_requested' = 'changes_requested',
  comments = verdict === 'approved' ? [] : [BLOCKING],
  summary = 'One fix is needed.',
): EventBody {
  return {
    type: 'review.submitted',
    payload: { reviewId, turnId: 'review', verdict, summary, comments },
  };
}

function endTurn(turnId = 'review'): EventBody {
  return { type: 'turn.completed', payload: { turnId, stopReason: 'end_turn', usage: null } };
}

async function begin(run: ReviewRun): Promise<FakeRunner> {
  const reviewerId = run.reviewerSessionId!;
  const runner = await ready(reviewerId);
  const command = await runner.nextCommand('session.prompt');
  expect(command.source).toEqual({
    kind: 'review_request',
    reviewId: run.id,
    pullRequestNumber: run.pullRequestNumber,
    headCommit: run.headCommit,
  });
  expect(command.text).toContain(run.headCommit);
  expect(command.text).toContain(SUBMIT_REVIEW_TOOL);
  await runner.emit(reviewerId, 3, [
    {
      type: 'turn.started',
      payload: { turnId: 'review', commandId: command.commandId },
    },
  ]);
  expect((await status(run, 'running')).startedAt).not.toBeNull();
  return runner;
}

async function finish(run: ReviewRun, result = submit(run.id)): Promise<ReviewRun> {
  const runner = await begin(run);
  await runner.emit(run.reviewerSessionId!, 4, [result, endTurn()]);
  return status(run, 'completed');
}

/**
 * Defers the cleanup job of a session being stopped, so that only the
 * reconciler and the runner's own events can end its review run: the forced
 * stop after the detach deadline would fail the run through the event
 * projection first.
 *
 * @param sessionId - Session whose `sandbox.stop` job waits two minutes.
 * @returns The spy, to restore.
 */
function deferCleanup(sessionId: string) {
  const jobs = server.app.get(JobsService);
  const send = jobs.send.bind(jobs);
  return vi.spyOn(jobs, 'send').mockImplementation((name, data, options) => {
    const stop = name === 'sandbox.stop' ? (data as JobPayloads['sandbox.stop']) : null;
    return stop?.sessionId === sessionId
      ? send('sandbox.stop', stop, { ...options, startAfter: 120 })
      : send(name, data, options);
  });
}

/**
 * Runs the reconciler's recovery of one review run now and waits until its
 * job has completed.
 *
 * @param run - Review run to recover.
 */
async function recoverNow(run: ReviewRun): Promise<void> {
  const id = await server.app
    .get(JobsService)
    .send('reviews.reconcile', { stage: 'recover', runId: run.id });
  expect(id).not.toBeNull();
  await waitFor(async () => {
    const { rows } = await sql<{
      state: string;
    }>`select state from pgboss.job where id = ${id}`.execute(db());
    return rows[0]?.state === 'completed' ? rows[0] : undefined;
  }, 'review recovery');
}

/**
 * Makes the provider fail to stop a session's sandbox until allowed, like a
 * Docker error: cleanup then leaves the sandbox `stopping` and retries.
 *
 * @param sessionId - Session whose sandbox cannot be stopped.
 * @returns Waits for a failed attempt, allows stopping, restores the provider.
 */
function failStops(sessionId: string) {
  let allowed = false;
  const stop = provider.stop.bind(provider);
  const spy = vi.spyOn(provider, 'stop').mockImplementation(async (sandboxId) => {
    const session = await db()
      .selectFrom('sessions')
      .select('id')
      .where('sandbox_id', '=', sandboxId)
      .where('id', '=', sessionId)
      .executeTakeFirst();
    if (session !== undefined && !allowed) throw new Error('Docker is unavailable');
    return stop(sandboxId);
  });
  return {
    failed: () =>
      waitFor(
        async () => {
          const sandbox = await db()
            .selectFrom('sandboxes')
            .innerJoin('sessions', 'sessions.sandbox_id', 'sandboxes.id')
            .select('sandboxes.status')
            .where('sessions.id', '=', sessionId)
            .executeTakeFirst();
          return sandbox?.status === 'stopping' ? sandbox : undefined;
        },
        'failed forced stop',
        20_000,
      ),
    allow: () => {
      allowed = true;
    },
    restore: () => {
      spy.mockRestore();
    },
  };
}

/**
 * Waits until a session has stopped.
 *
 * @param sessionId - Session.
 * @returns The stopped session.
 */
function stoppedSession(sessionId: string): Promise<SessionDetail> {
  return waitFor(
    async () => {
      const session = await api.json<SessionDetail>('GET', `/api/sessions/${sessionId}`);
      return session.status === 'stopped' ? session : undefined;
    },
    'stopped session',
    30_000,
  );
}

async function restart(): Promise<void> {
  const port = Number(new URL(server.url).port);
  await server.close();
  server = await startServer(
    { ...config, listenPort: port },
    provider,
    new JsonLogger(config.logLevel),
    inputs,
  );
}

async function signalPullRequest(
  sessionId: string,
  change: ReviewPullRequestChange,
): Promise<void> {
  const notify = await db()
    .transaction()
    .execute((tx) => service().applyPullRequestChange(tx, sessionId, change));
  notify?.();
}

async function notifyCount(run: ReviewRun): Promise<number> {
  const rows = await db()
    .selectFrom('notifications')
    .select('id')
    .where('type', '=', 'review_completed')
    .where('dedupe_key', '=', run.id)
    .execute();
  return rows.length;
}

it('stores and patches all four automation toggles without overwriting omitted ones', async () => {
  const worker = await newWorker(null);
  const path = `/api/sessions/${worker.id}`;
  expect(worker.automation).toEqual(DEFAULT_WORKER_AUTOMATION);

  const automation = {
    fixCiFailures: false,
    fixReviewComments: false,
    archiveOnMerge: true,
    autoReview: true,
  };
  expect((await api.json<SessionDetail>('PATCH', path, { automation })).automation).toEqual(
    automation,
  );
  await Promise.all([
    api.json<SessionDetail>('PATCH', path, { automation: { fixCiFailures: true } }),
    api.json<SessionDetail>('PATCH', path, { automation: { autoReview: false } }),
  ]);
  const expected = { ...automation, fixCiFailures: true, autoReview: false };
  const row = await db()
    .selectFrom('sessions')
    .select('automation')
    .where('id', '=', worker.id)
    .executeTakeFirstOrThrow();
  expect(row.automation).toEqual(expected);
  expect((await api.json<SessionDetail>('GET', path)).automation).toEqual(expected);
  const list = await api.json<SessionSummary[]>('GET', `/api/sessions?projectId=${project.id}`);
  expect(list.find(({ id }) => id === worker.id)?.automation).toEqual(expected);
});

it('uses the request decision table, the project repository, and the active-run database fence', async () => {
  const worker = await newWorker(null);
  expect(worker.automation).toMatchObject({ fixReviewComments: true, autoReview: false });
  await expectConflict(api.request('POST', requestPath(worker.id), {}), 'no_pull_request');
  for (const state of ['closed', 'merged'] as const) {
    snapshots.set(worker.id, { ...PR, state });
    await expectConflict(api.request('POST', requestPath(worker.id), {}), 'pull_request_closed');
  }
  snapshots.set(worker.id, { ...PR, draft: true });
  const first = await request(worker, {
    rerun: true,
    agent: { driver: 'fake', model: 'test-model', effort: 'high' },
  });
  expect(first).toMatchObject({
    trigger: 'manual',
    status: 'requested',
    pullRequestTitle: PR.title,
    agent: { driver: 'fake', model: 'test-model', effort: 'high' },
  });
  const reviewer = await api.json<SessionDetail>(
    'GET',
    `/api/sessions/${first.reviewerSessionId!}`,
  );
  expect(reviewer).toMatchObject({
    role: 'reviewer',
    parentSessionId: worker.id,
    projectId: project.id,
    branch: null,
    repoUrl: REPO,
    model: 'test-model',
    effort: 'high',
  });
  expect(reviewer.automation).toEqual(SESSION_AUTOMATION_OFF);
  expect(await history(reviewer.id)).toEqual([first]);
  await expectConflict(api.request('POST', requestPath(reviewer.id), {}), 'no_pull_request');
  await expectConflict(
    api.request('POST', requestPath(worker.id), { rerun: true }),
    'review_in_progress',
  );
  await expectConflict(api.request('PATCH', runPath(first), { archived: true }), 'not_finished');
  await expectConflict(api.request('POST', runPath(first, '/deliver')), 'not_completed');
  await expect(
    sql`
    insert into review_runs (id, session_id, pull_request_number, pull_request_title, head_commit, agent, trigger, status)
    select ${randomUUID()}, session_id, pull_request_number, pull_request_title, head_commit, agent, trigger, 'running'
    from review_runs where id = ${first.id}
  `.execute(db()),
  ).rejects.toMatchObject({ code: '23505', constraint: 'review_runs_one_active_worker_idx' });

  const runner = await begin(first);
  snapshots.set(worker.id, { ...PR, headCommit: NEW_HEAD });
  await expectConflict(
    api.request('POST', requestPath(worker.id), { rerun: true }),
    'review_in_progress',
  );
  snapshots.set(worker.id, PR);
  await runner.emit(reviewer.id, 4, [submit(first.id, 'approved'), endTurn()]);
  const completed = await status(first, 'completed');
  expect(completed.delivery).toBeNull();
  expect(
    await waitFor(
      async () => ((await notifyCount(first)) === 1 ? true : undefined),
      'review notice',
    ),
  ).toBe(true);
  await expectConflict(api.request('POST', runPath(first, '/cancel')), 'already_finished');
  await expectConflict(api.request('POST', runPath(first, '/deliver')), 'not_completed');
  await expectConflict(api.request('POST', requestPath(worker.id), {}), 'already_reviewed');

  const archived = ReviewRunSchema.parse(
    await api.json('PATCH', runPath(first), { archived: true }),
  );
  expect(archived.archivedAt).not.toBeNull();
  expect((await api.json<ReviewRun>('PATCH', runPath(first), { archived: true })).archivedAt).toBe(
    archived.archivedAt,
  );
  expect(
    (await api.json<ReviewRun>('PATCH', runPath(first), { archived: false })).archivedAt,
  ).toBeNull();

  const rerun = await request(worker, { rerun: true });
  expect(rerun.trigger).toBe('rerun');
  expect((await api.json<ReviewRun>('POST', runPath(rerun, '/cancel'))).status).toBe('cancelled');
  snapshots.set(worker.id, { ...PR, headCommit: NEW_HEAD });
  const next = await request(worker);
  expect(next).toMatchObject({ trigger: 'manual', headCommit: NEW_HEAD });

  const { id: ownerId } = await api.json<{ id: string }>('GET', '/api/auth/me');
  const otherId = randomUUID();
  await db()
    .insertInto('users')
    .values({ id: otherId, email: 'review-catalog@example.test', password_hash: 'fixture' })
    .execute();
  const report = (userId: string, label: string) =>
    db()
      .insertInto('driver_model_catalogs')
      .values({
        user_id: userId,
        driver: 'fake',
        models: JSON.stringify([
          { id: 'test-model', label, isDefault: true, supportedEfforts: [] },
        ]),
      })
      .execute();
  await report(otherId, 'Other Reviewer Model');
  expect(await service().builtInReviews(db(), worker.id, PR.number)).toMatchObject([
    { author: 'test-model' },
  ]);
  await report(ownerId, 'Owner Reviewer Model');
  const reviews = await service().builtInReviews(db(), worker.id, PR.number);
  expect(reviews).toEqual([
    expect.objectContaining({
      id: first.id,
      source: 'built_in',
      commitSha: HEAD,
      author: 'Owner Reviewer Model',
    }),
  ]);
  expect(reviewStateOf(reviews, { headCommit: HEAD, required: true })).toBe('approved');
  expect(reviewStateOf(reviews, { headCommit: NEW_HEAD, required: true })).toBe('required');
});

it("uses the project's reviewer settings for new review runs and in the snapshot", async () => {
  const project = await api.json<Project>('POST', '/api/projects', {
    name: 'reviewer settings',
    repoUrl: REPO,
    defaultBranch: 'main',
  });
  const agent = { driver: 'fake', model: 'review-model', effort: 'high' };
  await api.json('PATCH', `/api/projects/${project.id}`, {
    settings: { agents: { reviewer: { ...agent, approvalMode: 'auto' } } },
  });
  const worker = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'review target',
    projectId: project.id,
  });
  snapshots.set(worker.id, PR);
  const snapshot = await api.json('GET', requestPath(worker.id));
  expect(SessionReviewsSchema.parse(snapshot).reviewer).toEqual(agent);
  const run = await request(worker);
  expect(run.agent).toEqual(agent);
  const reviewer = await api.json<SessionDetail>('GET', `/api/sessions/${run.reviewerSessionId!}`);
  expect(reviewer).toMatchObject({ ...agent, approvalMode: 'auto' });
});

it("reviews with the session's driver when the project never chose a reviewer (QA3)", async () => {
  const project = await api.json<Project>('POST', '/api/projects', {
    name: 'no reviewer set',
    repoUrl: REPO,
    defaultBranch: 'main',
  });
  const worker = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'codex worker',
    projectId: project.id,
    driver: 'codex',
  });
  snapshots.set(worker.id, PR);
  const snapshot = await api.json('GET', requestPath(worker.id));
  const inherited = { driver: 'codex', model: null, effort: null };
  expect(SessionReviewsSchema.parse(snapshot).reviewer).toEqual(inherited);
  // The run records the inherited driver, and its reviewer session runs it.
  const run = await request(worker);
  expect(run.agent).toEqual(inherited);
  const reviewer = await api.json<SessionDetail>('GET', `/api/sessions/${run.reviewerSessionId!}`);
  expect(reviewer.driver).toBe('codex');
});

it('still inherits the session driver after an unrelated settings save (QA3 review)', async () => {
  const project = await api.json<Project>('POST', '/api/projects', {
    name: 'scripts only',
    repoUrl: REPO,
    defaultBranch: 'main',
  });
  // Saving any setting stores the whole normalized settings, reviewer default included.
  await api.json('PATCH', `/api/projects/${project.id}`, {
    settings: { scripts: { setup: [{ command: 'true' }], cleanup: [] } },
  });
  const worker = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'codex worker after save',
    projectId: project.id,
    driver: 'codex',
  });
  snapshots.set(worker.id, PR);
  const snapshot = await api.json('GET', requestPath(worker.id));
  expect(SessionReviewsSchema.parse(snapshot).reviewer.driver).toBe('codex');
  const run = await request(worker);
  const reviewer = await api.json<SessionDetail>('GET', `/api/sessions/${run.reviewerSessionId!}`);
  expect(reviewer.driver).toBe('codex');
});

it('serializes competing requests and exposes snapshots on the worker and reviewer streams', async () => {
  const worker = await newWorker();
  const workerStream = new SseReader();
  streams.add(workerStream);
  await workerStream.open(`${server.url}/api/sessions/${worker.id}/stream`, api.cookieHeader);
  const initial = await waitFor(() => workerStream.reviews.at(0), 'initial snapshot');
  expect(initial).toEqual({ reviewer: { driver: 'fake', model: null, effort: null }, runs: [] });

  const replies = await Promise.all(
    Array.from({ length: 5 }, () => api.request('POST', requestPath(worker.id), {})),
  );
  expect(replies.map((reply) => reply.status).sort()).toEqual([201, 409, 409, 409, 409]);
  for (const reply of replies.filter((reply) => reply.status === 409)) {
    await expectConflict(Promise.resolve(reply), 'review_in_progress');
  }
  const run = ReviewRunSchema.parse(await replies.find((reply) => reply.status === 201)!.json());
  const reviewerStream = new SseReader();
  streams.add(reviewerStream);
  await reviewerStream.open(
    `${server.url}/api/sessions/${run.reviewerSessionId!}/stream`,
    api.cookieHeader,
  );
  await begin(run);
  for (const stream of [workerStream, reviewerStream]) {
    expect(
      await waitFor(
        () => stream.reviews.find((frame) => frame.runs[0]?.status === 'running'),
        'live review',
      ),
    ).toMatchObject({ runs: [{ id: run.id }] });
  }
});

it('returns the newest fifty runs, including archived reviews', async () => {
  const worker = await newWorker();
  const ids = Array.from({ length: MAX_SESSION_REVIEW_RUNS + 2 }, () => randomUUID());
  await db()
    .insertInto('review_runs')
    .values(
      ids.map((id, index) => {
        const timestamp = new Date(Date.UTC(2026, 11, 12, 8, index));
        return {
          id,
          session_id: worker.id,
          pull_request_number: PR.number,
          pull_request_title: PR.title,
          head_commit: HEAD,
          agent: JSON.stringify({ driver: 'fake', model: null, effort: null }),
          trigger: 'manual' as const,
          status: 'failed' as const,
          reason: 'Fixture review failure.',
          requested_at: timestamp,
          ended_at: timestamp,
          archived_at: index === ids.length - 1 ? timestamp : null,
          started_at: null,
          delivered_at: null,
          effects_at: timestamp,
        };
      }),
    )
    .execute();
  const runs = await history(worker.id);
  expect(runs.map(({ id }) => id)).toEqual(ids.slice(-MAX_SESSION_REVIEW_RUNS).reverse());
  expect(runs[0]?.archivedAt).not.toBeNull();
});

it('ignores a worker, a foreign run, unrelated turns and further submissions after completion', async () => {
  const worker = await newWorker();
  const secondWorker = await newWorker();
  const first = await request(worker);
  const second = await request(secondWorker);
  const workerRunner = await ready(worker.id);
  await workerRunner.emit(worker.id, 3, [submit(first.id)]);
  const reviewer = await ready(first.reviewerSessionId!);
  await reviewer.nextCommand('session.prompt');
  await reviewer.emit(first.reviewerSessionId!, 3, [
    submit(second.id),
    { type: 'turn.started', payload: { turnId: 'other', commandId: randomUUID() } },
    endTurn('other'),
  ]);
  expect(await history(worker.id)).toEqual([first]);
  expect(await history(secondWorker.id)).toEqual([second]);
  const events = await reviewer.emit(first.reviewerSessionId!, 6, [
    submit(first.id, 'approved', [], 'First result'),
    submit(first.id),
  ]);
  reviewer.send({ type: 'events', sessionId: first.reviewerSessionId!, events });
  const completed = await status(first, 'completed');
  expect(completed).toMatchObject({
    startedAt: null,
    verdict: 'approved',
    summary: 'First result',
    comments: [],
  });
  expect(await notifyCount(second)).toBe(0);
});

it('fails a turn without submission, an incompatible runner, a crashing sandbox and provisioning failure', async () => {
  const worker = await newWorker();
  const none = await request(worker);
  const empty = await begin(none);
  await empty.emit(none.reviewerSessionId!, 4, [endTurn()]);
  expect((await status(none, 'failed')).reason).toContain('without a submission');

  const old = await request(worker, { rerun: true });
  expect(old.trigger).toBe('manual');
  const incompatible = await connect(old.reviewerSessionId!, ['prompt.source']);
  expect((await status(old, 'failed')).reason).toContain('does not support reviews');
  expect(
    incompatible.received.some(
      (message) => message.type === 'command' && message.command.kind === 'session.prompt',
    ),
  ).toBe(false);

  const crash = await request(worker);
  const crashed = await begin(crash);
  provider.states.set(crashed.sandboxId, {
    ...provider.states.get(crashed.sandboxId)!,
    status: 'exited',
    exitCode: 8,
  });
  expect((await status(crash, 'failed')).reason).toContain('exited with code 8');

  provider.failCreateWith = new Error('No such image: review-test-fixture');
  try {
    const provision = await request(worker);
    expect((await status(provision, 'failed')).reason).toContain(
      'No such image: review-test-fixture',
    );
  } finally {
    provider.failCreateWith = null;
  }
});

it('cancels the reviewer turn on request, and settles requested and running reviews after restart', async () => {
  const worker = await newWorker();
  const queued = await request(worker);
  await restart();
  expect((await status(queued, 'requested')).id).toBe(queued.id);
  await begin(queued);
  await restart();
  expect((await status(queued, 'running')).id).toBe(queued.id);
  const runner = await connect(queued.reviewerSessionId!, ['reviews'], 3);
  const cancelled = await api.json<ReviewRun>('POST', runPath(queued, '/cancel'), undefined, [200]);
  expect(cancelled).toMatchObject({ status: 'cancelled', verdict: null });
  const detach = await runner.nextCommand('session.detach');
  expect(detach.sessionId).toBe(queued.reviewerSessionId);
  await runner.emit(queued.reviewerSessionId!, 4, [
    submit(queued.id),
    endTurn(),
    { type: 'session.detached', payload: { reason: 'stop_requested' } },
  ]);
  await restart();
  expect((await status(cancelled, 'cancelled')).verdict).toBeNull();

  const orphan = await request(worker);
  expect(orphan.trigger).toBe('manual');
  await db().deleteFrom('sessions').where('id', '=', orphan.reviewerSessionId!).execute();
  await restart();
  const settled = await status(orphan, 'failed');
  expect(settled).toMatchObject({
    reviewerSessionId: null,
    reason: 'The reviewer session is unavailable.',
  });
  await restart();
  expect(await status(orphan, 'failed')).toEqual(settled);
});

it('completes a review from a submission buffered while the connection was down during a stop', async () => {
  const worker = await newWorker();
  const run = await request(worker);
  const reviewerId = run.reviewerSessionId!;
  const reviewerPath = `/api/sessions/${reviewerId}`;
  const first = await begin(run);
  const deferStop = deferCleanup(reviewerId);
  try {
    // The runner records the submission, then loses its connection before sending it.
    await first.close();
    await waitFor(async () => {
      const session = await api.json<SessionDetail>('GET', reviewerPath);
      return session.sandbox?.runnerConnected === false ? session : undefined;
    }, 'disconnected reviewer runner');
    await api.json('POST', `${reviewerPath}/stop`);
    await recoverNow(run);
    expect((await status(run, 'running')).reason).toBeNull();

    // It reconnects, receives the detach and replays what it buffered: the
    // submission, the end of the aborted turn, then the detach.
    const runner = await connect(reviewerId, ['reviews'], 3);
    expect((await runner.nextCommand('session.detach')).sessionId).toBe(reviewerId);
    await runner.emit(reviewerId, 4, [
      submit(run.id),
      endTurn(),
      { type: 'session.detached', payload: { reason: 'stop_requested' } },
    ]);
    expect(await status(run, 'completed')).toMatchObject({
      verdict: 'changes_requested',
      summary: 'One fix is needed.',
      comments: [BLOCKING],
    });
    expect(await notifyCount(run)).toBe(1);
  } finally {
    deferStop.mockRestore();
  }
});

it('accepts a submission while a forced stop of the reviewer retries', async () => {
  const worker = await newWorker();
  const run = await request(worker);
  const reviewerId = run.reviewerSessionId!;
  const runner = await begin(run);
  const stops = failStops(reviewerId);
  try {
    await api.json('POST', `/api/sessions/${reviewerId}/stop`);
    expect((await runner.nextCommand('session.detach')).sessionId).toBe(reviewerId);
    // The runner misses the detach deadline and the forced stop fails: the
    // sandbox stays `stopping` and the runner can still deliver events.
    await stops.failed();
    await recoverNow(run);
    expect((await status(run, 'running')).reason).toBeNull();

    await runner.emit(reviewerId, 4, [submit(run.id)]);
    const completed = await status(run, 'completed');
    expect(completed).toMatchObject({ verdict: 'changes_requested', comments: [BLOCKING] });
    stops.allow();
    await stoppedSession(reviewerId);
    expect(await status(run, 'completed')).toEqual(completed);
  } finally {
    stops.restore();
  }
});

it('fails a stopped review only once the forced stop fences its runner', async () => {
  const worker = await newWorker();
  const run = await request(worker);
  const reviewerId = run.reviewerSessionId!;
  const runner = await begin(run);
  const stops = failStops(reviewerId);
  try {
    await api.json('POST', `/api/sessions/${reviewerId}/stop`);
    expect((await runner.nextCommand('session.detach')).sessionId).toBe(reviewerId);
    await stops.failed();
    await recoverNow(run);
    expect((await status(run, 'running')).reason).toBeNull();

    stops.allow();
    await stoppedSession(reviewerId);
    expect((await status(run, 'failed')).reason).toBe(
      'The reviewer session stopped without a submission.',
    );
  } finally {
    stops.restore();
  }
});

it('explains a review whose reviewer ended after a stop request as stopped', async () => {
  const worker = await newWorker();
  const run = await request(worker);
  const reviewerId = run.reviewerSessionId!;
  const reviewerPath = `/api/sessions/${reviewerId}`;
  const runner = await begin(run);
  const deferStop = deferCleanup(reviewerId);
  try {
    await api.json('POST', `${reviewerPath}/stop`);
    expect((await runner.nextCommand('session.detach')).sessionId).toBe(reviewerId);
    await recoverNow(run);
    expect((await status(run, 'running')).reason).toBeNull();

    // The sandbox ends before cleanup wrote the session's stop events: only
    // recovery ends the run, and the stop request explains why.
    const { sandboxId } = await api.json<SessionDetail>('GET', reviewerPath);
    await db()
      .updateTable('sandboxes')
      .set({ status: 'stopped' })
      .where('id', '=', sandboxId!)
      .execute();
    await recoverNow(run);
    expect((await status(run, 'failed')).reason).toBe(
      'The reviewer session stopped without a submission.',
    );
  } finally {
    deferStop.mockRestore();
  }
});

it.each(['running', 'completed'] as const)(
  'stops reviewers when deleting a worker with a %s review',
  async (reviewStatus) => {
    const worker = await newWorker();
    const workerPath = `/api/sessions/${worker.id}`;
    await waitForSandboxStart(api, worker.id);
    await api.json('POST', `${workerPath}/stop`);
    await waitFor(async () => {
      const session = await api.json<SessionDetail>('GET', workerPath);
      return session.status === 'stopped' ? session : undefined;
    }, 'stopped worker');

    const run = await request(worker);
    const reviewerId = run.reviewerSessionId!;
    const reviewerPath = `/api/sessions/${reviewerId}`;
    const runner = await begin(run);
    const jobs = server.app.get(JobsService);
    const send = jobs.send.bind(jobs);
    // Keep the normal stop job pending until after the worker and run are gone.
    const deferStop = vi.spyOn(jobs, 'send').mockImplementation((name, data, options) => {
      if (
        name === 'reviews.reconcile' &&
        'stage' in data &&
        data.stage === 'stop' &&
        data.runId === run.id
      ) {
        return send(name, data, { ...options, startAfter: 120 });
      }
      return send(name, data, options);
    });
    try {
      if (reviewStatus === 'completed') {
        await runner.emit(reviewerId, 4, [submit(run.id, 'approved'), endTurn()]);
      }
      await status(run, reviewStatus);

      await api.json('DELETE', workerPath, undefined, [204]);
      expect((await api.request('GET', workerPath)).status).toBe(404);
      expect(await history(reviewerId)).toEqual([]);
      expect((await api.json<SessionDetail>('GET', reviewerPath)).status).toBe(
        reviewStatus === 'completed' ? 'ready' : 'running',
      );
      expect((await runner.nextCommand('session.detach')).sessionId).toBe(reviewerId);
      await runner.emit(reviewerId, reviewStatus === 'completed' ? 6 : 4, [
        { type: 'session.detached', payload: { reason: 'stop_requested' } },
      ]);
      await waitFor(async () => {
        const session = await api.json<SessionDetail>('GET', reviewerPath);
        return session.status === 'stopped' && session.sandbox?.status === 'stopped'
          ? session
          : undefined;
      }, 'stopped reviewer sandbox');
    } finally {
      deferStop.mockRestore();
    }
  },
);

it('settles completed review effects when the usage budget blocks automatic delivery', async () => {
  const worker = await newWorker();
  await ready(worker.id, ['prompt.source']);
  const run = await request(worker);
  const reviewer = await begin(run);
  const clear = await exhaustProjectBudget(api, db(), project.id);
  try {
    await reviewer.emit(run.reviewerSessionId!, 4, [submit(run.id), endTurn()]);
    await waitFor(async () => {
      const row = await db()
        .selectFrom('review_runs')
        .select('effects_at')
        .where('id', '=', run.id)
        .executeTakeFirstOrThrow();
      return row.effects_at ?? undefined;
    }, 'review effects to settle');
    expect((await status(run, 'completed')).delivery).toBeNull();
    expect(await notifyCount(run)).toBe(1);

    const blocked = await api.request('POST', runPath(run, '/deliver'));
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ code: 'budget_exhausted', scope: 'project' });
    await clear();
    expect((await api.request('POST', runPath(run, '/deliver'))).status).toBe(202);
  } finally {
    await clear();
  }
});

it('finishes review effects without delivering comments while a successor starts', async () => {
  const worker = await newWorker();
  const runner = await ready(worker.id, ['prompt.source']);
  const run = await request(worker);
  await startHandoffContinuation(api, runner, worker.id, 3);

  expect((await finish(run)).delivery).toBeNull();
  const reconciled = await waitFor(async () => {
    const row = await db()
      .selectFrom('review_runs')
      .select(['effects_at', 'delivery_command_id'])
      .where('id', '=', run.id)
      .executeTakeFirst();
    return row?.effects_at == null ? undefined : row;
  }, 'review completion effects to finish');
  expect(reconciled.delivery_command_id).toBeNull();
  await expectConflict(api.request('POST', runPath(run, '/deliver')), 'session_closed');
});

it('delivers automatically once, with bounded text and a durable command and notification across restart', async () => {
  const worker = await newWorker();
  await ready(worker.id, ['prompt.source']);
  const run = await request(worker);
  const comments = Array.from({ length: 9 }, (_, i) => ({
    ...BLOCKING,
    line: i + 1,
    body: 'x'.repeat(4000),
  }));
  await finish(run, submit(run.id, 'changes_requested', comments, 'A'.repeat(10_000)));
  const delivered = await waitFor(async () => {
    const [current] = await history(worker.id);
    return current?.delivery ?? undefined;
  }, 'durable delivery');
  await restart();
  const receiving = await connect(worker.id, ['prompt.source'], 2);
  const prompt = await receiving.nextCommand('session.prompt');
  expect(prompt.commandId).toBe(delivered.commandId);
  expect(prompt.text.length).toBeLessThanOrEqual(MAX_PROMPT_LENGTH);
  expect(prompt.text).toContain('src/parser.ts:1 [blocking]');
  expect(prompt.text).toContain('7 left out');
  expect(prompt.source).toMatchObject({
    kind: 'review_comments',
    origin: 'built_in',
    reviewId: run.id,
    commentCount: 2,
  });
  await expectConflict(api.request('POST', runPath(run, '/deliver')), 'already_delivered');
  expect((await status(run, 'completed')).delivery).toEqual(delivered);
  const prompts = await db()
    .selectFrom('runner_commands')
    .select('id')
    .where('session_id', '=', worker.id)
    .where('kind', '=', 'session.prompt')
    .execute();
  expect(prompts).toEqual([{ id: delivered.commandId }]);
  expect(await notifyCount(run)).toBe(1);
});

it('queues automatic review delivery for a sleeping worker', async () => {
  const worker = await newWorker();
  const runner = await ready(worker.id, ['prompt.source', 'sandbox.sleep']);
  const run = await request(worker);
  await runner.close();
  await provider.remove(worker.sandboxId!, { removeVolume: false });
  await db()
    .updateTable('sandboxes')
    .set({ status: 'sleeping', runner_connected: false, provider_ref: null })
    .where('id', '=', worker.sandboxId!)
    .execute();
  await finish(run);

  await waitFor(async () => {
    const row = await db()
      .selectFrom('review_runs')
      .select('effects_at')
      .where('id', '=', run.id)
      .executeTakeFirstOrThrow();
    return row.effects_at ?? undefined;
  }, 'review effects committed');
  const completed = await status(run, 'completed');
  expect(completed.delivery).not.toBeNull();
  const prompts = await db()
    .selectFrom('runner_commands')
    .select(['id', 'status'])
    .where('session_id', '=', worker.id)
    .where('kind', '=', 'session.prompt')
    .execute();
  expect(prompts).toEqual([{ id: completed.delivery?.commandId, status: 'pending' }]);
  const resumed = await connect(worker.id, ['prompt.source', 'sandbox.sleep'], 2);
  const attemptId = provider.specs.get(worker.sandboxId!)?.env[SANDBOX_WAKE_ATTEMPT_ENV] ?? '';
  await resumed.emit(worker.id, 3, [
    { type: 'session.resume_result', payload: { attemptId, error: null } },
  ]);
  const prompt = await resumed.nextCommand('session.prompt');
  expect(prompt.commandId).toBe(completed.delivery?.commandId);
  expect(prompt.source).toMatchObject({ kind: 'review_comments', reviewId: run.id });
});

it('notifies the worker owner and queues one push in the review submission transaction', async () => {
  const observer = await notificationObserver(api, db());
  const push = await subscribeToTestPush(api);
  try {
    const worker = await newWorker();
    const url = 'https://example.test/team/repo/pull/12';
    await sql`
      insert into pull_requests (session_id, host, number, url) values (${worker.id}, 'github', ${PR.number}, ${url})
    `.execute(db());
    const run = await request(worker);
    const runner = await begin(run);
    const reviewerId = run.reviewerSessionId!;
    const submission = await runner.emit(reviewerId, 4, [submit(run.id)]);
    const [notice, ...more] = await notificationsFor(api, worker.id);
    expect(more).toEqual([]);
    expect(notice).toMatchObject({
      type: 'review_completed',
      title: 'Review complete for PR #12',
      description: 'The reviewer requested 1 change.',
      projectId: project.id,
      pullRequest: { number: PR.number, url },
      readAt: null,
    });
    expect(await notificationsFor(observer, worker.id)).toEqual([]);
    expect(await notificationsFor(api, reviewerId)).toEqual([]);
    await push.expectOne(db(), notice!);

    await restart();
    const replay = await server.app
      .get(EventLogService)
      .ingestRunnerEvents(runner.sandboxId, reviewerId, submission);
    // Reviewer cleanup can append a forced-stop warning and session.stopped before replay.
    expect(replay.upToSeq).toBeGreaterThanOrEqual(4);
    expect(replay).toMatchObject({ stored: 0, conflictSeq: null });
    expect(await notificationsFor(api, worker.id)).toEqual([notice]);
    await push.expectOne(db(), notice!);

    const archived = await newWorker();
    const archivedRun = await request(archived);
    await api.json('PATCH', `/api/sessions/${archived.id}`, { archived: true });
    await finish(archivedRun, submit(archivedRun.id, 'approved'));
    const archivedNotices = await notificationsFor(api, archived.id);
    expect(archivedNotices).toMatchObject([
      { type: 'review_completed', description: 'The reviewer approved this pull request.' },
    ]);
    expect(await notifyCount(archivedRun)).toBe(1);
    await push.expectOne(db(), archivedNotices[0]!);
  } finally {
    await push.close(api);
  }
});

it('delivers approved comments on request, deduplicates concurrent deliveries and refuses closed workers', async () => {
  const worker = await newWorker();
  const runner = await ready(worker.id, ['prompt.source']);
  const first = await request(worker);
  await finish(first, submit(first.id, 'approved', [{ ...BLOCKING, severity: 'nit', line: null }]));
  expect((await status(first, 'completed')).delivery).toBeNull();
  const replies = await Promise.all(
    [0, 1, 2].map(() => api.request('POST', runPath(first, '/deliver'))),
  );
  expect(replies.map((reply) => reply.status).sort()).toEqual([202, 409, 409]);
  const prompt = await runner.nextCommand('session.prompt');
  expect(prompt.text).toContain('src/parser.ts [nit]');
  expect(await replies.find((reply) => reply.status === 202)!.json()).toEqual({
    commandId: prompt.commandId,
    mayBeCancelledOnStop: true,
  });
  for (const reply of replies.filter((reply) => reply.status === 409)) {
    await expectConflict(Promise.resolve(reply), 'already_delivered');
  }

  await api.json('PATCH', `/api/sessions/${worker.id}`, {
    automation: { fixReviewComments: false },
  });
  const second = await request(worker, { rerun: true });
  await finish(second);
  await api.json('PATCH', `/api/sessions/${worker.id}`, { archived: true });
  await expectConflict(api.request('POST', runPath(second, '/deliver')), 'session_closed');
  await api.json('PATCH', `/api/sessions/${worker.id}`, { archived: false });
  await api.json('POST', `/api/sessions/${worker.id}/stop`);
  await expectConflict(api.request('POST', runPath(second, '/deliver')), 'session_closed');
});

it('auto-reviews a ready or new head only once and cancels superseded, closed and merged runs', async () => {
  const worker = await newWorker({ ...PR, draft: true });
  const options = { automation: { autoReview: true, fixReviewComments: false } };
  expect(
    (await api.json<SessionDetail>('PATCH', `/api/sessions/${worker.id}`, options)).automation,
  ).toMatchObject(options.automation);
  await signalPullRequest(worker.id, 'linked');
  expect(await history(worker.id)).toEqual([]);
  snapshots.set(worker.id, PR);
  const rollback = new Error('Cancel the pull request transaction');
  await expect(
    db()
      .transaction()
      .execute(async (tx) => {
        await service().applyPullRequestChange(tx, worker.id, 'ready');
        throw rollback;
      }),
  ).rejects.toBe(rollback);
  expect(await history(worker.id)).toEqual([]);
  await signalPullRequest(worker.id, 'ready');
  const [first] = await history(worker.id);
  expect(first).toMatchObject({ status: 'requested', trigger: 'auto', headCommit: HEAD });
  const running = await begin(first!);
  snapshots.set(worker.id, { ...PR, headCommit: NEW_HEAD });
  await Promise.all([0, 1, 2].map(() => signalPullRequest(worker.id, 'head_changed')));
  const [second, old] = await history(worker.id);
  expect(old).toMatchObject({ status: 'cancelled', reason: 'The pull request head changed.' });
  expect(second).toMatchObject({ trigger: 'auto', headCommit: NEW_HEAD });
  expect((await running.nextCommand('session.detach')).sessionId).toBe(first!.reviewerSessionId);
  snapshots.set(worker.id, { ...PR, state: 'closed', headCommit: NEW_HEAD });
  await signalPullRequest(worker.id, 'closed');
  expect((await status(second!, 'cancelled')).reason).toContain('closed');

  snapshots.set(worker.id, { ...PR, headCommit: NEW_HEAD });
  await signalPullRequest(worker.id, 'linked');
  expect(await history(worker.id)).toHaveLength(2);
  const manual = await request(worker);
  snapshots.set(worker.id, { ...PR, state: 'merged', headCommit: NEW_HEAD });
  await signalPullRequest(worker.id, 'merged');
  expect((await status(manual, 'cancelled')).reason).toContain('merged');

  const failedWorker = await newWorker();
  await api.json('PATCH', `/api/sessions/${failedWorker.id}`, options);
  await signalPullRequest(failedWorker.id, 'linked');
  const [failed] = await history(failedWorker.id);
  const missing = await begin(failed!);
  await missing.emit(failed!.reviewerSessionId!, 4, [endTurn()]);
  await status(failed!, 'failed');
  await signalPullRequest(failedWorker.id, 'head_changed');
  expect(await history(failedWorker.id)).toHaveLength(1);
  const deliberate = await request(failedWorker);
  await finish(deliberate, submit(deliberate.id, 'approved'));
  await signalPullRequest(failedWorker.id, 'ready');
  expect(await history(failedWorker.id)).toHaveLength(2);
  snapshots.set(failedWorker.id, { ...PR, headCommit: NEW_HEAD });
  await signalPullRequest(failedWorker.id, 'head_changed');
  expect((await history(failedWorker.id))[0]).toMatchObject({
    trigger: 'auto',
    headCommit: NEW_HEAD,
  });
});

it('allows organization viewers to read review history without changing it', async () => {
  const worker = await newWorker();
  const run = await request(worker);
  const other = new ApiClient(server.url);
  const email = 'other-review-owner@example.test';
  const password = 'other-review-password';
  await db()
    .insertInto('users')
    .values({
      id: randomUUID(),
      email,
      password_hash: await hashPassword(password),
    })
    .execute();
  expect((await other.login(email, password)).status).toBe(200);
  const user = await db()
    .selectFrom('users')
    .select('id')
    .where('email', '=', email)
    .executeTakeFirstOrThrow();
  await db()
    .updateTable('organization_members')
    .set({ role: 'viewer' })
    .where('user_id', '=', user.id)
    .execute();
  expect(await other.json('GET', requestPath(worker.id))).toBeDefined();
  const writes: [string, string, unknown?][] = [
    ['POST', requestPath(worker.id), {}],
    ['POST', runPath(run, '/cancel')],
    ['POST', runPath(run, '/deliver')],
    ['PATCH', runPath(run), { archived: true }],
  ];
  for (const [method, path, body] of writes) {
    expect((await other.request(method, path, body)).status, `${method} ${path}`).toBe(403);
  }
  expect(await history(worker.id)).toEqual([run]);
});
