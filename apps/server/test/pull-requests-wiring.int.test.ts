import { grantTestRepository } from './repository-grant-fixtures.js';
// The pull request sync as the server wires it: the dispatcher timer and the
// bus left running, a job whose claim was lost, a server without a git host,
// and the migration on a database that already has sessions.
import { createHmac, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  type Board,
  type BoardCard,
  DEFAULT_WORKER_AUTOMATION,
  type Project,
  PullRequestApiErrorSchema,
  type RunnerCommand,
  SESSION_AUTOMATION_OFF,
  type SessionDetail,
  SessionDetailSchema,
} from '@app/protocol';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import type { AppConfig } from '../src/config/config.js';
import { createDatabase, DATABASE, type Db, migrateToLatest } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import * as pullRequestsMigration from '../src/db/migrations/0013-pull-requests.js';
import type { JobPayloads } from '../src/jobs/jobs.service.js';
import {
  PullRequestSyncService,
  SYNC_JOB_KEEP_SECONDS,
} from '../src/pull-requests/pull-request-sync.service.js';
import { PullRequestsService } from '../src/pull-requests/pull-requests.service.js';
import type { RunningServer } from '../src/server.js';
import { FakeGitHub, type FakePullRequest, type FakeRepository } from './fake-github.js';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  ApiClient,
  createTestDatabase,
  FakeRunner,
  SseReader,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

const WEB = 'https://github.example';
const WEBHOOK_SECRET = 'synthetic-webhook-secret-wiring';

type TestDatabase = Awaited<ReturnType<typeof createTestDatabase>>;

function githubEnv(
  fake: FakeGitHub,
  secret: string | null = WEBHOOK_SECRET,
): Record<string, string> {
  return {
    ORCH_GITHUB_APP_ID: fake.appId,
    ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem.trim().replaceAll('\n', '\\n'),
    ORCH_GITHUB_API_URL: fake.url,
    // The host of the repositories: only a connection on it serves them.
    ORCH_GITHUB_HOST: 'github.example',
    ...(secret === null ? {} : { ORCH_GITHUB_WEBHOOK_SECRET: secret }),
  };
}

/** A worker session in a project, brought to `ready` with a scripted runner. */
async function startWorker(
  server: RunningServer,
  api: ApiClient,
  sandboxes: StubSandboxProvider,
  projectId: string,
  name: string,
): Promise<{ id: string; branch: string; runner: FakeRunner }> {
  const session = await api.json<SessionDetail>('POST', '/api/sessions', { name, projectId });
  // The toggles a new worker starts with, written out: the session API owns them.
  await sql`
    update sessions set automation = ${JSON.stringify(DEFAULT_WORKER_AUTOMATION)}::jsonb
    where id = ${session.id}
  `.execute(server.app.get<Db>(DATABASE));
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(api, session.id);
  const runner = new FakeRunner(server.url, sandboxId, sandboxes.tokenOf(sandboxId));
  await runner.connect([], ['prompt.source', 'pull_requests']);
  await runner.nextCommand('session.attach');
  await runner.emit(session.id, 2, [
    { type: 'session.ready', payload: { workdir: '/w', runnerVersion: 'test', driver: 'fake' } },
  ]);
  return { id: session.id, branch: session.branch ?? '', runner };
}

async function cardOf(
  api: ApiClient,
  projectId: string,
  sessionId: string,
): Promise<BoardCard | undefined> {
  const board = await api.json<Board>('GET', `/api/projects/${projectId}/board`);
  return board.columns
    .flatMap((column) => column.cards)
    .find((card) => card.sessionId === sessionId);
}

function promptsOf(
  db: Db,
  sessionId: string,
): Promise<Extract<RunnerCommand, { kind: 'session.prompt' }>[]> {
  return db
    .selectFrom('runner_commands')
    .select('command')
    .where('session_id', '=', sessionId)
    .where('kind', '=', 'session.prompt')
    .orderBy('position')
    .execute()
    .then((rows) =>
      rows.map((row) => row.command as Extract<RunnerCommand, { kind: 'session.prompt' }>),
    );
}

describe('the dispatcher and the bus, left running', () => {
  let fake: FakeGitHub;
  let widgets: FakeRepository;
  let database: TestDatabase;
  let config: AppConfig;
  let server: RunningServer;
  let api: ApiClient;
  let project: Project;
  const sandboxes = new StubSandboxProvider();

  beforeAll(async () => {
    fake = await FakeGitHub.start({ webOrigin: WEB });
    fake.addInstallation({ account: 'acme' });
    widgets = fake.addRepository({ owner: 'acme', name: 'widgets' });
    database = await createTestDatabase();
    config = testConfig(database.url, githubEnv(fake));
    server = await startTestServer(config, sandboxes);
    api = new ApiClient(server.url);
    await api.login();
    await grantTestRepository(api);
    project = await api.json<Project>('POST', '/api/projects', {
      name: 'widgets',
      repoUrl: `${WEB}/acme/widgets`,
    });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
    await fake.close();
  });

  it('takes a worker from its pull request to a finished fix, and on to the next one', async () => {
    const sync = server.app.get(PullRequestSyncService);
    const worker = await startWorker(server, api, sandboxes, project.id, 'live');
    const stream = new SseReader();
    await stream.open(`${server.url}/api/sessions/${worker.id}/stream`, api.cookieHeader);
    try {
      fake.addBranch(widgets, worker.branch);
      const pull = fake.addPullRequest(widgets, { head: worker.branch });
      fake.addCheckRun(widgets, pull.head.sha, { name: 'build', conclusion: 'failure' });

      // Nobody asks: the timer follows the session, finds the pull request, and prompts.
      const link = await worker.runner.nextCommand('session.link_pull_request', 30_000);
      expect(link).toMatchObject({ origin: 'detected', number: pull.number });
      const prompt = await worker.runner.nextCommand('session.prompt', 30_000);
      expect(prompt.source).toMatchObject({
        kind: 'ci_failure',
        headCommit: pull.head.sha,
        attempt: 1,
      });
      expect(await cardOf(api, project.id, worker.id)).toMatchObject({ state: 'checks_failed' });

      // From here on only the bus can move the projection: the timer's passes do nothing.
      const passes = vi.spyOn(sync, 'tick').mockResolvedValue();
      await worker.runner.emit(worker.id, 3, [
        {
          type: 'user.message',
          payload: { commandId: prompt.commandId, text: prompt.text, source: prompt.source },
        },
        { type: 'turn.started', payload: { turnId: 't1', commandId: prompt.commandId } },
      ]);
      await waitFor(
        async () =>
          (await cardOf(api, project.id, worker.id))?.state === 'fixing_ci' ? true : undefined,
        'the card to show the fix',
        5_000,
      );
      await waitFor(
        () =>
          stream.pullRequests.some(
            (frame) =>
              (frame as { autoFixInProgress?: boolean } | null)?.autoFixInProgress === true,
          )
            ? true
            : undefined,
        'the pull-request frame of the fix',
        5_000,
      );
      await worker.runner.emit(worker.id, 5, [
        { type: 'turn.completed', payload: { turnId: 't1', stopReason: 'end_turn', usage: null } },
      ]);
      await waitFor(
        async () =>
          (await cardOf(api, project.id, worker.id))?.state === 'checks_failed' ? true : undefined,
        'the card to leave the fix',
        5_000,
      );
      passes.mockRestore();

      // The end of the fix made the pull request due: the next push is seen soon.
      const sha = fake.addBranch(widgets, worker.branch);
      pull.head.sha = sha;
      fake.addCheckRun(widgets, sha, { name: 'build', conclusion: 'failure' });
      const second = await worker.runner.nextCommand('session.prompt', 40_000);
      expect(second.source).toMatchObject({ kind: 'ci_failure', headCommit: sha, attempt: 2 });
      expect(await promptsOf(server.app.get<Db>(DATABASE), worker.id)).toHaveLength(2);
    } finally {
      await stream.close();
      await worker.runner.close();
    }
  });
});

describe('a sync job that lost its claim', () => {
  let fake: FakeGitHub;
  let widgets: FakeRepository;
  let database: TestDatabase;
  let config: AppConfig;
  let server: RunningServer;
  let api: ApiClient;
  let db: Db;
  let sync: PullRequestSyncService;
  let boss: PgBoss;
  let project: Project;
  const sandboxes = new StubSandboxProvider();

  beforeAll(async () => {
    fake = await FakeGitHub.start({ webOrigin: WEB });
    fake.addInstallation({ account: 'acme' });
    widgets = fake.addRepository({ owner: 'acme', name: 'widgets' });
    database = await createTestDatabase();
    config = testConfig(database.url, githubEnv(fake));
    // The sync is not started: no worker takes its jobs and no timer runs. The
    // tests run each dispatcher pass, claim the jobs and run each attempt themselves.
    const notStarted = vi.spyOn(PullRequestSyncService.prototype, 'start').mockResolvedValue();
    try {
      server = await startTestServer(config, sandboxes);
    } finally {
      notStarted.mockRestore();
    }
    sync = server.app.get(PullRequestSyncService);
    db = server.app.get<Db>(DATABASE);
    boss = new PgBoss(database.url);
    await boss.start();
    api = new ApiClient(server.url);
    await api.login();
    await grantTestRepository(api);
    project = await api.json<Project>('POST', '/api/projects', {
      name: 'widgets',
      repoUrl: `${WEB}/acme/widgets`,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await boss.stop();
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
    await fake.close();
  });

  /** Makes the session due, runs a dispatcher pass and claims the job it enqueued. */
  async function claim(sessionId: string, signal = new AbortController().signal) {
    await server.app.get(PullRequestsService).requestSync(db, [sessionId]);
    await sync.tick();
    const jobs = await boss.fetch<JobPayloads['pull_request.sync']>('pull_request.sync', {
      includeMetadata: true,
      batchSize: 20,
    });
    const job = jobs.find((candidate) => candidate.data.sessionId === sessionId);
    if (job === undefined) throw new Error('no sync job for the session');
    return { ...job, signal };
  }

  function stored(sessionId: string) {
    return db
      .selectFrom('pull_requests')
      .selectAll()
      .where('session_id', '=', sessionId)
      .executeTakeFirstOrThrow();
  }

  function failingPull(branch: string): FakePullRequest {
    fake.addBranch(widgets, branch);
    const pull = fake.addPullRequest(widgets, { head: branch });
    fake.addCheckRun(widgets, pull.head.sha, { name: 'build', conclusion: 'failure' });
    return pull;
  }

  it('reads nothing when its claim was cancelled before it started', async () => {
    const worker = await startWorker(server, api, sandboxes, project.id, 'cancelled');
    try {
      failingPull(worker.branch);
      const job = await claim(worker.id);
      await boss.cancel(job.name, [job]);
      const requests = fake.requests.length;
      await expect(sync.sync(job.data, job)).rejects.toThrow('Job claim is no longer active');
      expect(fake.requests).toHaveLength(requests);
      expect(await stored(worker.id)).toMatchObject({ number: null, synced_at: null });
      expect(await promptsOf(db, worker.id)).toEqual([]);
    } finally {
      await worker.runner.close();
    }
  });

  it('stores and sends nothing when its claim is lost while it reads the git host', async () => {
    const worker = await startWorker(server, api, sandboxes, project.id, 'lost while reading');
    try {
      const pull = failingPull(worker.branch);
      const job = await claim(worker.id);
      // The read of the pull request takes a while; the claim is revoked meanwhile.
      fake.failNext({ path: new RegExp(`/pulls/${String(pull.number)}$`), delayMs: 400 });
      const run = sync.sync(job.data, job);
      await waitFor(
        () =>
          fake.requestsTo('GET', new RegExp(`/pulls/${String(pull.number)}$`)).length > 0
            ? true
            : undefined,
        'the read to start',
      );
      await boss.cancel(job.name, [job]);
      await expect(run).rejects.toThrow('Job claim is no longer active');
      // It saw the failing check, and could not act on it.
      expect(fake.requestsTo('GET', /\/check-runs$/).length).toBeGreaterThan(0);
      expect(await stored(worker.id)).toMatchObject({
        number: null,
        synced_at: null,
        checks_state: null,
      });
      expect(await promptsOf(db, worker.id)).toEqual([]);
      expect(
        await db
          .selectFrom('pull_request_actions')
          .selectAll()
          .where('session_id', '=', worker.id)
          .execute(),
      ).toEqual([]);

      // The next attempt holds its claim: it stores the reading and prompts once.
      const next = await claim(worker.id);
      await sync.sync(next.data, next);
      expect(await stored(worker.id)).toMatchObject({
        number: pull.number,
        checks_state: 'failing',
      });
      expect(await promptsOf(db, worker.id)).toHaveLength(1);
      expect((await boss.findJobs(next.name, { id: next.id }))[0]?.state).toBe('completed');

      // The attempt that lost its claim comes back late, as a slow process would.
      await expect(sync.sync(job.data, job)).rejects.toThrow('Job claim is no longer active');
      await expect(sync.sync(next.data, next)).rejects.toThrow('Job claim is no longer active');
      expect(await promptsOf(db, worker.id)).toHaveLength(1);
    } finally {
      await worker.runner.close();
    }
  });

  it('does nothing once its attempt was aborted', async () => {
    const worker = await startWorker(server, api, sandboxes, project.id, 'aborted');
    try {
      failingPull(worker.branch);
      const controller = new AbortController();
      const job = await claim(worker.id, controller.signal);
      fake.failNext({ path: /\/pulls$/, delayMs: 300 });
      const run = sync.sync(job.data, job);
      await waitFor(
        () =>
          fake.requestsTo('GET', /\/pulls$/).some((request) => request.status === 0)
            ? true
            : undefined,
        'the search to start',
      );
      controller.abort();
      await expect(run).rejects.toThrow();
      expect(await stored(worker.id)).toMatchObject({ number: null, synced_at: null });
      expect(await promptsOf(db, worker.id)).toEqual([]);
    } finally {
      await worker.runner.close();
    }
  });

  it('reads again at once when a request arrives while it reads the git host', async () => {
    const worker = await startWorker(server, api, sandboxes, project.id, 'asked meanwhile');
    try {
      const pulls = server.app.get(PullRequestsService);
      fake.addBranch(widgets, worker.branch);
      const pull = fake.addPullRequest(widgets, { head: worker.branch });
      const first = await claim(worker.id);
      await sync.sync(first.data, first);
      const due = async (): Promise<number> =>
        ((await stored(worker.id)).next_sync_at?.getTime() ?? Number.NaN) - Date.now();
      expect(await due()).toBeGreaterThan(10_000);

      const slowRead = async (): Promise<void> => {
        const job = await claim(worker.id);
        const reads = fake.requestsTo('GET', new RegExp(`/pulls/${String(pull.number)}$`)).length;
        fake.failNext({ path: new RegExp(`/pulls/${String(pull.number)}$`), delayMs: 300 });
        const run = sync.sync(job.data, job);
        await waitFor(
          () =>
            fake.requestsTo('GET', new RegExp(`/pulls/${String(pull.number)}$`)).length > reads
              ? true
              : undefined,
          'the read to start',
        );
        // What a webhook delivery or a toggle does, while the host is being read.
        await pulls.requestSync(db, [worker.id]);
        await run;
      };
      await slowRead();
      expect(await due()).toBeLessThan(1_000);

      // Also for a pull request the reading found merged, which ends the schedule.
      pull.state = 'closed';
      pull.merged = true;
      pull.mergedAt = '2026-12-12T09:00:00Z';
      await slowRead();
      expect(await stored(worker.id)).toMatchObject({ state: 'merged' });
      expect(await due()).toBeLessThan(1_000);
      // Read once more, with nothing asked meanwhile: now it stops.
      const last = await claim(worker.id);
      await sync.sync(last.data, last);
      expect((await stored(worker.id)).next_sync_at).toBeNull();
    } finally {
      await worker.runner.close();
    }
  });

  it('does not act on a reading that a newer request superseded', async () => {
    const worker = await startWorker(server, api, sandboxes, project.id, 'superseded');
    try {
      const pulls = server.app.get(PullRequestsService);
      fake.addBranch(widgets, worker.branch);
      const pull = fake.addPullRequest(widgets, { head: worker.branch });
      const stale = pull.head.sha;
      const build = fake.addCheckRun(widgets, stale, { name: 'build', status: 'in_progress' });
      const first = await claim(worker.id);
      await sync.sync(first.data, first);
      expect(await stored(worker.id)).toMatchObject({ head_sha: stale, checks_state: 'pending' });

      // The check fails on that head, and a sync starts to read it.
      build.status = 'completed';
      build.conclusion = 'failure';
      const checks = new RegExp(`/commits/${stale}/check-runs$`);
      const job = await claim(worker.id);
      const reads = fake.requestsTo('GET', checks).length;
      fake.failNext({ path: checks, delayMs: 300 });
      const run = sync.sync(job.data, job);
      await waitFor(
        () => (fake.requestsTo('GET', checks).length > reads ? true : undefined),
        'the read of the checks to start',
      );
      // Meanwhile the worker pushes a commit that passes, and GitHub says so.
      const fresh = fake.addBranch(widgets, worker.branch);
      pull.head.sha = fresh;
      fake.addCheckRun(widgets, fresh, { name: 'build' });
      await pulls.requestSync(db, [worker.id]);
      await run;

      // The reading is of a head that is no longer the head: nothing is sent
      // or recorded for it, and the pull request is read again at once.
      expect(await promptsOf(db, worker.id)).toEqual([]);
      const actions = (): Promise<{ kind: string }[]> =>
        db
          .selectFrom('pull_request_actions')
          .select('kind')
          .where('session_id', '=', worker.id)
          .where('kind', '=', 'ci_failure')
          .execute();
      expect(await actions()).toEqual([]);
      expect(await stored(worker.id)).toMatchObject({
        auto_fix_command_id: null,
        ci_fix_attempts: 0,
      });
      const again = await claim(worker.id);
      await sync.sync(again.data, again);
      expect(await stored(worker.id)).toMatchObject({ head_sha: fresh, checks_state: 'passing' });
      expect(await promptsOf(db, worker.id)).toEqual([]);

      // A reading nothing superseded acts as usual.
      const red = fake.addBranch(widgets, worker.branch);
      pull.head.sha = red;
      fake.addCheckRun(widgets, red, { name: 'build', conclusion: 'failure' });
      const last = await claim(worker.id);
      await sync.sync(last.data, last);
      expect((await promptsOf(db, worker.id)).map((prompt) => prompt.source)).toMatchObject([
        { kind: 'ci_failure', headCommit: red, attempt: 1 },
      ]);
    } finally {
      await worker.runner.close();
    }
  });

  it('enqueues one job per due pull request, and none while one is pending', async () => {
    const worker = await startWorker(server, api, sandboxes, project.id, 'one job');
    try {
      const pulls = server.app.get(PullRequestsService);
      await sync.tick();
      const pending = () => boss.findJobs('pull_request.sync', { key: worker.id });
      expect((await pending()).map((job) => job.state)).toEqual(['created']);
      // A finished job leaves the queue's table within the hour.
      expect((await pending())[0]?.deleteAfterSeconds).toBe(SYNC_JOB_KEEP_SECONDS);
      // Asked again and again while the job waits: still one.
      await pulls.requestSync(db, [worker.id]);
      await sync.tick();
      await pulls.requestSync(db, [worker.id]);
      await Promise.all([sync.tick(), sync.tick(), sync.tick()]);
      expect((await pending()).map((job) => job.state)).toEqual(['created']);
      const job = await claim(worker.id);
      await sync.tick();
      expect((await pending()).map((candidate) => candidate.state)).toEqual(['active']);
      await sync.sync(job.data, job);
      // A request that arrived while the job was queued was seen by it: nothing is due.
      await sync.tick();
      expect((await pending()).map((candidate) => candidate.state)).toEqual(['completed']);
    } finally {
      await worker.runner.close();
    }
  });
});

describe('a server without a git host', () => {
  let database: TestDatabase;
  let config: AppConfig;
  let server: RunningServer;
  let api: ApiClient;

  beforeAll(async () => {
    database = await createTestDatabase();
    config = testConfig(database.url);
    server = await startTestServer(config, new StubSandboxProvider());
    api = new ApiClient(server.url);
    await api.login();
  });

  afterAll(async () => {
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
  });

  it('answers "not configured", runs no job, and keeps the board on session state', async () => {
    expect(config.gitHost).toEqual({ provider: 'none' });
    const project = await api.json<Project>('POST', '/api/projects', {
      name: 'widgets',
      repoUrl: `${WEB}/acme/widgets`,
    });
    const session = SessionDetailSchema.parse(
      await api.json('POST', '/api/sessions', { name: 'no git host', projectId: project.id }),
    );
    expect(session).toMatchObject({ branch: 'orch/no-git-host/root', pullRequest: null });

    const response = await api.request('GET', `/api/sessions/${session.id}/pull-request`);
    expect(response.status).toBe(501);
    expect(PullRequestApiErrorSchema.parse(await response.json())).toEqual({
      statusCode: 501,
      error: 'Not Implemented',
      message: 'No git host is configured on this server',
      code: 'not_configured',
    });
    // Ownership still comes first.
    expect((await api.request('GET', `/api/sessions/${randomUUID()}/pull-request`)).status).toBe(
      404,
    );

    const body = JSON.stringify({ zen: 'Keep it logically awesome.' });
    const webhook = await fetch(`${server.url}/api/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-hub-signature-256': `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')}`,
      },
      body,
    });
    expect(webhook.status).toBe(501);
    expect(await webhook.json()).toMatchObject({
      message: 'GitHub webhooks are not configured on this server',
    });

    // The dispatcher is off: no row, no job, whatever is asked of it.
    const sync = server.app.get(PullRequestSyncService);
    await sync.tick();
    expect(await sync.handleWebhook('pull_request', { number: 1 })).toBe(0);
    const db = server.app.get<Db>(DATABASE);
    expect(await db.selectFrom('pull_requests').selectAll().execute()).toEqual([]);
    const jobs = await sql<{ count: string }>`
      select count(*) as count from pgboss.job where name = 'pull_request.sync'
    `.execute(db);
    expect(jobs.rows[0]?.count).toBe('0');

    // The Activity section needs no git host: it is the session's own log.
    expect(await api.json('GET', `/api/sessions/${session.id}/activity`)).toMatchObject([
      { kind: 'state', verb: 'Starting', current: true },
    ]);
    expect(await cardOf(api, project.id, session.id)).toMatchObject({
      stage: 'building',
      state: 'starting',
      pullRequest: null,
    });
    // The session stream says once that there is no pull request.
    const stream = new SseReader();
    await stream.open(`${server.url}/api/sessions/${session.id}/stream`, api.cookieHeader);
    try {
      await waitFor(() => (stream.pullRequests.length > 0 ? true : undefined), 'the frame');
      expect(stream.pullRequests).toEqual([null]);
    } finally {
      await stream.close();
    }
  });
});

describe('a GitHub App without a webhook secret', () => {
  it('follows pull requests by polling and refuses deliveries', async () => {
    const fake = await FakeGitHub.start({ webOrigin: WEB });
    fake.addInstallation({ account: 'acme' });
    const widgets = fake.addRepository({ owner: 'acme', name: 'widgets' });
    const database = await createTestDatabase();
    const config = testConfig(database.url, {
      ...githubEnv(fake, null),
      ORCH_GITHUB_POLL_INTERVAL_SECONDS: '2',
    });
    const sandboxes = new StubSandboxProvider();
    const server = await startTestServer(config, sandboxes);
    try {
      expect(config.gitHost).toMatchObject({ provider: 'github', github: { webhookSecret: null } });
      const body = '{}';
      const response = await fetch(`${server.url}/api/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': `sha256=${createHmac('sha256', '').update(body).digest('hex')}`,
        },
        body,
      });
      expect(response.status).toBe(501);

      const api = new ApiClient(server.url);
      await api.login();
      await grantTestRepository(api);
      const project = await api.json<Project>('POST', '/api/projects', {
        name: 'widgets',
        repoUrl: `${WEB}/acme/widgets`,
      });
      const worker = await startWorker(server, api, sandboxes, project.id, 'poll');
      try {
        fake.addBranch(widgets, worker.branch);
        const pull = fake.addPullRequest(widgets, { head: worker.branch });
        const run = fake.addCheckRun(widgets, pull.head.sha, { name: 'build', status: 'queued' });
        const db = server.app.get<Db>(DATABASE);
        const stored = () =>
          db
            .selectFrom('pull_requests')
            .select(['number', 'host_state', 'title', 'checks_state', 'synced_at', 'next_sync_at'])
            .where('session_id', '=', worker.id)
            .executeTakeFirst();

        const linked = await waitFor(
          async () => {
            const row = await stored();
            return row?.number === pull.number ? row : undefined;
          },
          'the linked pull request from polling',
          30_000,
        );
        expect(linked).toMatchObject({ host_state: 'open', checks_state: 'pending' });
        expect((linked.next_sync_at?.getTime() ?? 0) - (linked.synced_at?.getTime() ?? 0)).toBe(
          2_000,
        );

        pull.title = 'Updated by a poll';
        run.status = 'completed';
        run.conclusion = 'success';
        await waitFor(
          async () => {
            const row = await stored();
            return row?.title === pull.title && row.checks_state === 'passing' ? row : undefined;
          },
          'the updated pull request and CI state from polling',
          15_000,
        );

        pull.state = 'closed';
        await waitFor(
          async () => {
            const row = await stored();
            return row?.host_state === 'closed' && row.next_sync_at === null ? row : undefined;
          },
          'the closed pull request to leave the schedule',
          20_000,
        );
      } finally {
        await worker.runner.close();
      }
    } finally {
      await server.close();
      await database.drop();
      await rm(config.blob.dir, { recursive: true, force: true });
      await fake.close();
    }
  });
});

describe('migration 0013-pull-requests', () => {
  let database: TestDatabase | undefined;
  let db: Db | undefined;
  let server: RunningServer | undefined;
  let config: AppConfig | undefined;

  afterAll(async () => {
    await server?.close();
    await db?.destroy();
    await database?.drop();
    if (config !== undefined) await rm(config.blob.dir, { recursive: true, force: true });
  });

  it('adds the tables to a database that has sessions, follows their deletion, and can be undone', async () => {
    // Every migration that sorts before this one (its number changes at merge time).
    const migrations = await migrationProvider.getMigrations();
    const name =
      Object.entries(migrations).find(
        ([, migration]) => migration === pullRequestsMigration,
      )?.[0] ?? '';
    expect(name).not.toBe('');
    const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < name));
    database = await createTestDatabase();
    db = createDatabase(database.url, 2);
    const before = new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(earlier) },
    });
    expect((await before.migrateToLatest()).error).toBeUndefined();

    const ownerId = randomUUID();
    await sql`insert into users (id, email, password_hash)
      values (${ownerId}, ${ADMIN_EMAIL}, ${await hashPassword(ADMIN_PASSWORD)})`.execute(db);
    const old = randomUUID();
    await sql`insert into sessions (id, owner_id, name, driver, status, role)
      values (${old}, ${ownerId}, 'before the toggles', 'fake', 'stopped', 'worker')`.execute(db);
    await sql`insert into session_pull_request_links
      (session_id, git_host, repository_owner, repository_name, number, url, head_ref, base_ref, origin)
      values (${old}, 'github', 'acme', 'widgets', 12, 'https://github.example/acme/widgets/pull/12', 'feature', 'main', 'user')
    `.execute(db);

    const migrator = new Migrator({ db, provider: migrationProvider });
    const up = await migrator.migrateUp();
    expect(up.error).toBeUndefined();
    expect(up.results).toEqual([{ migrationName: name, direction: 'Up', status: 'Success' }]);
    const adopted = await sql<{ legacy: string | null }>`
      select to_regclass('session_pull_request_links')::text as legacy
    `.execute(db);
    expect(adopted.rows[0]?.legacy).toBeNull();
    expect(await db.selectFrom('pull_requests').selectAll().execute()).toMatchObject([
      {
        session_id: old,
        repo_owner: 'acme',
        repo_name: 'widgets',
        number: 12,
        link_origin: 'user',
        state: null,
      },
    ]);
    await db
      .insertInto('pull_request_actions')
      .values({ id: randomUUID(), session_id: old, kind: 'link', key: '1', command_id: null })
      .execute();
    await expect(
      db
        .insertInto('pull_request_actions')
        .values({ id: randomUUID(), session_id: old, kind: 'link', key: '1', command_id: null })
        .execute(),
    ).rejects.toThrow(/pull_request_actions_once_idx/);
    // Check this migration's rollback before applying any newer migrations.
    const down = await migrator.migrateDown();
    expect(down.error).toBeUndefined();
    expect(down.results).toContainEqual({
      migrationName: name,
      direction: 'Down',
      status: 'Success',
    });
    const tables = await sql<{ table_name: string }>`
      select table_name from information_schema.tables
      where table_schema = current_schema() and table_name like 'pull_request%'
    `.execute(db);
    expect(tables.rows).toEqual([]);
    const restored = await sql<{ number: number; origin: string }>`
      select number, origin from session_pull_request_links where session_id = ${old}
    `.execute(db);
    expect(restored.rows).toEqual([{ number: 12, origin: 'user' }]);
    expect(await db.selectFrom('sessions').select('automation').execute()).toEqual([
      { automation: SESSION_AUTOMATION_OFF },
    ]);
    expect(await migrateToLatest(db)).toContain(name);
    await db.destroy();
    db = undefined;

    config = testConfig(database.url);
    server = await startTestServer(config, new StubSandboxProvider());
    const api = new ApiClient(server.url);
    await api.login();
    const existing = SessionDetailSchema.parse(await api.json('GET', `/api/sessions/${old}`));
    expect(existing.pullRequest).toBeNull();
    const pool = server.app.get<Db>(DATABASE);
    // The toggles the sync reads are there, all off for a session that existed.
    const toggles = await sql<{ automation: unknown }>`
      select automation from sessions where id = ${old}
    `.execute(pool);
    expect(toggles.rows[0]?.automation).toEqual(SESSION_AUTOMATION_OFF);

    // Deleting a session takes its pull request rows with it.
    await pool
      .insertInto('pull_request_actions')
      .values({ id: randomUUID(), session_id: old, kind: 'link', key: '1', command_id: null })
      .execute();
    expect((await api.request('DELETE', `/api/sessions/${old}`)).status).toBe(204);
    expect(await pool.selectFrom('pull_requests').selectAll().execute()).toEqual([]);
    expect(await pool.selectFrom('pull_request_actions').selectAll().execute()).toEqual([]);
  });
});
