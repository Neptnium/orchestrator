import { grantTestRepository } from './repository-grant-fixtures.js';
// The pull request of a working session, end to end inside the real server:
// discovery on the session's branch, the copy kept in Postgres and its
// mapping onto the protocol's enums, conditional reads, backoff, the three
// session toggles, the webhook, ownership, and a server without a git host.
// Real Postgres, the fake GitHub, a scripted runner; no network.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type ActivityEntry,
  type Board,
  type BoardCard,
  BoardSchema,
  DEFAULT_WORKER_AUTOMATION,
  type Project,
  type ProjectSessionFrame,
  PromptSourceSchema,
  type PullRequestDetail,
  PullRequestDetailSchema,
  PullRequestLookupSchema,
  type RunnerCommand,
  type SessionAutomation,
  type SessionDetail,
  SessionDetailSchema,
  SessionReviewsSchema,
  toSessionPullRequest,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed, vi } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { JobsService } from '../src/jobs/jobs.service.js';
import {
  PullRequestSyncService,
  SYNC_LEASE_MS,
} from '../src/pull-requests/pull-request-sync.service.js';
import type { PullRequestRow } from '../src/pull-requests/pull-request-tables.js';
import { PullRequestsService } from '../src/pull-requests/pull-requests.service.js';
import {
  ACCESS_BACKOFF_MS,
  ERROR_BACKOFF_BASE_MS,
  SYNC_PERIODS_MS,
  UNSERVED_RETRY_BASE_MS,
} from '../src/pull-requests/pull-request-schedule.js';
import { GIT_HOST_PROVIDER, type GitHostProvider } from '../src/git-host/git-host-provider.js';
import type { RunningServer } from '../src/server.js';
import {
  FakeGitHub,
  type FakePullRequest,
  type FakeRepository,
  type FakeRequest,
} from './fake-github.js';
import { exhaustProjectBudget } from './budget-fixtures.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  ProjectSseReader,
  SseReader,
  StubSandboxProvider,
  startTestServer,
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

const WEB = 'https://github.example';
const REPO_URL = `${WEB}/acme/widgets`;
const WEBHOOK_SECRET = 'synthetic-webhook-secret-sync';
const RUNNER = ['prompt.source', 'pull_requests'];

/** A server on the test database, with the handles the tests drive it through. */
interface Stack {
  server: RunningServer;
  api: ApiClient;
  db: Db;
  jobs: JobsService;
  sync: PullRequestSyncService;
  pullRequests: PullRequestsService;
}

/** A worker session with its scripted runner. */
interface Worker {
  id: string;
  branch: string;
  sandboxId: string;
  runner: FakeRunner;
  /** Next seq the runner writes. */
  seq: number;
}

let fake: FakeGitHub;
let widgets: FakeRepository;
/** Renamed by a CI notification test; nothing else reads it. */
let gizmos: FakeRepository;
/** Renamed by the CI notification upgrade test; nothing else reads it. */
let sprockets: FakeRepository;
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let config: ReturnType<typeof testConfig>;
let sandboxes: StubSandboxProvider;
let stack: Stack;
let project: Project;
const written: string[] = [];

/**
 * Starts a server. With `driven`, its dispatcher timer and bus subscription
 * are stopped: the test runs each pass itself, so nothing happens between
 * two steps of a test.
 */
async function boot(driven = true): Promise<Stack> {
  const server = await startTestServer(config, sandboxes);
  const api = new ApiClient(server.url);
  const db = server.app.get<Db>(DATABASE);
  // Every boot logs in from the same address: stay under the per-address
  // login limit (5 per fixed 60 s window) by expiring the window first.
  await sql`update login_attempts set expires_at = now() - interval '1 second'`.execute(db);
  expect((await api.login()).status).toBe(200);
  const sync = server.app.get(PullRequestSyncService);
  if (driven) sync.stop();
  return {
    server,
    api,
    sync,
    db,
    jobs: server.app.get(JobsService),
    pullRequests: server.app.get(PullRequestsService),
  };
}

/** Stops the server and starts another one on the same database: a restart. */
async function restart(): Promise<void> {
  await stack.server.close();
  stack = await boot();
}

function rowOf(sessionId: string): Promise<PullRequestRow | undefined> {
  return stack.db
    .selectFrom('pull_requests')
    .selectAll()
    .where('session_id', '=', sessionId)
    .executeTakeFirst();
}

/** How long after its last write a row is due again, in milliseconds. */
function retryIn(row: PullRequestRow): number {
  return (row.next_sync_at?.getTime() ?? 0) - row.updated_at.getTime();
}

async function existingRow(sessionId: string): Promise<PullRequestRow> {
  const row = await rowOf(sessionId);
  if (row === undefined) throw new Error(`no pull request row for ${sessionId}`);
  return row;
}

/** How long a test waits for a sync job: generous, as the gate runs on a loaded machine. */
const SYNC_WAIT_MS = 45_000;

/** Waits until no sync job of the session is queued or running. */
async function settle(sessionId: string): Promise<void> {
  await waitFor(
    async () =>
      (await stack.jobs.hasPending(stack.db, 'pull_request.sync', sessionId)) ? undefined : true,
    'the sync job to end',
    SYNC_WAIT_MS,
  );
}

/**
 * Runs one sync of a session's pull request through the real path
 * (dispatcher pass, pg-boss job) and returns the row it left.
 */
async function syncNow(sessionId: string): Promise<PullRequestRow> {
  await settle(sessionId);
  const before = await rowOf(sessionId);
  if (before !== undefined) await stack.pullRequests.requestSync(stack.db, [sessionId]);
  await stack.sync.tick();
  await waitFor(
    async () => {
      const row = await rowOf(sessionId);
      if (row === undefined) return undefined;
      const reference = before?.updated_at ?? row.created_at;
      return row.updated_at.getTime() === reference.getTime() ? undefined : row;
    },
    'the sync to store its result',
    SYNC_WAIT_MS,
  );
  await settle(sessionId);
  return existingRow(sessionId);
}

/** Runs a dispatcher pass and waits for whatever it started. */
async function pass(sessionId: string): Promise<void> {
  await stack.sync.tick();
  await settle(sessionId);
}

/**
 * Sets a session's automation toggles the way the session API stores them
 * (`sessions.automation`), keeping those not named. The API route for it
 * belongs to another change; the sync only reads the column.
 */
async function setAutomation(
  sessionId: string,
  toggles: Partial<SessionAutomation>,
): Promise<void> {
  await sql`
    update sessions set automation = automation || ${JSON.stringify(toggles)}::jsonb
    where id = ${sessionId}
  `.execute(stack.db);
}

/**
 * Creates a session in the project. A worker gets the toggles a new worker
 * starts with, written out so the tests do not depend on who sets them.
 */
async function createSession(
  name: string,
  body: Record<string, unknown> = {},
): Promise<SessionDetail> {
  const session = await stack.api.json<SessionDetail>('POST', '/api/sessions', {
    name,
    projectId: project.id,
    ...body,
  });
  if (session.role === 'worker') await setAutomation(session.id, DEFAULT_WORKER_AUTOMATION);
  return session;
}

/** Creates a worker in the project and brings it to `ready` with a scripted runner. */
async function startWorker(name: string, capabilities: string[] = RUNNER): Promise<Worker> {
  const session = await createSession(name);
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(stack.api, session.id);
  const runner = new FakeRunner(stack.server.url, sandboxId, sandboxes.tokenOf(sandboxId));
  await runner.connect([], capabilities);
  await runner.nextCommand('session.attach');
  await runner.emit(session.id, 2, [
    { type: 'session.ready', payload: { workdir: '/w', runnerVersion: 'test', driver: 'fake' } },
  ]);
  return { id: session.id, branch: session.branch ?? '', sandboxId, runner, seq: 3 };
}

/** Connects a new scripted runner for a worker, as after a restart of either side. */
async function reconnect(worker: Worker, capabilities: string[] = RUNNER): Promise<void> {
  await worker.runner.close();
  worker.runner = new FakeRunner(
    stack.server.url,
    worker.sandboxId,
    sandboxes.tokenOf(worker.sandboxId),
  );
  await worker.runner.connect([{ sessionId: worker.id, lastSeq: worker.seq - 1 }], capabilities);
}

async function emit(worker: Worker, bodies: Parameters<FakeRunner['emit']>[2]): Promise<void> {
  await worker.runner.emit(worker.id, worker.seq, bodies);
  worker.seq += bodies.length;
}

/** Opens a pull request on the fake host for a branch, as someone outside the product would. */
function openPull(
  branch: string,
  input: Partial<Parameters<FakeGitHub['addPullRequest']>[1]> = {},
): FakePullRequest {
  fake.addBranch(widgets, branch);
  return fake.addPullRequest(widgets, { head: branch, ...input });
}

/** Moves the head of a pull request to a new commit, as a push does. */
function push(pull: FakePullRequest): string {
  pull.head.sha = fake.addBranch(widgets, pull.head.ref);
  fake.addCommit(pull, { message: `commit ${pull.head.sha.slice(0, 7)}`, sha: pull.head.sha });
  return pull.head.sha;
}

function commandsOf<K extends RunnerCommand['kind']>(
  sessionId: string,
  kind: K,
): Promise<Extract<RunnerCommand, { kind: K }>[]> {
  return stack.db
    .selectFrom('runner_commands')
    .select('command')
    .where('session_id', '=', sessionId)
    .where('kind', '=', kind)
    .orderBy('position')
    .execute()
    .then((rows) => rows.map((row) => row.command as Extract<RunnerCommand, { kind: K }>));
}

function actionsOf(sessionId: string): Promise<{ kind: string; key: string }[]> {
  return stack.db
    .selectFrom('pull_request_actions')
    .select(['kind', 'key'])
    .where('session_id', '=', sessionId)
    .orderBy('created_at')
    .execute();
}

function sessionOf(sessionId: string): Promise<SessionDetail> {
  return stack.api
    .json<unknown>('GET', `/api/sessions/${sessionId}`)
    .then((body) => SessionDetailSchema.parse(body));
}

function detailOf(sessionId: string): Promise<PullRequestDetail> {
  return stack.api
    .json<unknown>('GET', `/api/sessions/${sessionId}/pull-request`)
    .then((body) => PullRequestDetailSchema.parse(body));
}

async function cardOf(sessionId: string): Promise<BoardCard | undefined> {
  const board = BoardSchema.parse(
    await stack.api.json<Board>('GET', `/api/projects/${project.id}/board`),
  );
  return board.columns
    .flatMap((column) => column.cards)
    .find((card) => card.sessionId === sessionId);
}

/**
 * Plays the runner's part of an automatic fix: takes the prompt, writes its
 * `user.message` and the turn, and lets the server project each step.
 */
async function runFix(
  worker: Worker,
  complete = true,
): Promise<Extract<RunnerCommand, { kind: 'session.prompt' }>> {
  const prompt = await worker.runner.nextCommand('session.prompt');
  const turnId = `turn-${String(worker.seq)}`;
  await emit(worker, [
    {
      type: 'user.message',
      payload: { commandId: prompt.commandId, text: prompt.text, source: prompt.source },
    },
    { type: 'turn.started', payload: { turnId, commandId: prompt.commandId } },
  ]);
  if (complete) {
    await emit(worker, [
      { type: 'turn.completed', payload: { turnId, stopReason: 'end_turn', usage: null } },
    ]);
  }
  await pass(worker.id);
  return prompt;
}

/** Requests the server made about one pull request: it, its lists, the checks of its head. */
function callsAbout(pull: FakePullRequest): FakeRequest[] {
  const prefix = `/repos/acme/widgets/pulls/${String(pull.number)}`;
  return fake.requests.filter(
    (request) =>
      request.path === prefix ||
      request.path.startsWith(`${prefix}/`) ||
      request.path.includes(`/commits/${pull.head.sha}/`),
  );
}

/** Merges a pull request on the fake host. */
function merge(pull: FakePullRequest): void {
  pull.state = 'closed';
  pull.merged = true;
  pull.closedAt = new Date(fake.now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  pull.mergedAt = pull.closedAt;
}

function signed(body: string, secret = WEBHOOK_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function deliver(
  event: string,
  payload: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  // Spacing a JSON parser would not reproduce: the signature covers these bytes.
  const body = JSON.stringify(payload, null, 3);
  return fetch(`${stack.server.url}/api/webhooks/github`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': randomUUID(),
      'x-hub-signature-256': signed(body),
      ...headers,
    },
    body,
  });
}

beforeAll(async () => {
  fake = await FakeGitHub.start({ webOrigin: WEB });
  fake.addInstallation({ account: 'acme' });
  widgets = fake.addRepository({ owner: 'acme', name: 'widgets' });
  // Before the server's first installation token, which lists the repositories it covers.
  gizmos = fake.addRepository({ owner: 'acme', name: 'gizmos' });
  sprockets = fake.addRepository({ owner: 'acme', name: 'sprockets' });
  // Everything the server logs, at the most verbose level, for the last test.
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  database = await createTestDatabase();
  config = testConfig(database.url, {
    ORCH_LOG_LEVEL: 'debug',
    ORCH_GITHUB_APP_ID: fake.appId,
    ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem.trim().replaceAll('\n', '\\n'),
    ORCH_GITHUB_API_URL: fake.url,
    // The host of the repositories: only a connection on it serves them.
    ORCH_GITHUB_HOST: 'github.example',
    ORCH_GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    ORCH_PUSH_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
  });
  sandboxes = new StubSandboxProvider();
  stack = await boot();
  await grantTestRepository(stack.api);
  project = await stack.api.json<Project>('POST', '/api/projects', {
    name: 'widgets',
    repoUrl: REPO_URL,
  });
});

beforeEach(async () => {
  // The pull requests of earlier tests are left alone: a dispatcher pass only
  // syncs what the running test made due.
  await stack.db.updateTable('pull_requests').set({ next_sync_at: null }).execute();
});

afterAll(async () => {
  await stack.server.close();
  vi.restoreAllMocks();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
  await fake.close();
});

describe('discovery and the stored copy', () => {
  it('finds the open pull request of a session branch, links it and tells the runner once', async () => {
    const worker = await startWorker('speed trap');
    expect(worker.branch).toBe('orch/speed-trap/root');
    const stream = new SseReader();
    await stream.open(
      `${stack.server.url}/api/sessions/${worker.id}/stream`,
      stack.api.cookieHeader,
    );
    const projectStream = new ProjectSseReader();
    await projectStream.open(
      `${stack.server.url}/api/projects/${project.id}/stream`,
      stack.api.cookieHeader,
    );
    try {
      // Nothing on the host yet: the session is followed, and has no pull request.
      const empty = await syncNow(worker.id);
      expect(empty).toMatchObject({
        host: 'github',
        repo_owner: 'acme',
        repo_name: 'widgets',
        number: null,
        sync_error: null,
      });
      expect(empty.repository_checked_at).not.toBeNull();
      expect(empty.next_sync_at).not.toBeNull();
      expect((await sessionOf(worker.id)).pullRequest).toBeNull();
      expect(
        (await stack.api.request('GET', `/api/sessions/${worker.id}/pull-request`)).status,
      ).toBe(404);
      expect(await cardOf(worker.id)).toMatchObject({ stage: 'building', state: 'idle' });
      await waitFor(() => (stream.pullRequests.length > 0 ? true : undefined), 'the first frame');
      expect(stream.pullRequests).toEqual([null]);

      // Someone opens a pull request for the branch, outside the product.
      const pull = openPull(worker.branch, { title: 'feat: speed trap', user: 'cctf-maintainer' });
      const sha = pull.head.sha;
      fake.addCommit(pull, { message: 'feat: add the challenge\n\nDetails.', sha });
      fake.addCheckRun(widgets, sha, { name: 'build', status: 'in_progress' });
      fake.addStatus(widgets, sha, { context: 'ci/legacy', state: 'success' });
      fake.addReview(pull, { user: 'octocat', state: 'COMMENTED', body: 'Looks promising.' });

      const row = await syncNow(worker.id);
      expect(row).toMatchObject({
        number: pull.number,
        link_origin: 'detected',
        host_state: 'open',
      });
      const detail = await detailOf(worker.id);
      expect(detail).toMatchObject({
        host: 'github',
        repository: { owner: 'acme', name: 'widgets' },
        number: pull.number,
        url: `${WEB}/acme/widgets/pull/${String(pull.number)}`,
        title: 'feat: speed trap',
        state: 'open',
        draft: false,
        author: 'cctf-maintainer',
        head: { ref: worker.branch, sha },
        base: { ref: 'main' },
        changedFiles: 1,
        additions: 10,
        deletions: 2,
        commitCount: 1,
        commits: [
          {
            sha,
            subject: 'feat: add the challenge',
            authorName: 'Mona Lisa',
            url: `${WEB}/acme/widgets/commit/${sha}`,
          },
        ],
        checks: {
          state: 'pending',
          items: [
            { name: 'build', state: 'pending' },
            { name: 'ci/legacy', state: 'passing', url: null },
          ],
        },
        reviews: {
          state: 'required',
          items: [
            { source: 'host', author: 'octocat', state: 'commented', summary: 'Looks promising.' },
          ],
        },
        mergeability: { state: 'mergeable', hostState: 'clean' },
        autoFixInProgress: false,
        closedAt: null,
        mergedAt: null,
      });
      // The card and the panel come from the same reading.
      const session = await sessionOf(worker.id);
      expect(session.pullRequest).toEqual(toSessionPullRequest(detail));
      expect(await cardOf(worker.id)).toMatchObject({
        stage: 'in_review',
        state: 'checks_running',
        pullRequest: { number: pull.number },
      });

      // Both streams learn it without being asked.
      await waitFor(
        () => (stream.pullRequests.some((frame) => frame !== null) ? true : undefined),
        'the pull-request frame',
      );
      expect(PullRequestDetailSchema.parse(stream.pullRequests.at(-1))).toMatchObject({
        number: pull.number,
      });
      await waitFor(
        () =>
          projectStream
            .of<ProjectSessionFrame>('session')
            .some((frame) => frame.session.pullRequest?.number === pull.number)
            ? true
            : undefined,
        'the session frame of the project stream',
      );

      // The runner is told once, so the timeline shows "Linked PR".
      expect(await worker.runner.nextCommand('session.link_pull_request')).toMatchObject({
        requestId: null,
        origin: 'detected',
        number: pull.number,
        title: 'feat: speed trap',
        draft: false,
        headRef: worker.branch,
        baseRef: 'main',
      });
      await syncNow(worker.id);
      expect(await commandsOf(worker.id, 'session.link_pull_request')).toHaveLength(1);
      expect(await actionsOf(worker.id)).toEqual([{ kind: 'link', key: String(pull.number) }]);
    } finally {
      await stream.close();
      await projectStream.close();
      await worker.runner.close();
    }
  });

  it('links nothing for another branch, a closed pull request or a fork', async () => {
    const session = await createSession('lonely');
    const branch = session.branch ?? '';
    openPull('orch/someone-else/root');
    openPull(branch, { state: 'closed' });
    const fork = openPull(branch);
    fork.head.owner = 'stranger';
    const row = await syncNow(session.id);
    expect(row.number).toBeNull();
    expect((await sessionOf(session.id)).pullRequest).toBeNull();
    // The newest open pull request of the branch is the one that counts.
    openPull(branch, { title: 'first' });
    const latest = openPull(branch, { title: 'second' });
    expect((await syncNow(session.id)).number).toBe(latest.number);
  });

  it('tells a runner without the capability nothing, and a later one once', async () => {
    const worker = await startWorker('old runner', []);
    try {
      const pull = openPull(worker.branch);
      expect((await syncNow(worker.id)).number).toBe(pull.number);
      expect(await commandsOf(worker.id, 'session.link_pull_request')).toEqual([]);
      expect(await actionsOf(worker.id)).toEqual([]);
      // The link lives in the rows all the same.
      expect((await sessionOf(worker.id)).pullRequest?.number).toBe(pull.number);

      await reconnect(worker, RUNNER);
      await syncNow(worker.id);
      await syncNow(worker.id);
      expect(await commandsOf(worker.id, 'session.link_pull_request')).toHaveLength(1);
    } finally {
      await worker.runner.close();
    }
  });

  it('shows a pull request another request linked at once, and does not announce it twice', async () => {
    const worker = await startWorker('linked by request');
    const announce = vi.spyOn(stack.pullRequests, 'announce');
    try {
      await syncNow(worker.id);
      const pull = openPull(worker.branch, { title: 'opened by the server' });
      const provider = stack.server.app.get<GitHostProvider>(GIT_HOST_PROVIDER);
      const opened = await provider.getPullRequest({ owner: 'acme', name: 'widgets' }, pull.number);
      const commandId = randomUUID();
      const published = await stack.db.transaction().execute(async (tx) => {
        // What the route that opens a pull request does: its own command, then the link.
        await stack.pullRequests.lockChanges(tx);
        await tx
          .insertInto('runner_commands')
          .values({
            id: commandId,
            sandbox_id: worker.sandboxId,
            session_id: worker.id,
            kind: 'session.link_pull_request',
            command: JSON.stringify({
              commandId,
              sessionId: worker.id,
              kind: 'session.link_pull_request',
              requestId: null,
              origin: 'user',
              number: pull.number,
              title: opened.title,
              draft: false,
              headRef: worker.branch,
              baseRef: 'main',
            }),
            error: null,
            acked_at: null,
          })
          .execute();
        return stack.pullRequests.link(tx, {
          sessionId: worker.id,
          host: 'github',
          repository: { owner: 'acme', name: 'widgets' },
          origin: 'user',
          pull: opened,
          commandId,
        });
      });
      // Before any sync: the summary and the detail are there.
      expect((await sessionOf(worker.id)).pullRequest).toMatchObject({
        number: pull.number,
        state: 'open',
        checks: 'none',
        review: 'required',
      });
      expect(await detailOf(worker.id)).toMatchObject({
        title: 'opened by the server',
        commits: [],
      });
      // The link is announced like one the sync finds, and published after the commit.
      expect(announce.mock.calls.map(([, ...args]) => args)).toEqual([
        [worker.id, pull.number, ['linked']],
      ]);
      const stream = new SseReader();
      await stream.open(
        `${stack.server.url}/api/sessions/${worker.id}/stream`,
        stack.api.cookieHeader,
      );
      try {
        await waitFor(() => (stream.pullRequests.length > 0 ? true : undefined), 'the frame');
        const frames = stream.pullRequests.length;
        published();
        // Same detail as on connect: the signal re-reads, the frame is not repeated.
        await waitFor(() => (stream.statuses.length > 1 ? true : undefined), 'the status frame');
        expect(stream.pullRequests).toHaveLength(frames);
      } finally {
        await stream.close();
      }

      fake.addCommit(pull, { message: 'one', sha: pull.head.sha });
      const row = await syncNow(worker.id);
      expect(row).toMatchObject({ number: pull.number, link_origin: 'user' });
      expect((await detailOf(worker.id)).commits).toHaveLength(1);
      const links = await commandsOf(worker.id, 'session.link_pull_request');
      expect(links.map((command) => command.origin)).toEqual(['user']);
    } finally {
      announce.mockRestore();
      await worker.runner.close();
    }
  });

  it('starts auto-review from the synced head and combines the completed review with host reviews', async () => {
    const worker = await startWorker('sync with built-in review');
    let reviewer: FakeRunner | undefined;
    try {
      await stack.api.json('PATCH', `/api/sessions/${worker.id}`, {
        automation: { autoReview: true },
      });
      const pull = openPull(worker.branch);
      fake.addReview(pull, { user: 'octocat', state: 'COMMENTED' });
      await syncNow(worker.id);
      const history = SessionReviewsSchema.parse(
        await stack.api.json('GET', `/api/sessions/${worker.id}/reviews`),
      );
      expect(history.runs).toHaveLength(1);
      const run = history.runs[0]!;
      expect(run).toMatchObject({
        trigger: 'auto',
        headCommit: pull.head.sha,
        pullRequestNumber: pull.number,
      });
      const reviewerId = run.reviewerSessionId!;
      await waitForSandboxStart(stack.api, reviewerId);
      const { sandboxId } = await sessionOf(reviewerId);
      reviewer = new FakeRunner(stack.server.url, sandboxId!, sandboxes.tokenOf(sandboxId!));
      await reviewer.connect([], ['reviews']);
      await reviewer.nextCommand('session.attach');
      await reviewer.emit(reviewerId, 2, [
        {
          type: 'session.ready',
          payload: { workdir: '/w', runnerVersion: 'test', driver: 'fake' },
        },
      ]);
      const prompt = await reviewer.nextCommand('session.prompt');
      await reviewer.emit(reviewerId, 3, [
        { type: 'turn.started', payload: { turnId: 'review', commandId: prompt.commandId } },
        {
          type: 'review.submitted',
          payload: {
            reviewId: run.id,
            turnId: 'review',
            verdict: 'approved',
            summary: 'Looks good.',
            comments: [],
          },
        },
      ]);
      const firstReading = await existingRow(worker.id);
      const completed = await syncNow(worker.id);
      expect(completed.etags.parts).toEqual(firstReading.etags.parts);
      const { reviews } = await detailOf(worker.id);
      expect(reviews.state).toBe('approved');
      expect(reviews.items.find((review) => review.source === 'host')).toMatchObject({
        author: 'octocat',
      });
      expect(reviews.items.find((review) => review.source === 'built_in')).toMatchObject({
        id: run.id,
        commitSha: pull.head.sha,
      });
      expect(await cardOf(worker.id)).toMatchObject({ stage: 'ready', state: 'approved' });
    } finally {
      await reviewer?.close();
      await worker.runner.close();
    }
  });

  it('announces what happens to the pull request, once each, and reads it back from the copy', async () => {
    const session = await createSession('changes');
    const seen: string[][] = [];
    const announce = vi
      .spyOn(stack.pullRequests, 'announce')
      .mockImplementation((_tx, sessionId, _number, changes) => {
        if (sessionId === session.id && changes.length > 0) seen.push([...changes]);
        return Promise.resolve([]);
      });
    try {
      await syncNow(session.id);
      expect(await stack.pullRequests.find(stack.db, session.id)).toBeNull();
      const pull = openPull(session.branch ?? '', { draft: true, title: 'wip: changes' });
      await syncNow(session.id);
      expect(seen).toEqual([['linked']]);
      expect(await stack.pullRequests.find(stack.db, session.id)).toEqual({
        number: pull.number,
        title: 'wip: changes',
        state: 'draft',
        draft: true,
        headCommit: pull.head.sha,
      });
      // Nothing happened: nothing is announced.
      await syncNow(session.id);
      fake.addCheckRun(widgets, pull.head.sha, { name: 'build' });
      await syncNow(session.id);
      expect(seen).toHaveLength(1);

      pull.draft = false;
      await syncNow(session.id);
      const head = push(pull);
      await syncNow(session.id);
      expect(await stack.pullRequests.find(stack.db, session.id)).toMatchObject({
        state: 'open',
        draft: false,
        headCommit: head,
      });
      // Marked ready and pushed to between two readings: both are told.
      pull.draft = true;
      await syncNow(session.id);
      pull.draft = false;
      push(pull);
      await syncNow(session.id);
      pull.state = 'closed';
      await syncNow(session.id);
      expect(seen).toEqual([
        ['linked'],
        ['ready'],
        ['head_changed'],
        ['ready', 'head_changed'],
        ['closed'],
      ]);

      // Another pull request of the branch, merged before it is read a second time.
      const second = openPull(session.branch ?? '');
      await syncNow(session.id);
      merge(second);
      await syncNow(session.id);
      await syncNow(session.id);
      expect(seen.slice(5)).toEqual([['linked'], ['merged']]);
      expect(await stack.pullRequests.find(stack.db, session.id)).toMatchObject({
        number: second.number,
        state: 'merged',
      });
    } finally {
      announce.mockRestore();
    }
  });

  it('serves the Activity section from the session log', async () => {
    const worker = await startWorker('activity');
    try {
      const entries = (): Promise<ActivityEntry[]> =>
        stack.api.json<ActivityEntry[]>('GET', `/api/sessions/${worker.id}/activity`);
      expect(await entries()).toMatchObject([{ kind: 'state', verb: 'Idle', current: true }]);

      const sha = 'c'.repeat(40);
      await emit(worker, [
        { type: 'workspace.ready', payload: { path: '/w', repoUrl: REPO_URL, commit: null } },
        {
          type: 'branch.created',
          payload: { branch: worker.branch, baseBranch: 'main', baseCommit: null },
        },
        {
          type: 'branch.pushed',
          payload: {
            branch: worker.branch,
            headCommit: sha,
            previousCommit: null,
            forced: false,
            commitCount: 1,
            commits: [{ sha, subject: 'feat: the first commit', authoredAt: null, replaces: null }],
          },
        },
        // A prompt the user typed is not an activity row.
        { type: 'user.message', payload: { commandId: randomUUID(), text: 'keep going' } },
      ]);
      const pull = openPull(worker.branch);
      fake.addCheckRun(widgets, pull.head.sha, { name: 'build', conclusion: 'failure' });
      await syncNow(worker.id);
      // The runner writes what the server's commands tell it.
      const link = await worker.runner.nextCommand('session.link_pull_request');
      await emit(worker, [
        {
          type: 'pull_request.linked',
          payload: {
            commandId: link.commandId,
            requestId: link.requestId,
            origin: link.origin,
            number: link.number,
            title: link.title,
            draft: link.draft,
            headRef: link.headRef,
            baseRef: link.baseRef,
          },
        },
      ]);
      await runFix(worker);

      const rows = await entries();
      expect(rows.map((row) => [row.kind, row.verb, row.detail])).toEqual([
        ['state', 'Idle', null],
        ['auto_fix', 'Fixing CI failures', 'build'],
        ['pull_request_linked', `Linked PR #${String(pull.number)}`, null],
        ['committed', 'Committed', 'feat: the first commit'],
        ['branch_created', 'Created branch', worker.branch],
        ['workspace_created', 'Created workspace', null],
      ]);
      expect(rows[0]?.current).toBe(true);
      expect(
        await stack.api.json<ActivityEntry[]>('GET', `/api/sessions/${worker.id}/activity?limit=2`),
      ).toHaveLength(2);
      for (const limit of ['0', '51', 'many']) {
        expect(
          (await stack.api.request('GET', `/api/sessions/${worker.id}/activity?limit=${limit}`))
            .status,
          limit,
        ).toBe(400);
      }
    } finally {
      await worker.runner.close();
    }
  });

  it('follows no session without a branch, and reads nothing for a repository elsewhere', async () => {
    const reviewer = await createSession('a reviewer', { role: 'reviewer' });
    const chat = await stack.api.json<SessionDetail>('POST', '/api/sessions', { name: 'chat' });
    const elsewhere = await stack.api.json<Project>('POST', '/api/projects', {
      name: 'elsewhere',
      repoUrl: 'https://git.example.org/acme/widgets',
    });
    const nested = await stack.api.json<Project>('POST', '/api/projects', {
      name: 'nested',
      repoUrl: 'https://github.example/group/subgroup/project',
    });
    const other = await stack.api.json<SessionDetail>('POST', '/api/sessions', {
      name: 'other host',
      projectId: elsewhere.id,
    });
    const deep = await stack.api.json<SessionDetail>('POST', '/api/sessions', {
      name: 'nested path',
      projectId: nested.id,
    });
    // The same owner, name and branch exist on the configured host.
    openPull(other.branch ?? '');

    const asked = fake.requests.length;
    const row = await syncNow(other.id);
    expect(row).toMatchObject({
      number: null,
      sync_error_kind: 'unsupported',
      sync_error: 'The repository is not on the configured git host',
      sync_failures: 1,
    });
    // Nothing asked of any host; looked at again after a minute (no
    // connection serves it now; one may later).
    expect(fake.requests).toHaveLength(asked);
    expect(retryIn(row)).toBeGreaterThanOrEqual(UNSERVED_RETRY_BASE_MS - 1_000);
    expect(retryIn(row)).toBeLessThanOrEqual(UNSERVED_RETRY_BASE_MS + 1_000);
    // Doubling with each look, up to an hour.
    const again = await syncNow(other.id);
    expect(again).toMatchObject({ sync_error_kind: 'unsupported', sync_failures: 2 });
    expect(retryIn(again)).toBeGreaterThanOrEqual(2 * UNSERVED_RETRY_BASE_MS - 1_000);
    expect(retryIn(again)).toBeLessThanOrEqual(2 * UNSERVED_RETRY_BASE_MS + 1_000);
    expect((await sessionOf(other.id)).pullRequest).toBeNull();
    expect(await rowOf(reviewer.id)).toBeUndefined();
    expect(await rowOf(chat.id)).toBeUndefined();
    expect(await rowOf(deep.id)).toMatchObject({
      repo_owner: null,
      next_sync_at: null,
      sync_error_kind: 'unsupported',
    });
  });

  it('syncs a repository whose connection committed after a sync found none', async () => {
    const late = await stack.api.json<Project>('POST', '/api/projects', {
      name: 'late host',
      repoUrl: 'https://late.example.org/acme/tool',
    });
    const session = await stack.api.json<SessionDetail>('POST', '/api/sessions', {
      name: 'late host',
      projectId: late.id,
    });
    const connectionId = randomUUID();
    const values = {
      id: connectionId,
      provider: 'github',
      vcs: 'git',
      base_url: 'https://late.example.org',
      display_name: 'late',
      status: 'connected' as const,
      status_reason: null,
      details: JSON.stringify({ appId: connectionId }),
      capabilities: JSON.stringify(['change_requests']),
      limitations: JSON.stringify([]),
      reach: null,
    };
    // The connection's transaction begins, waits (as for the connections
    // lock), and commits only after a sync found no connection.
    await stack.db.transaction().execute(async (tx) => {
      await tx.insertInto('source_control_connections').values(values).execute();
      const unserved = await syncNow(session.id);
      expect(unserved).toMatchObject({ sync_error_kind: 'unsupported', sync_failures: 1 });
      expect(retryIn(unserved)).toBeGreaterThan(30_000);
    });
    try {
      await grantTestRepository(stack.api, connectionId, 'acme/tool');
      const stored = await stack.db
        .selectFrom('source_control_connections')
        .select('updated_at')
        .where('id', '=', connectionId)
        .executeTakeFirstOrThrow();
      // Its change is older than the result it must undo.
      expect(stored.updated_at.getTime()).toBeLessThan(
        (await existingRow(session.id)).sync_error_at?.getTime() ?? 0,
      );
      // The next dispatcher pass sees it serve the repository and reads it
      // through it (this connection has no key: its client is refused).
      await stack.sync.tick();
      await settle(session.id);
      expect(await existingRow(session.id)).toMatchObject({ sync_error_kind: 'unauthorized' });
    } finally {
      await stack.db
        .deleteFrom('source_control_connections')
        .where('id', '=', connectionId)
        .execute();
    }
  });

  it('reads a row an earlier release left unread once a connection serves it', async () => {
    const legacy = await stack.api.json<Project>('POST', '/api/projects', {
      name: 'legacy host',
      repoUrl: 'https://legacy.example.org/acme/tool',
    });
    const session = await stack.api.json<SessionDetail>('POST', '/api/sessions', {
      name: 'legacy host',
      projectId: legacy.id,
    });
    await syncNow(session.id);
    // What the release before connections stored: the same error, never read again.
    await sql`update pull_requests set next_sync_at = null, sync_failures = 0 where session_id = ${session.id}`.execute(
      stack.db,
    );
    const connectionId = randomUUID();
    await stack.db
      .insertInto('source_control_connections')
      .values({
        id: connectionId,
        provider: 'github',
        vcs: 'git',
        base_url: 'https://legacy.example.org',
        display_name: 'legacy',
        status: 'connected',
        status_reason: null,
        details: JSON.stringify({ appId: connectionId }),
        capabilities: JSON.stringify(['change_requests']),
        limitations: JSON.stringify([]),
        reach: null,
      })
      .execute();
    try {
      await grantTestRepository(stack.api, connectionId, 'acme/tool');
      await stack.sync.tick();
      await settle(session.id);
      // Read through the connection (it has no key: its client is refused).
      expect(await existingRow(session.id)).toMatchObject({ sync_error_kind: 'unauthorized' });
    } finally {
      await stack.db
        .deleteFrom('source_control_connections')
        .where('id', '=', connectionId)
        .execute();
    }
  });

  it('wakes no repository for a connection that does not follow change requests', async () => {
    const other = await stack.api.json<Project>('POST', '/api/projects', {
      name: 'checks only',
      repoUrl: 'https://checks.example.org/acme/tool',
    });
    const session = await stack.api.json<SessionDetail>('POST', '/api/sessions', {
      name: 'checks only',
      projectId: other.id,
    });
    const before = await syncNow(session.id);
    const connectionId = randomUUID();
    await stack.db
      .insertInto('source_control_connections')
      .values({
        id: connectionId,
        provider: 'github',
        vcs: 'git',
        base_url: 'https://checks.example.org',
        display_name: 'checks only',
        status: 'connected',
        status_reason: null,
        details: JSON.stringify({ appId: connectionId }),
        capabilities: JSON.stringify(['checks']),
        limitations: JSON.stringify([]),
        reach: null,
      })
      .execute();
    try {
      await grantTestRepository(stack.api, connectionId, 'acme/tool');
      await stack.sync.tick();
      expect(await existingRow(session.id)).toMatchObject({
        sync_error_kind: 'unsupported',
        next_sync_at: before.next_sync_at,
      });
    } finally {
      await stack.db
        .deleteFrom('source_control_connections')
        .where('id', '=', connectionId)
        .execute();
    }
  });
});

describe('state mapping onto the protocol enums', () => {
  let sessionId: string;
  let pull: FakePullRequest;
  let worker: Worker;

  beforeAll(async () => {
    // A started worker, so its card shows the state of its pull request; its
    // runner takes no prompt, so nothing is fixed behind the test's back.
    worker = await startWorker('mapping', []);
    sessionId = worker.id;
    pull = openPull(worker.branch);
    await syncNow(sessionId);
  });

  afterAll(async () => {
    await worker.runner.close();
  });

  /** Syncs and checks that the card, the summary and the detail agree. */
  async function read(): Promise<PullRequestDetail> {
    await syncNow(sessionId);
    const detail = await detailOf(sessionId);
    expect((await sessionOf(sessionId)).pullRequest).toEqual(toSessionPullRequest(detail));
    return detail;
  }

  it('maps check runs and commit statuses, and combines them', async () => {
    expect((await read()).checks).toEqual({ state: 'none', items: [] });
    const sha = pull.head.sha;
    const run = fake.addCheckRun(widgets, sha, { name: 'build', status: 'queued' });
    const cases: [status: string, conclusion: string | null, item: string, combined: string][] = [
      ['queued', null, 'pending', 'pending'],
      ['in_progress', null, 'pending', 'pending'],
      ['completed', 'success', 'passing', 'passing'],
      ['completed', 'skipped', 'skipped', 'passing'],
      ['completed', 'neutral', 'skipped', 'passing'],
      ['completed', 'failure', 'failing', 'failing'],
      ['completed', 'cancelled', 'failing', 'failing'],
      ['completed', 'timed_out', 'failing', 'failing'],
      ['completed', 'action_required', 'failing', 'failing'],
      ['completed', 'stale', 'failing', 'failing'],
      ['completed', 'something_new', 'failing', 'failing'],
    ];
    for (const [status, conclusion, item, combined] of cases) {
      run.status = status;
      run.conclusion = conclusion;
      const { checks } = await read();
      expect(checks, `${status}/${String(conclusion)}`).toEqual({
        state: combined,
        items: [{ name: 'build', state: item, url: `${WEB}/acme/widgets/runs/${String(run.id)}` }],
      });
    }
    run.conclusion = 'success';
    const statuses: [state: string, item: string, combined: string][] = [
      ['pending', 'pending', 'pending'],
      ['success', 'passing', 'passing'],
      ['failure', 'failing', 'failing'],
      ['error', 'failing', 'failing'],
    ];
    for (const [state, item, combined] of statuses) {
      fake.addStatus(widgets, sha, {
        context: 'ci/legacy',
        state,
        targetUrl: 'https://ci.example/1',
      });
      const { checks } = await read();
      expect(checks.state, state).toBe(combined);
      expect(checks.items[1], state).toEqual({
        name: 'ci/legacy',
        state: item,
        url: 'https://ci.example/1',
      });
    }
    // One check still runs while another failed: failing wins.
    fake.addCheckRun(widgets, sha, { name: 'lint', status: 'in_progress' });
    expect((await read()).checks.state).toBe('failing');
    expect(await cardOf(sessionId)).toMatchObject({ stage: 'validating', state: 'checks_failed' });
  });

  it('maps reviews to the review state', async () => {
    // A new head commit without checks, so the review decides the card.
    push(pull);
    expect((await read()).reviews).toEqual({ state: 'required', items: [] });
    expect(await cardOf(sessionId)).toMatchObject({ stage: 'in_review', state: 'awaiting_review' });

    fake.addReview(pull, { user: 'alice', state: 'COMMENTED', body: 'A remark.' });
    fake.addReview(pull, { user: 'bob', state: 'PENDING' });
    let { reviews } = await read();
    expect(reviews.state).toBe('required');
    expect(
      reviews.items.map((review) => [review.author, review.state, review.submittedAt === null]),
    ).toEqual([
      ['alice', 'commented', false],
      ['bob', 'pending', true],
    ]);

    const changes = fake.addReview(pull, { user: 'alice', state: 'CHANGES_REQUESTED' });
    ({ reviews } = await read());
    expect(reviews.state).toBe('changes_requested');
    expect(reviews.items.at(-1)).toMatchObject({
      id: String(changes.id),
      source: 'host',
      author: 'alice',
      state: 'changes_requested',
      commitSha: pull.head.sha,
      url: `${WEB}/acme/widgets/pull/${String(pull.number)}#pullrequestreview-${String(changes.id)}`,
    });
    expect(await cardOf(sessionId)).toMatchObject({
      stage: 'in_review',
      state: 'changes_requested',
    });

    // The host's clock moves on: a later review is the reviewer's latest decision.
    fake.advance(60_000);
    fake.addReview(pull, { user: 'alice', state: 'APPROVED' });
    expect((await read()).reviews.state).toBe('approved');
    expect(await cardOf(sessionId)).toMatchObject({ stage: 'ready', state: 'approved' });

    fake.advance(60_000);
    fake.addReview(pull, { user: 'carol', state: 'CHANGES_REQUESTED' });
    expect((await read()).reviews.state).toBe('changes_requested');

    // A dismissed review withdraws its author's decision.
    fake.advance(60_000);
    fake.addReview(pull, { user: 'carol', state: 'DISMISSED' });
    expect((await read()).reviews.state).toBe('approved');
    fake.advance(60_000);
    fake.addReview(pull, { user: 'alice', state: 'DISMISSED' });
    ({ reviews } = await read());
    expect(reviews.state).toBe('required');
    expect(reviews.items.map((review) => review.state)).toEqual([
      'commented',
      'pending',
      'changes_requested',
      'approved',
      'changes_requested',
      'dismissed',
      'dismissed',
    ]);
  });

  it('maps mergeability with the host’s reason', async () => {
    const cases: [mergeable: boolean, hostState: string, state: string, reason: string][] = [
      [true, 'clean', 'mergeable', 'clean'],
      [true, 'has_hooks', 'mergeable', 'clean'],
      [true, 'unstable', 'mergeable', 'unstable'],
      [true, 'blocked', 'mergeable', 'blocked'],
      [true, 'behind', 'mergeable', 'behind'],
      [true, 'draft', 'mergeable', 'draft'],
      [true, 'brand_new_state', 'mergeable', 'unknown'],
      [false, 'dirty', 'conflicting', 'conflicting'],
    ];
    for (const [mergeable, hostState, state, reason] of cases) {
      pull.mergeable = mergeable;
      pull.mergeableState = hostState;
      expect((await read()).mergeability, hostState).toEqual({ state, hostState: reason });
    }
    expect(await cardOf(sessionId)).toMatchObject({ stage: 'validating', state: 'not_mergeable' });
    // The host has not computed it yet.
    pull.mergeabilityComputed = false;
    pull.updatedAt = new Date(fake.now()).toISOString();
    expect((await read()).mergeability).toEqual({ state: 'unknown', hostState: 'unknown' });
    pull.mergeable = true;
    pull.mergeableState = 'clean';
    expect((await read()).mergeability).toEqual({ state: 'mergeable', hostState: 'clean' });
  });

  it('maps the pull request state, the draft flag and the end of the sync', async () => {
    pull.draft = true;
    let detail = await read();
    expect(detail).toMatchObject({ state: 'draft', draft: true });
    expect(await cardOf(sessionId)).toMatchObject({ stage: 'building' });
    pull.draft = false;
    expect(await read()).toMatchObject({ state: 'open', draft: false });
    expect((await existingRow(sessionId)).next_sync_at).not.toBeNull();

    pull.state = 'closed';
    pull.closedAt = new Date(fake.now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
    detail = await read();
    expect(detail).toMatchObject({ state: 'closed', mergedAt: null });
    expect(detail.closedAt).not.toBeNull();
    expect(await cardOf(sessionId)).toMatchObject({ stage: 'building', state: 'closed' });
    // Closed: the sync stops after checking the branch once for a successor.
    await pass(sessionId);
    expect((await existingRow(sessionId)).next_sync_at).toBeNull();

    // A closed draft keeps its flag; the state says closed.
    pull.draft = true;
    expect(await read()).toMatchObject({ state: 'closed', draft: true });
    pull.draft = false;

    pull.merged = true;
    pull.mergedAt = pull.closedAt;
    detail = await read();
    expect(detail).toMatchObject({ state: 'merged' });
    expect(detail.mergedAt).not.toBeNull();
    expect(await cardOf(sessionId)).toMatchObject({ stage: 'ready', state: 'merged' });
    expect((await existingRow(sessionId)).next_sync_at).toBeNull();
    // Nothing reads it again until something asks.
    const requests = callsAbout(pull).length;
    await pass(sessionId);
    expect(callsAbout(pull)).toHaveLength(requests);
  });

  it('follows a new pull request of the branch once the linked one was closed', async () => {
    const session = await createSession('second try');
    const first = openPull(session.branch ?? '');
    expect((await syncNow(session.id)).number).toBe(first.number);
    first.state = 'closed';
    expect(await syncNow(session.id)).toMatchObject({ number: first.number, host_state: 'closed' });
    const second = openPull(session.branch ?? '', { title: 'second try' });
    expect(await syncNow(session.id)).toMatchObject({
      number: second.number,
      host_state: 'open',
      link_origin: 'detected',
    });
    expect((await detailOf(session.id)).title).toBe('second try');
  });

  it('finds the next pull request when the merge and the opening reach the same reading', async () => {
    const session = await createSession('merged and reopened at once');
    const first = openPull(session.branch ?? '', { title: 'first' });
    expect(await syncNow(session.id)).toMatchObject({ number: first.number, host_state: 'open' });

    // Before the next reading: the first is merged and a second one is opened.
    // Both deliveries only ask for a sync, and both precede it.
    merge(first);
    const second = openPull(session.branch ?? '', { title: 'second' });
    await stack.pullRequests.requestSync(stack.db, [session.id]);
    await stack.pullRequests.requestSync(stack.db, [session.id]);
    const merged = await syncNow(session.id);
    // That reading still followed the first one, and saw it merged.
    expect(merged).toMatchObject({ number: first.number, state: 'merged' });
    // One more pass searches the branch, without anything asking for it.
    await pass(session.id);
    expect(await existingRow(session.id)).toMatchObject({
      number: second.number,
      host_state: 'open',
      link_origin: 'detected',
    });
    expect((await detailOf(session.id)).title).toBe('second');

    // A pull request that ends without a successor costs that one pass, then nothing.
    const lone = await createSession('merged alone');
    const only = openPull(lone.branch ?? '');
    await syncNow(lone.id);
    merge(only);
    const ended = await syncNow(lone.id);
    expect(ended.state).toBe('merged');
    expect(ended.next_sync_at).not.toBeNull();
    const calls = callsAbout(only).length;
    await pass(lone.id);
    expect(await existingRow(lone.id)).toMatchObject({
      number: only.number,
      state: 'merged',
      next_sync_at: null,
    });
    expect(callsAbout(only).length).toBeGreaterThan(calls);
    const after = callsAbout(only).length;
    await pass(lone.id);
    await pass(lone.id);
    expect(callsAbout(only)).toHaveLength(after);
  });

  it('follows a second pull request of the branch after the first was merged', async () => {
    // "Archive on merge" is off: the worker goes on, on the same branch.
    const worker = await startWorker('second round');
    try {
      const first = openPull(worker.branch, { title: 'first round' });
      expect((await syncNow(worker.id)).number).toBe(first.number);
      merge(first);
      expect(await syncNow(worker.id)).toMatchObject({
        number: first.number,
        state: 'merged',
      });
      await pass(worker.id);
      expect((await existingRow(worker.id)).next_sync_at).toBeNull();
      expect(await cardOf(worker.id)).toMatchObject({ stage: 'ready', state: 'merged' });
      expect((await sessionOf(worker.id)).archivedAt).toBeNull();

      // It pushes again and a second pull request is opened; GitHub says so.
      const second = openPull(worker.branch, { title: 'second round' });
      fake.addCheckRun(widgets, second.head.sha, { name: 'build', conclusion: 'failure' });
      const delivery = await deliver('pull_request', {
        action: 'opened',
        number: second.number,
        pull_request: {
          number: second.number,
          head: { ref: worker.branch, sha: second.head.sha },
        },
        repository: { name: 'widgets', owner: { login: 'acme' } },
      });
      expect(await delivery.json()).toEqual({ accepted: true, sessions: 1 });
      await waitFor(
        async () => ((await existingRow(worker.id)).number === second.number ? true : undefined),
        'the second pull request to be linked',
      );
      await settle(worker.id);
      expect(await existingRow(worker.id)).toMatchObject({
        number: second.number,
        link_origin: 'detected',
        host_state: 'open',
        checks_state: 'failing',
      });
      expect(await existingRow(worker.id).then((row) => row.next_sync_at)).not.toBeNull();
      // On the board again, and the automation works for it.
      expect(await detailOf(worker.id)).toMatchObject({ title: 'second round', state: 'open' });
      expect(await cardOf(worker.id)).toMatchObject({
        stage: 'validating',
        pullRequest: { number: second.number },
      });
      const prompts = await commandsOf(worker.id, 'session.prompt');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.source).toMatchObject({
        kind: 'ci_failure',
        pullRequestNumber: second.number,
        headCommit: second.head.sha,
        attempt: 1,
      });
      const links = await commandsOf(worker.id, 'session.link_pull_request');
      expect(links.map((command) => command.number)).toEqual([first.number, second.number]);

      // Without a new pull request, a merged one that is asked about stays linked.
      const quiet = await createSession('merged and quiet');
      const only = openPull(quiet.branch ?? '');
      await syncNow(quiet.id);
      merge(only);
      await syncNow(quiet.id);
      expect(await syncNow(quiet.id)).toMatchObject({
        number: only.number,
        state: 'merged',
        next_sync_at: null,
      });
    } finally {
      await worker.runner.close();
    }
  });
});

describe('cost and failures', () => {
  it('revalidates with ETags: an unchanged pull request costs no quota and no write', async () => {
    const session = await createSession('etag');
    const pull = openPull(session.branch ?? '');
    fake.addCommit(pull, { message: 'one', sha: pull.head.sha });
    fake.addCheckRun(widgets, pull.head.sha, { name: 'build' });
    const first = await syncNow(session.id);
    expect(Object.keys(first.etags.parts ?? {}).sort()).toEqual([
      'checkRuns',
      'comments',
      'commits',
      'pullRequest',
      'reviews',
      'statuses',
    ]);
    for (const etag of Object.values(first.etags.parts ?? {})) expect(etag).toMatch(/^W\/"/);

    // A mark in the stored copy shows whether a sync writes it again.
    const mark = (): Promise<unknown> =>
      stack.db
        .updateTable('pull_requests')
        .set({ title: 'stored copy' })
        .where('session_id', '=', session.id)
        .execute();
    await mark();
    const quota = fake.rateLimit.remaining;
    const requests = callsAbout(pull).length;
    const second = await syncNow(session.id);
    const polled = callsAbout(pull).slice(requests);
    // The pull request, its commits, check runs, statuses, reviews and comments.
    expect(polled.map((request) => request.status)).toEqual([304, 304, 304, 304, 304, 304]);
    for (const request of polled) expect(request.headers['if-none-match']).toMatch(/^W\/"/);
    expect(fake.rateLimit.remaining).toBe(quota);
    expect(second.etags).toEqual(first.etags);
    expect(second.changed_at).toEqual(first.changed_at);
    expect(second.synced_at?.getTime()).toBeGreaterThan(first.synced_at?.getTime() ?? 0);
    // Same ETags as stored: the copy was left as it is.
    expect(second.title).toBe('stored copy');

    // Only what changed is downloaded and stored again.
    const run = fake.addCheckRun(widgets, pull.head.sha, { name: 'lint', conclusion: 'failure' });
    const before = callsAbout(pull).length;
    const third = await syncNow(session.id);
    expect(
      callsAbout(pull)
        .slice(before)
        .map((request) => request.status),
    ).toEqual([304, 304, 200, 304, 304, 304]);
    expect(third.etags.parts?.checkRuns).not.toBe(first.etags.parts?.checkRuns);
    expect(third.etags.parts?.commits).toBe(first.etags.parts?.commits);
    expect(third.changed_at?.getTime()).toBeGreaterThan(first.changed_at?.getTime() ?? 0);
    expect(third.checks_state).toBe('failing');
    expect(third.title).toBe(pull.title);
    expect(run.name).toBe('lint');

    // After a restart the client has no cached answer: it downloads once,
    // and the stored ETags say that nothing has to be written.
    await restart();
    await mark();
    const afterRestart = callsAbout(pull).length;
    const fourth = await syncNow(session.id);
    const fresh = callsAbout(pull).slice(afterRestart);
    expect(fresh.map((request) => request.status)).toEqual([200, 200, 200, 200, 200, 200]);
    for (const request of fresh) expect(request.headers['if-none-match']).toBeUndefined();
    expect(fourth.etags).toEqual(third.etags);
    expect(fourth.changed_at).toEqual(third.changed_at);
    expect(fourth.updated_at.getTime()).toBeGreaterThan(third.updated_at.getTime());
    expect(fourth.title).toBe('stored copy');

    // A copy in an older format is written again, whatever the ETags say.
    await stack.db
      .updateTable('pull_requests')
      .set({ etags: JSON.stringify({ ...fourth.etags, version: 0 }) })
      .where('session_id', '=', session.id)
      .execute();
    const fifth = await syncNow(session.id);
    expect(fifth.title).toBe(pull.title);
    expect(fifth.etags).toEqual(third.etags);
  });

  it('adapts its period: often while checks run, less when quiet, never once merged', async () => {
    const session = await createSession('periods');
    const pull = openPull(session.branch ?? '');
    const run = fake.addCheckRun(widgets, pull.head.sha, { name: 'build', status: 'in_progress' });
    const delay = (row: PullRequestRow): number =>
      (row.next_sync_at?.getTime() ?? 0) - row.updated_at.getTime();

    const running = await syncNow(session.id);
    expect(delay(running)).toBe(SYNC_PERIODS_MS.fast);
    run.status = 'completed';
    run.conclusion = 'success';
    // Just changed: still often.
    expect(delay(await syncNow(session.id))).toBe(SYNC_PERIODS_MS.fast);
    // An hour without a change, and a session that has been idle as long.
    await stack.db
      .updateTable('pull_requests')
      .set({ changed_at: new Date(Date.now() - 3_600_000) })
      .where('session_id', '=', session.id)
      .execute();
    await stack.db
      .updateTable('sessions')
      .set({ last_activity_at: new Date(Date.now() - 3_600_000) })
      .where('id', '=', session.id)
      .execute();
    expect(delay(await syncNow(session.id))).toBe(SYNC_PERIODS_MS.quiet);
    // The session works again: a push may come.
    await stack.db
      .updateTable('sessions')
      .set({ last_activity_at: new Date() })
      .where('id', '=', session.id)
      .execute();
    expect(delay(await syncNow(session.id))).toBe(SYNC_PERIODS_MS.fast);

    // A dispatched row is out of reach until its job ends or its lease runs out.
    await stack.pullRequests.requestSync(stack.db, [session.id]);
    const worker = vi.spyOn(JobsService.prototype, 'hasPending').mockResolvedValue(true);
    try {
      await stack.sync.tick();
    } finally {
      worker.mockRestore();
    }
    const leased = await existingRow(session.id);
    expect((leased.next_sync_at?.getTime() ?? 0) - Date.now()).toBeGreaterThan(
      SYNC_LEASE_MS - 30_000,
    );

    merge(pull);
    expect((await syncNow(session.id)).state).toBe('merged');
    await pass(session.id);
    expect((await existingRow(session.id)).next_sync_at).toBeNull();
  });

  it('still polls a quiet pull request quickly when another check has already failed', async () => {
    const session = await createSession('mixed check states');
    const pull = openPull(session.branch ?? '');
    fake.addCheckRun(widgets, pull.head.sha, { name: 'build', conclusion: 'failure' });
    fake.addCheckRun(widgets, pull.head.sha, { name: 'tests', status: 'in_progress' });
    expect(await syncNow(session.id)).toMatchObject({ checks_state: 'failing' });

    const idleSince = new Date(Date.now() - 3_600_000);
    await stack.db
      .updateTable('pull_requests')
      .set({ changed_at: idleSince })
      .where('session_id', '=', session.id)
      .execute();
    await stack.db
      .updateTable('sessions')
      .set({ last_activity_at: idleSince })
      .where('id', '=', session.id)
      .execute();

    const quiet = await syncNow(session.id);
    expect(quiet.checks_state).toBe('failing');
    expect(quiet.next_sync_at?.getTime()).toBe(quiet.updated_at.getTime() + SYNC_PERIODS_MS.fast);
  });

  it('looks for a pull request while the session lives, and stops when it ended without one', async () => {
    const worker = await startWorker('no pull request');
    const delay = (row: PullRequestRow): number =>
      (row.next_sync_at?.getTime() ?? 0) - row.updated_at.getTime();
    expect(delay(await syncNow(worker.id))).toBe(SYNC_PERIODS_MS.discoveryActive);
    await stack.db
      .updateTable('sessions')
      .set({ last_activity_at: new Date(Date.now() - 3_600_000) })
      .where('id', '=', worker.id)
      .execute();
    expect(delay(await syncNow(worker.id))).toBe(SYNC_PERIODS_MS.discoveryIdle);

    await stack.api.json('POST', `/api/sessions/${worker.id}/stop`);
    await worker.runner.nextCommand('session.detach');
    await emit(worker, [{ type: 'session.detached', payload: { reason: 'stop_requested' } }]);
    await waitFor(
      async () => ((await sessionOf(worker.id)).status === 'stopped' ? true : undefined),
      'the session to stop',
    );
    await worker.runner.close();
    expect((await syncNow(worker.id)).next_sync_at).toBeNull();
  });

  it('backs off until the rate limit ends, keeps the copy, and recovers', async () => {
    onTestFailed(async () => {
      fake.rateLimit.remaining = fake.rateLimit.limit;
      await restart();
    });
    const session = await createSession('rate limited');
    const pull = openPull(session.branch ?? '');
    fake.addCheckRun(widgets, pull.head.sha, { name: 'build' });
    const good = await syncNow(session.id);
    expect(good.checks_state).toBe('passing');

    // The quota is spent for the next ten minutes.
    const resetAt = Math.floor(fake.now() / 1000) + 600;
    fake.rateLimit.remaining = 0;
    fake.rateLimit.resetAt = resetAt;
    fake.addCheckRun(widgets, pull.head.sha, { name: 'lint', conclusion: 'failure' });
    const requests = fake.requests.length;
    const pullRequests = callsAbout(pull).length;
    const limited = await syncNow(session.id);
    expect(limited).toMatchObject({
      sync_error_kind: 'rate_limited',
      sync_failures: 1,
      // What was known stays.
      checks_state: 'passing',
      number: pull.number,
    });
    expect(limited.sync_error).toContain('rate limited by GitHub until');
    expect(limited.synced_at).toEqual(good.synced_at);
    const wait = (limited.next_sync_at?.getTime() ?? 0) - limited.updated_at.getTime();
    expect(wait).toBeGreaterThan(590_000);
    expect(wait).toBeLessThan(615_000);
    // Authorization resolves the repository first. One refusal there
    // starts the backoff before the server can ask about the pull request.
    expect(fake.requests.slice(requests).map(({ path, status }) => [path, status])).toEqual([
      ['/repos/acme/widgets', 403],
    ]);
    expect(callsAbout(pull)).toHaveLength(pullRequests);
    const asked = fake.requests.length;
    expect((await sessionOf(session.id)).pullRequest?.checks).toBe('passing');

    // Not due: passes dispatch nothing, the host is left alone.
    await pass(session.id);
    await pass(session.id);
    expect(fake.requests).toHaveLength(asked);
    expect((await existingRow(session.id)).updated_at).toEqual(limited.updated_at);

    // The backoff is a row: a restarted server still waits.
    await restart();
    await pass(session.id);
    expect(fake.requests).toHaveLength(asked);

    // A signed delivery about it arrives before the deadline. This server never
    // saw the limit itself: only the row can keep it from asking. The request
    // is remembered, the deadline stays.
    const delivery = await deliver('pull_request', {
      number: pull.number,
      repository: { name: 'widgets', owner: { login: 'acme' } },
    });
    expect(await delivery.json()).toEqual({ accepted: true, sessions: 1 });
    await pass(session.id);
    await stack.pullRequests.requestSync(stack.db, [session.id]);
    await pass(session.id);
    // Not one request, to any endpoint (a new token would be one too).
    expect(fake.requests).toHaveLength(asked);
    const waiting = await existingRow(session.id);
    expect(waiting.next_sync_at).toEqual(limited.next_sync_at);
    expect(waiting.not_before).toEqual(limited.next_sync_at);
    expect(waiting.sync_requested_at?.getTime()).toBeGreaterThan(
      limited.sync_requested_at?.getTime() ?? 0,
    );

    // Simulate the limit ending. Make the row due on the dispatcher's clock.
    fake.rateLimit.remaining = fake.rateLimit.limit;
    await stack.db
      .updateTable('pull_requests')
      .set({ not_before: sql<Date>`now()`, next_sync_at: sql<Date>`now()` })
      .where('session_id', '=', session.id)
      .execute();
    await pass(session.id);
    const recovered = await existingRow(session.id);
    expect(recovered).toMatchObject({
      sync_error: null,
      sync_error_kind: null,
      sync_failures: 0,
      checks_state: 'failing',
      not_before: null,
    });
  });

  it('backs off exponentially while the host fails, and long when it cannot see the repository', async () => {
    const session = await createSession('host down');
    openPull(session.branch ?? '');
    await syncNow(session.id);
    const wait = (row: PullRequestRow): number =>
      (row.next_sync_at?.getTime() ?? 0) - row.updated_at.getTime();

    // Every attempt of the client fails (it retries a GET three times).
    fake.failNext({ path: /\/pulls\/\d+$/, status: 502, times: 8 });
    const first = await syncNow(session.id);
    expect(first).toMatchObject({ sync_error_kind: 'server', sync_failures: 1 });
    expect(wait(first)).toBeGreaterThanOrEqual(ERROR_BACKOFF_BASE_MS);
    expect(wait(first)).toBeLessThan(ERROR_BACKOFF_BASE_MS + 5_000);
    const second = await syncNow(session.id);
    expect(second).toMatchObject({ sync_error_kind: 'server', sync_failures: 2 });
    expect(wait(second)).toBeGreaterThanOrEqual(2 * ERROR_BACKOFF_BASE_MS);
    expect(wait(second)).toBeLessThan(2 * ERROR_BACKOFF_BASE_MS + 5_000);
    expect(await syncNow(session.id)).toMatchObject({ sync_error: null, sync_failures: 0 });

    // A repository the App is not installed on.
    const gadgets = fake.addRepository({ owner: 'acme', name: 'gadgets', installed: false });
    const elsewhere = await stack.api.json<Project>('POST', '/api/projects', {
      name: 'gadgets',
      repoUrl: `${WEB}/acme/gadgets`,
    });
    const blind = await stack.api.json<SessionDetail>('POST', '/api/sessions', {
      name: 'not installed',
      projectId: elsewhere.id,
    });
    const refused = await syncNow(blind.id);
    expect(refused).toMatchObject({ sync_error_kind: 'not_found', sync_failures: 1, number: null });
    expect(wait(refused)).toBeGreaterThanOrEqual(ACCESS_BACKOFF_MS);
    expect(gadgets.pulls).toEqual([]);
  });

  it('keeps a part the App may not read out of the copy, and the rest working', async () => {
    const limited = fake.addInstallation({
      account: 'nochecks',
      permissions: { metadata: 'read', contents: 'write', pull_requests: 'write' },
    });
    const repository = fake.addRepository({ owner: 'nochecks', name: 'tool' });
    expect(limited.repositoryIds.has(repository.id)).toBe(true);
    const tool = await stack.api.json<Project>('POST', '/api/projects', {
      name: 'tool',
      repoUrl: `${WEB}/nochecks/tool`,
    });
    const session = await stack.api.json<SessionDetail>('POST', '/api/sessions', {
      name: 'no checks permission',
      projectId: tool.id,
    });
    fake.addBranch(repository, session.branch ?? '');
    const pull = fake.addPullRequest(repository, { head: session.branch ?? '' });
    fake.addCheckRun(repository, pull.head.sha, { name: 'build', conclusion: 'failure' });
    fake.addReview(pull, { user: 'alice', state: 'APPROVED' });

    const row = await syncNow(session.id);
    expect(row).toMatchObject({
      number: pull.number,
      sync_error: null,
      checks_state: 'none',
      review_state: 'approved',
    });
    expect(row.etags.parts).toMatchObject({ checkRuns: 'unreadable', statuses: 'unreadable' });
    // And it is not written again at every read for that.
    const again = await syncNow(session.id);
    expect(again.changed_at).toEqual(row.changed_at);
  });
});

describe('Automatically fix CI failures', () => {
  it('stores failed checks and their notification when the usage budget blocks fixes and auto review', async () => {
    const worker = await startWorker('ci fix with exhausted budget');
    await setAutomation(worker.id, { autoReview: true });
    const clear = await exhaustProjectBudget(stack.api, stack.db, project.id);
    try {
      const pull = openPull(worker.branch);
      fake.addCheckRun(widgets, pull.head.sha, { name: 'build', conclusion: 'failure' });
      expect(await syncNow(worker.id)).toMatchObject({
        number: pull.number,
        checks_state: 'failing',
        auto_fix_command_id: null,
        sync_error: null,
      });
      expect(await notificationsFor(stack.api, worker.id)).toMatchObject([
        { type: 'ci_failed', description: 'A check failed.' },
      ]);
      expect(await commandsOf(worker.id, 'session.prompt')).toEqual([]);
      expect((await actionsOf(worker.id)).filter(({ kind }) => kind === 'ci_failure')).toEqual([]);
      expect(
        await stack.db
          .selectFrom('review_runs')
          .select('id')
          .where('session_id', '=', worker.id)
          .execute(),
      ).toEqual([]);

      await clear();
      const unblocked = await syncNow(worker.id);
      expect(unblocked.auto_fix_command_id).not.toBeNull();
      expect(await commandsOf(worker.id, 'session.prompt')).toHaveLength(1);
    } finally {
      await clear();
      await worker.runner.close();
    }
  });

  it('stores failed checks without an automatic prompt while a successor starts', async () => {
    const worker = await startWorker('ci during continuation');
    try {
      await startHandoffContinuation(stack.api, worker.runner, worker.id, worker.seq);
      const pull = openPull(worker.branch);
      fake.addCheckRun(widgets, pull.head.sha, { name: 'build', conclusion: 'failure' });

      expect(await syncNow(worker.id)).toMatchObject({
        checks_state: 'failing',
        ci_fix_attempts: 0,
        auto_fix_command_id: null,
      });
      // Only the handoff note request is in the prompt outbox.
      expect(await commandsOf(worker.id, 'session.prompt')).toHaveLength(1);
      expect(await actionsOf(worker.id)).toEqual([{ kind: 'link', key: String(pull.number) }]);
      expect(await notificationsFor(stack.api, worker.id)).toMatchObject([
        { type: 'ci_failed', description: 'A check failed.' },
      ]);
    } finally {
      await worker.runner.close();
    }
  });

  it('prompts the worker once per failing head, shows the fix on the board, and stops after three', async () => {
    const worker = await startWorker('ci fix');
    try {
      const pull = openPull(worker.branch);
      const first = pull.head.sha;
      const run = fake.addCheckRun(widgets, first, { name: 'build', status: 'in_progress' });
      const lint = fake.addCheckRun(widgets, first, { name: 'lint', status: 'in_progress' });
      await syncNow(worker.id);
      expect(await commandsOf(worker.id, 'session.prompt')).toEqual([]);

      // One check failed, another still runs: the prompt waits for the whole picture.
      run.status = 'completed';
      run.conclusion = 'failure';
      run.title = '2 errors';
      run.summary = 'src/a.ts(3,1): error TS2322';
      expect((await syncNow(worker.id)).checks_state).toBe('failing');
      expect(await commandsOf(worker.id, 'session.prompt')).toEqual([]);

      lint.status = 'completed';
      lint.conclusion = 'success';
      fake.addStatus(widgets, first, {
        context: 'ci/legacy',
        state: 'error',
        description: 'Legacy pipeline crashed',
        targetUrl: 'https://ci.example/legacy/7',
      });
      const stored = await syncNow(worker.id);
      const [prompt, ...others] = await commandsOf(worker.id, 'session.prompt');
      expect(others).toEqual([]);
      expect(PromptSourceSchema.parse(prompt?.source)).toEqual({
        kind: 'ci_failure',
        pullRequestNumber: pull.number,
        headCommit: first,
        attempt: 1,
        checks: ['build', 'ci/legacy'],
      });
      // Names, summaries and links of the failing checks.
      expect(prompt?.text).toContain(`pull request #${String(pull.number)}`);
      expect(prompt?.text).toContain(`1. build\n   ${WEB}/acme/widgets/runs/${String(run.id)}`);
      expect(prompt?.text).toContain('2 errors\n   src/a.ts(3,1): error TS2322');
      expect(prompt?.text).toContain(
        '2. ci/legacy\n   https://ci.example/legacy/7\n   Legacy pipeline crashed',
      );
      expect(prompt?.text).not.toContain('lint');
      expect(stored).toMatchObject({
        auto_fix_command_id: prompt?.commandId,
        auto_fix_in_progress: false,
        ci_fix_attempts: 1,
      });
      expect(await actionsOf(worker.id)).toContainEqual({ kind: 'ci_failure', key: first });
      // Stored, not started: the card says what is wrong.
      expect(await cardOf(worker.id)).toMatchObject({
        stage: 'validating',
        state: 'checks_failed',
      });

      // The runner takes the prompt: from its user.message on, a fix is in progress.
      const taken = await worker.runner.nextCommand('session.prompt');
      expect(taken.commandId).toBe(prompt?.commandId);
      await emit(worker, [
        {
          type: 'user.message',
          payload: { commandId: taken.commandId, text: taken.text, source: taken.source },
        },
      ]);
      await pass(worker.id);
      expect((await sessionOf(worker.id)).pullRequest?.autoFixInProgress).toBe(true);
      await emit(worker, [
        { type: 'turn.started', payload: { turnId: 't1', commandId: taken.commandId } },
      ]);
      await pass(worker.id);
      expect(await cardOf(worker.id)).toMatchObject({ stage: 'validating', state: 'fixing_ci' });
      expect((await detailOf(worker.id)).autoFixInProgress).toBe(true);

      // Same head, fix in flight: nothing more is sent.
      await syncNow(worker.id);
      await syncNow(worker.id);
      expect(await commandsOf(worker.id, 'session.prompt')).toHaveLength(1);

      // The turn ends without a push: the card is back to "Checks failed", and
      // the same head is not prompted for again.
      await emit(worker, [
        { type: 'turn.completed', payload: { turnId: 't1', stopReason: 'end_turn', usage: null } },
      ]);
      await pass(worker.id);
      expect((await sessionOf(worker.id)).pullRequest?.autoFixInProgress).toBe(false);
      expect(await cardOf(worker.id)).toMatchObject({ state: 'checks_failed' });
      await syncNow(worker.id);
      expect(await commandsOf(worker.id, 'session.prompt')).toHaveLength(1);
      expect((await existingRow(worker.id)).auto_fix_command_id).toBeNull();

      // Two more heads fail: attempts 2 and 3.
      for (const attempt of [2, 3]) {
        const sha = push(pull);
        fake.addCheckRun(widgets, sha, { name: 'build', conclusion: 'failure' });
        await syncNow(worker.id);
        const prompts = await commandsOf(worker.id, 'session.prompt');
        expect(prompts).toHaveLength(attempt);
        expect(prompts.at(-1)?.source).toMatchObject({
          kind: 'ci_failure',
          headCommit: sha,
          attempt,
        });
        await runFix(worker);
      }
      // A fourth failing head: the server stops, the card stays on "Checks failed".
      const fourth = push(pull);
      fake.addCheckRun(widgets, fourth, { name: 'build', conclusion: 'failure' });
      expect(await syncNow(worker.id)).toMatchObject({
        ci_fix_attempts: 3,
        checks_state: 'failing',
      });
      expect(await commandsOf(worker.id, 'session.prompt')).toHaveLength(3);
      expect(await cardOf(worker.id)).toMatchObject({ state: 'checks_failed' });

      // The checks pass: the count starts again.
      const green = push(pull);
      fake.addCheckRun(widgets, green, { name: 'build' });
      expect(await syncNow(worker.id)).toMatchObject({
        ci_fix_attempts: 0,
        checks_state: 'passing',
      });
      const red = push(pull);
      fake.addCheckRun(widgets, red, { name: 'build', conclusion: 'timed_out' });
      await syncNow(worker.id);
      const prompts = await commandsOf(worker.id, 'session.prompt');
      expect(prompts).toHaveLength(4);
      expect(prompts.at(-1)?.source).toMatchObject({ headCommit: red, attempt: 1 });
    } finally {
      await worker.runner.close();
    }
  });

  it('fires once across a restart, with the prompt still on its way', async () => {
    const worker = await startWorker('ci restart');
    const observer = await notificationObserver(stack.api, stack.db);
    const subscription = await subscribeToTestPush(stack.api);
    try {
      const pull = openPull(worker.branch);
      fake.addCheckRun(widgets, pull.head.sha, {
        name: 'build',
        conclusion: 'failure',
        // A check that prints a secret the server knows: it never reaches the prompt.
        summary: `deploy failed with key ${WEBHOOK_SECRET}`,
      });
      const tests = fake.addCheckRun(widgets, pull.head.sha, {
        name: 'tests',
        status: 'in_progress',
      });
      expect((await syncNow(worker.id)).checks_state).toBe('failing');
      expect(await commandsOf(worker.id, 'session.prompt')).toEqual([]);
      expect(await notificationsFor(stack.api, worker.id)).toEqual([]);

      tests.status = 'completed';
      tests.conclusion = 'success';
      const stored = await syncNow(worker.id);
      const [sent, ...more] = await commandsOf(worker.id, 'session.prompt');
      expect(more).toEqual([]);
      expect(sent?.text).toContain('deploy failed with key [redacted]');
      expect(stored.auto_fix_command_id).not.toBeNull();
      const [notice, ...notices] = await notificationsFor(stack.api, worker.id);
      expect(notices).toEqual([]);
      expect(notice).toMatchObject({
        type: 'ci_failed',
        title: `CI failed on PR #${pull.number.toString()}`,
        description: 'A check failed. The agent is fixing it.',
        pullRequest: { number: pull.number, url: stored.url },
      });
      expect(await notificationsFor(observer, worker.id)).toEqual([]);
      await subscription.expectOne(stack.db, notice!);

      // The server stops before the runner took the prompt.
      await restart();
      const after = await syncNow(worker.id);
      expect(after.auto_fix_command_id).toBe(stored.auto_fix_command_id);
      await syncNow(worker.id);
      expect(await commandsOf(worker.id, 'session.prompt')).toHaveLength(1);
      expect(await notificationsFor(stack.api, worker.id)).toEqual([notice]);
      await subscription.expectOne(stack.db, notice!);

      // The runner reconnects and gets the one prompt that was recorded.
      await reconnect(worker);
      const prompt = await runFix(worker);
      expect(prompt.commandId).toBe(stored.auto_fix_command_id);
      await syncNow(worker.id);
      expect(await commandsOf(worker.id, 'session.prompt')).toHaveLength(1);
      expect((await actionsOf(worker.id)).filter((action) => action.kind === 'ci_failure')).toEqual(
        [{ kind: 'ci_failure', key: pull.head.sha }],
      );
    } finally {
      await worker.runner.close();
      await subscription.close(stack.api);
    }
  });

  it('notifies for a new failing head without an automatic fix, but never while archived', async () => {
    const session = await createSession('CI notification without automation');
    await setAutomation(session.id, { fixCiFailures: false });
    const pull = openPull(session.branch ?? '');
    await syncNow(session.id);
    expect(await notificationsFor(stack.api, session.id)).toEqual([]);

    fake.addCheckRun(widgets, pull.head.sha, { name: 'build', conclusion: 'failure' });
    await syncNow(session.id);
    const [notice] = await notificationsFor(stack.api, session.id);
    expect(notice).toMatchObject({ type: 'ci_failed', description: 'A check failed.' });

    await stack.api.json('PATCH', `/api/sessions/${session.id}`, { archived: true });
    fake.addCheckRun(widgets, push(pull), { name: 'build', conclusion: 'failure' });
    await pass(session.id);
    expect(await notificationsFor(stack.api, session.id)).toEqual([notice]);

    await stack.api.json('PATCH', `/api/sessions/${session.id}`, { archived: false });
    await syncNow(session.id);
    const updated = await notificationsFor(stack.api, session.id);
    expect(updated).toHaveLength(2);
    const readAt = updated[1]?.readAt;
    expect(Number.isFinite(Date.parse(readAt ?? ''))).toBe(true);
    expect(updated[1]).toEqual({ ...notice, readAt });
    expect(updated[0]).toMatchObject({ type: 'ci_failed', description: 'A check failed.' });
  });

  it('notifies a failing head once across a repository rename, sessions and a restart', async () => {
    // A repository of its own: renaming the one other tests read would break them.
    const before = await stack.api.json<Project>('POST', '/api/projects', {
      name: 'gizmos',
      repoUrl: `${WEB}/acme/gizmos`,
    });
    const session = await createSession('CI notification before a rename', {
      projectId: before.id,
    });
    await setAutomation(session.id, { fixCiFailures: false });
    const branch = session.branch ?? '';
    fake.addBranch(gizmos, branch);
    const pull = fake.addPullRequest(gizmos, { head: branch });
    fake.addCheckRun(gizmos, pull.head.sha, { name: 'build', conclusion: 'failure' });
    expect(await syncNow(session.id)).toMatchObject({
      repo_name: 'gizmos',
      number: pull.number,
      checks_state: 'failing',
    });
    const [notice, ...more] = await notificationsFor(stack.api, session.id);
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ type: 'ci_failed' });

    // Renamed while the head still fails. Another session of the same owner,
    // in a project added under the new name, follows the same branch.
    fake.renameRepository(gizmos, 'gadgets');
    await restart();
    const after = await stack.api.json<Project>('POST', '/api/projects', {
      name: 'gadgets',
      repoUrl: `${WEB}/acme/gadgets`,
    });
    const other = await createSession('CI notification after a rename', { projectId: after.id });
    await setAutomation(other.id, { fixCiFailures: false });
    await sql`update sessions set branch = ${branch} where id = ${other.id}`.execute(stack.db);
    expect(await syncNow(other.id)).toMatchObject({
      repo_name: 'gadgets',
      number: pull.number,
      head_sha: pull.head.sha,
      checks_state: 'failing',
      url: `${WEB}/acme/gadgets/pull/${pull.number.toString()}`,
    });
    expect(await notificationsFor(stack.api, other.id)).toEqual([]);
    expect(await notificationsFor(stack.api, session.id)).toEqual([notice]);

    // A new failing head is a new occurrence.
    pull.head.sha = fake.addBranch(gizmos, branch);
    fake.addCheckRun(gizmos, pull.head.sha, { name: 'build', conclusion: 'failure' });
    await syncNow(other.id);
    const [fresh, ...others] = await notificationsFor(stack.api, other.id);
    expect(others).toEqual([]);
    expect(fresh).toMatchObject({ type: 'ci_failed', description: 'A check failed.' });
  });

  it('counts a receipt stored under the former key, also after a later rename', async () => {
    const before = await stack.api.json<Project>('POST', '/api/projects', {
      name: 'sprockets',
      repoUrl: `${WEB}/acme/sprockets`,
    });
    const session = await createSession('CI notification across an upgrade', {
      projectId: before.id,
    });
    await setAutomation(session.id, { fixCiFailures: false });
    const branch = session.branch ?? '';
    fake.addBranch(sprockets, branch);
    const pull = fake.addPullRequest(sprockets, { head: branch });
    fake.addCheckRun(sprockets, pull.head.sha, { name: 'build', conclusion: 'failure' });
    const { owner_id: owner } = await stack.db
      .selectFrom('sessions')
      .select('owner_id')
      .where('id', '=', session.id)
      .executeTakeFirstOrThrow();
    // What a server before the stable key stored: host, repository as read, number, head.
    await stack.db
      .insertInto('notification_receipts')
      .values({
        user_id: owner,
        type: 'ci_failed',
        dedupe_key: JSON.stringify(['github', 'acme', 'sprockets', pull.number, pull.head.sha]),
        session_id: null,
      })
      .execute();
    expect((await syncNow(session.id)).checks_state).toBe('failing');
    expect(await notificationsFor(stack.api, session.id)).toEqual([]);

    // Renamed after the upgraded server's first read: another session of the
    // same owner reads the same head under the new name.
    fake.renameRepository(sprockets, 'cogs');
    const after = await stack.api.json<Project>('POST', '/api/projects', {
      name: 'cogs',
      repoUrl: `${WEB}/acme/cogs`,
    });
    const other = await createSession('CI notification after an upgrade and a rename', {
      projectId: after.id,
    });
    await setAutomation(other.id, { fixCiFailures: false });
    await sql`update sessions set branch = ${branch} where id = ${other.id}`.execute(stack.db);
    expect(await syncNow(other.id)).toMatchObject({
      repo_name: 'cogs',
      head_sha: pull.head.sha,
      checks_state: 'failing',
    });
    expect(await notificationsFor(stack.api, other.id)).toEqual([]);

    pull.head.sha = fake.addBranch(sprockets, branch);
    fake.addCheckRun(sprockets, pull.head.sha, { name: 'build', conclusion: 'failure' });
    await syncNow(other.id);
    const [notice, ...more] = await notificationsFor(stack.api, other.id);
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ type: 'ci_failed', description: 'A check failed.' });
    expect(await notificationsFor(stack.api, session.id)).toEqual([]);
  });
  it('never fires with the toggle off, for an archived session, or for one that stopped', async () => {
    const worker = await startWorker('ci quiet');
    try {
      await setAutomation(worker.id, { fixCiFailures: false });
      const pull = openPull(worker.branch);
      fake.addCheckRun(widgets, pull.head.sha, { name: 'build', conclusion: 'failure' });
      expect((await syncNow(worker.id)).checks_state).toBe('failing');
      pull.mergeable = false;
      pull.mergeableState = 'dirty';
      expect((await syncNow(worker.id)).mergeability).toBe('conflicting');
      expect(await commandsOf(worker.id, 'session.prompt')).toEqual([]);

      // Archived, then switched on: an archived session is not even read.
      await stack.api.json('PATCH', `/api/sessions/${worker.id}`, { archived: true });
      await setAutomation(worker.id, { fixCiFailures: true });
      const requests = callsAbout(pull).length;
      await pass(worker.id);
      await pass(worker.id);
      expect(callsAbout(pull)).toHaveLength(requests);
      expect(await commandsOf(worker.id, 'session.prompt')).toEqual([]);

      // Unarchived and stopped: read again, never prompted.
      await stack.api.json('PATCH', `/api/sessions/${worker.id}`, { archived: false });
      await stack.api.json('POST', `/api/sessions/${worker.id}/stop`);
      await worker.runner.nextCommand('session.detach');
      await emit(worker, [{ type: 'session.detached', payload: { reason: 'stop_requested' } }]);
      await waitFor(
        async () => ((await sessionOf(worker.id)).status === 'stopped' ? true : undefined),
        'the session to stop',
      );
      const stopped = await syncNow(worker.id);
      expect(stopped).toMatchObject({ checks_state: 'failing', sync_error: null });
      expect(stopped.next_sync_at).not.toBeNull();
      expect(await commandsOf(worker.id, 'session.prompt')).toEqual([]);
      expect(await actionsOf(worker.id)).toEqual([{ kind: 'link', key: String(pull.number) }]);
      // The stopped worker keeps its card, with the state of its pull request.
      expect(await cardOf(worker.id)).toMatchObject({
        stage: 'validating',
        state: 'checks_failed',
      });
    } finally {
      await worker.runner.close();
    }
  });

  it('sends nothing to a runner that cannot mark the prompt, then once to one that can', async () => {
    const worker = await startWorker('ci old runner', []);
    try {
      const pull = openPull(worker.branch);
      fake.addCheckRun(widgets, pull.head.sha, { name: 'build', conclusion: 'failure' });
      await syncNow(worker.id);
      await syncNow(worker.id);
      expect(await commandsOf(worker.id, 'session.prompt')).toEqual([]);
      expect(await actionsOf(worker.id)).toEqual([]);

      await reconnect(worker, ['prompt.source']);
      await syncNow(worker.id);
      await syncNow(worker.id);
      expect(await commandsOf(worker.id, 'session.prompt')).toHaveLength(1);
    } finally {
      await worker.runner.close();
    }
  });

  it('keeps a prompt with a source, and the link, for the next runner that can take them', async () => {
    const worker = await startWorker('downgraded runner');
    try {
      const pull = openPull(worker.branch);
      fake.addCheckRun(widgets, pull.head.sha, { name: 'build', conclusion: 'failure' });
      const stored = await syncNow(worker.id);
      expect(stored.auto_fix_command_id).not.toBeNull();
      const outbox = (): Promise<{ kind: string; status: string }[]> =>
        stack.db
          .selectFrom('runner_commands')
          .select(['kind', 'status'])
          .where('session_id', '=', worker.id)
          .where('kind', 'in', ['session.prompt', 'session.link_pull_request'])
          .orderBy('position')
          .execute();
      const waiting = [
        { kind: 'session.link_pull_request', status: 'pending' },
        { kind: 'session.prompt', status: 'pending' },
      ];
      expect(await outbox()).toEqual(waiting);

      // The runner is replaced by an older one before it took them: they are
      // neither delivered to it nor given up.
      await reconnect(worker, []);
      await sleep(500);
      expect(
        worker.runner.received.filter(
          (message) => message.type === 'command' && message.command.kind !== 'session.attach',
        ),
      ).toEqual([]);
      expect(await outbox()).toEqual(waiting);
      // The fix is still on its way: nothing else is sent, nothing is forgotten.
      await pass(worker.id);
      await syncNow(worker.id);
      expect(await existingRow(worker.id)).toMatchObject({
        auto_fix_command_id: stored.auto_fix_command_id,
        auto_fix_in_progress: false,
      });
      expect(await commandsOf(worker.id, 'session.prompt')).toHaveLength(1);

      // A runner that can take them comes back: it gets both, once.
      await reconnect(worker, RUNNER);
      const link = await worker.runner.nextCommand('session.link_pull_request');
      expect(link.number).toBe(pull.number);
      const prompt = await runFix(worker);
      expect(prompt.commandId).toBe(stored.auto_fix_command_id);
      expect(prompt.source).toMatchObject({ kind: 'ci_failure', headCommit: pull.head.sha });
      await syncNow(worker.id);
      expect(await commandsOf(worker.id, 'session.prompt')).toHaveLength(1);
      expect(await commandsOf(worker.id, 'session.link_pull_request')).toHaveLength(1);
      expect((await outbox()).map((row) => row.status)).toEqual(['acked', 'acked']);
    } finally {
      await worker.runner.close();
    }
  });

  it('retires an undelivered CI fix for an old head and evaluates the new head', async () => {
    const worker = await startWorker('outdated CI fix');
    try {
      // The capable runner goes away before the sync can send it a prompt.
      await worker.runner.close();
      const pull = openPull(worker.branch);
      fake.addCheckRun(widgets, pull.head.sha, { name: 'build', conclusion: 'failure' });
      const failing = await syncNow(worker.id);
      expect(failing.auto_fix_command_id).not.toBeNull();
      const oldCommand = failing.auto_fix_command_id ?? '';
      await reconnect(worker, []);

      const newHead = push(pull);
      const run = fake.addCheckRun(widgets, newHead, { name: 'build', conclusion: 'success' });
      const passing = await syncNow(worker.id);
      expect(passing).toMatchObject({ head_sha: newHead, checks_state: 'passing' });
      await reconnect(worker, RUNNER);
      await worker.runner.nextCommand('session.link_pull_request');
      await syncNow(worker.id);

      // If the new head fails later it gets its own command. The first prompt
      // received by this runner must be for that head, never for the old one.
      run.conclusion = 'failure';
      await syncNow(worker.id);
      const prompt = await runFix(worker);
      expect(prompt.source).toMatchObject({ kind: 'ci_failure', headCommit: newHead });
      expect(prompt.commandId).not.toBe(oldCommand);
      expect(
        await stack.db
          .selectFrom('runner_commands')
          .select('status')
          .where('id', '=', oldCommand)
          .executeTakeFirst(),
      ).toEqual({ status: 'rejected' });
    } finally {
      await worker.runner.close();
    }
  });

  it('prompts for a conflict with the base branch, once per head, when the toggle is on', async () => {
    const worker = await startWorker('conflict');
    try {
      const pull = openPull(worker.branch);
      await syncNow(worker.id);
      pull.mergeable = false;
      pull.mergeableState = 'dirty';
      pull.updatedAt = new Date(fake.now() + 1000).toISOString();
      expect(await syncNow(worker.id)).toMatchObject({
        mergeability: 'conflicting',
        conflict_episode: 1,
        conflict_fix_attempts: 1,
      });
      const [prompt, ...others] = await commandsOf(worker.id, 'session.prompt');
      expect(others).toEqual([]);
      expect(PromptSourceSchema.parse(prompt?.source)).toEqual({
        kind: 'merge_conflict',
        pullRequestNumber: pull.number,
        baseRef: 'main',
        attempt: 1,
      });
      expect(prompt?.text).toContain('conflicts with its base branch main');
      await runFix(worker, false);
      expect(await cardOf(worker.id)).toMatchObject({
        stage: 'validating',
        state: 'fixing_conflicts',
      });
      await emit(worker, [
        {
          type: 'turn.completed',
          payload: {
            turnId: `turn-${String(worker.seq - 2)}`,
            stopReason: 'end_turn',
            usage: null,
          },
        },
      ]);
      await pass(worker.id);
      await syncNow(worker.id);
      expect(await commandsOf(worker.id, 'session.prompt')).toHaveLength(1);

      // Resolved, then the base moves again: another episode, counted from one.
      pull.mergeable = true;
      pull.mergeableState = 'clean';
      expect(await syncNow(worker.id)).toMatchObject({
        mergeability: 'mergeable',
        conflict_fix_attempts: 0,
      });
      pull.mergeable = false;
      pull.mergeableState = 'dirty';
      expect(await syncNow(worker.id)).toMatchObject({
        conflict_episode: 2,
        conflict_fix_attempts: 1,
      });
      const prompts = await commandsOf(worker.id, 'session.prompt');
      expect(prompts).toHaveLength(2);
      expect(prompts[1]?.source).toMatchObject({ kind: 'merge_conflict', attempt: 1 });
    } finally {
      await worker.runner.close();
    }
  });
});

describe('Automatically fix review comments', () => {
  it('sends each review comment once, the new ones only, across a restart', async () => {
    const worker = await startWorker('review fix');
    try {
      const pull = openPull(worker.branch);
      await syncNow(worker.id);
      expect(await commandsOf(worker.id, 'session.prompt')).toEqual([]);

      const review = fake.addReview(pull, {
        user: 'reviewer',
        state: 'CHANGES_REQUESTED',
        body: 'Please handle the failure paths.',
      });
      const inline = fake.addReviewComment(pull, {
        user: 'reviewer',
        body: 'Handle the error.',
        path: 'src/a.ts',
        line: 12,
        reviewId: review.id,
      });
      fake.addReviewComment(pull, {
        user: 'bystander',
        body: 'Rename this.',
        path: 'src/b.ts',
        line: null,
      });
      await syncNow(worker.id);
      const [first, ...others] = await commandsOf(worker.id, 'session.prompt');
      expect(others).toEqual([]);
      expect(PromptSourceSchema.parse(first?.source)).toEqual({
        kind: 'review_comments',
        pullRequestNumber: pull.number,
        origin: 'host',
        reviewId: null,
        commentCount: 3,
      });
      expect(first?.text).toContain('Review by reviewer (changes requested)');
      expect(first?.text).toContain('Please handle the failure paths.');
      expect(first?.text).toContain(
        `src/a.ts, line 12 (by reviewer)\n   ${WEB}/acme/widgets/pull/${String(pull.number)}#discussion_r${String(inline.id)}\n   Handle the error.`,
      );
      expect(first?.text).toContain('src/b.ts (by bystander)');
      expect(await cardOf(worker.id)).toMatchObject({
        stage: 'in_review',
        state: 'changes_requested',
      });

      // While the worker addresses them, the card says so, and nothing more is sent.
      const taken = await runFix(worker, false);
      expect(taken.commandId).toBe(first?.commandId);
      expect(await cardOf(worker.id)).toMatchObject({ state: 'fixing_review' });
      fake.addReviewComment(pull, { user: 'reviewer', body: 'One more thing.', path: 'src/c.ts' });
      await syncNow(worker.id);
      expect(await commandsOf(worker.id, 'session.prompt')).toHaveLength(1);

      // The server restarts in the middle of the fix.
      await restart();
      await syncNow(worker.id);
      expect(await commandsOf(worker.id, 'session.prompt')).toHaveLength(1);
      await reconnect(worker);
      await emit(worker, [
        {
          type: 'turn.completed',
          payload: {
            turnId: `turn-${String(worker.seq - 2)}`,
            stopReason: 'end_turn',
            usage: null,
          },
        },
      ]);
      await pass(worker.id);

      // The fix ended: the comment that arrived meanwhile goes out, alone.
      await syncNow(worker.id);
      const prompts = await commandsOf(worker.id, 'session.prompt');
      expect(prompts).toHaveLength(2);
      expect(prompts[1]?.source).toMatchObject({ kind: 'review_comments', commentCount: 1 });
      expect(prompts[1]?.text).toContain('One more thing.');
      expect(prompts[1]?.text).not.toContain('Handle the error.');
      await runFix(worker);

      // An edited comment is the same comment.
      const edited = pull.comments[0];
      if (edited !== undefined) {
        edited.body = 'Handle the error, please.';
        edited.updatedAt = new Date(fake.now() + 5000).toISOString();
      }
      await syncNow(worker.id);
      await syncNow(worker.id);
      expect(await commandsOf(worker.id, 'session.prompt')).toHaveLength(2);
      expect(
        (await actionsOf(worker.id)).filter((action) => action.kind === 'review_comment'),
      ).toHaveLength(4);
    } finally {
      await worker.runner.close();
    }
  });

  it('reads no comment with the toggle off, and sends what is there once it is switched on', async () => {
    const worker = await startWorker('review toggle');
    try {
      await setAutomation(worker.id, { fixReviewComments: false });
      const pull = openPull(worker.branch);
      fake.addReviewComment(pull, { user: 'reviewer', body: 'Too slow.', path: 'src/a.ts' });
      await syncNow(worker.id);
      await syncNow(worker.id);
      expect(await commandsOf(worker.id, 'session.prompt')).toEqual([]);
      expect(fake.requestsTo('GET', new RegExp(`/pulls/${String(pull.number)}/comments$`))).toEqual(
        [],
      );

      // Switched on: the next dispatcher pass notices, nobody has to ask for a sync.
      await settle(worker.id);
      const due = (await existingRow(worker.id)).next_sync_at?.getTime() ?? 0;
      expect(due).toBeGreaterThan(Date.now() + 5_000);
      await setAutomation(worker.id, { fixReviewComments: true });
      await pass(worker.id);
      const prompts = await commandsOf(worker.id, 'session.prompt');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.source).toMatchObject({ kind: 'review_comments', commentCount: 1 });

      // Archived: a new comment waits.
      await runFix(worker);
      await stack.api.json('PATCH', `/api/sessions/${worker.id}`, { archived: true });
      fake.addReviewComment(pull, { user: 'reviewer', body: 'And this.', path: 'src/a.ts' });
      await pass(worker.id);
      await pass(worker.id);
      expect(await commandsOf(worker.id, 'session.prompt')).toHaveLength(1);
    } finally {
      await worker.runner.close();
    }
  });
});

describe('Archive on merge', () => {
  it('archives the session once when its pull request is merged', async () => {
    const worker = await startWorker('archive me');
    try {
      await setAutomation(worker.id, { archiveOnMerge: true });
      const pull = openPull(worker.branch);
      await syncNow(worker.id);
      expect((await sessionOf(worker.id)).archivedAt).toBeNull();

      // Closed without merging is not a merge.
      pull.state = 'closed';
      await syncNow(worker.id);
      expect((await sessionOf(worker.id)).archivedAt).toBeNull();

      merge(pull);
      const row = await syncNow(worker.id);
      expect(row).toMatchObject({ state: 'merged', next_sync_at: null });
      const archived = await sessionOf(worker.id);
      expect(archived.archivedAt).not.toBeNull();
      expect(archived.pullRequest?.state).toBe('merged');
      // Archiving does not stop the session.
      expect(archived.status).toBe('ready');
      expect(await cardOf(worker.id)).toBeUndefined();

      // The user takes it out of the archive: it is not archived a second time.
      await stack.api.json('PATCH', `/api/sessions/${worker.id}`, { archived: false });
      await pass(worker.id);
      await syncNow(worker.id);
      expect((await sessionOf(worker.id)).archivedAt).toBeNull();
      expect(
        (await actionsOf(worker.id)).filter((action) => action.kind === 'archive_on_merge'),
      ).toEqual([{ kind: 'archive_on_merge', key: String(pull.number) }]);
    } finally {
      await worker.runner.close();
    }
  });

  it('archives after a restart what was merged while the server was down, once', async () => {
    const worker = await startWorker('archive restart');
    try {
      await setAutomation(worker.id, { archiveOnMerge: true });
      const pull = openPull(worker.branch);
      await syncNow(worker.id);
      merge(pull);
      await restart();
      expect((await sessionOf(worker.id)).archivedAt).toBeNull();
      await syncNow(worker.id);
      const first = (await sessionOf(worker.id)).archivedAt;
      expect(first).not.toBeNull();
      await restart();
      await stack.pullRequests.requestSync(stack.db, [worker.id]);
      await pass(worker.id);
      // Archived sessions are not read; the time of the first archive stays.
      expect((await sessionOf(worker.id)).archivedAt).toBe(first);
    } finally {
      await worker.runner.close();
    }
  });

  it('leaves the session alone with the toggle off, and a stopped session in any case', async () => {
    const worker = await startWorker('keep me');
    const stopped = await startWorker('stopped before the merge');
    try {
      const pull = openPull(worker.branch);
      await syncNow(worker.id);
      merge(pull);
      expect((await syncNow(worker.id)).state).toBe('merged');
      expect((await sessionOf(worker.id)).archivedAt).toBeNull();
      expect(await cardOf(worker.id)).toMatchObject({ stage: 'ready', state: 'merged' });
      // Switched on afterwards: the merge is still a merge, and a pull request
      // that is no longer read is read once more for it.
      await pass(worker.id);
      expect((await existingRow(worker.id)).next_sync_at).toBeNull();
      await setAutomation(worker.id, { archiveOnMerge: true });
      await pass(worker.id);
      expect((await sessionOf(worker.id)).archivedAt).not.toBeNull();

      await setAutomation(stopped.id, { archiveOnMerge: true });
      const other = openPull(stopped.branch);
      await syncNow(stopped.id);
      await stack.api.json('POST', `/api/sessions/${stopped.id}/stop`);
      await stopped.runner.nextCommand('session.detach');
      await emit(stopped, [{ type: 'session.detached', payload: { reason: 'stop_requested' } }]);
      await waitFor(
        async () => ((await sessionOf(stopped.id)).status === 'stopped' ? true : undefined),
        'the session to stop',
      );
      merge(other);
      expect((await syncNow(stopped.id)).state).toBe('merged');
      expect((await sessionOf(stopped.id)).archivedAt).toBeNull();
      expect(await actionsOf(stopped.id)).not.toContainEqual(
        expect.objectContaining({ kind: 'archive_on_merge' }),
      );
    } finally {
      await worker.runner.close();
      await stopped.runner.close();
    }
  });
});

describe('webhook', () => {
  it('syncs at once the pull request a signed delivery is about', async () => {
    const session = await createSession('webhook');
    const pull = openPull(session.branch ?? '');
    const run = fake.addCheckRun(widgets, pull.head.sha, { name: 'build', status: 'in_progress' });
    await syncNow(session.id);
    const far = new Date(Date.now() + 3_600_000);
    const park = (): Promise<unknown> =>
      stack.db
        .updateTable('pull_requests')
        .set({ next_sync_at: far })
        .where('session_id', '=', session.id)
        .execute();
    const repository = { name: 'widgets', owner: { login: 'acme' }, full_name: 'acme/widgets' };

    // Not due for an hour. The check ends; GitHub says so.
    await park();
    run.status = 'completed';
    run.conclusion = 'failure';
    const byCommit = await deliver('check_run', {
      action: 'completed',
      check_run: { head_sha: pull.head.sha, name: 'build', pull_requests: [] },
      repository,
    });
    expect(byCommit.status).toBe(202);
    expect(await byCommit.json()).toEqual({ accepted: true, sessions: 1 });
    await waitFor(
      async () => ((await existingRow(session.id)).checks_state === 'failing' ? true : undefined),
      'the sync the delivery asked for',
    );
    await settle(session.id);

    // By pull request number, in another letter case, as GitHub may send it.
    await park();
    pull.title = 'renamed on the host';
    const byNumber = await deliver('pull_request', {
      action: 'edited',
      number: pull.number,
      pull_request: { number: pull.number, head: { ref: 'whatever', sha: 'f'.repeat(40) } },
      repository: { name: 'Widgets', owner: { login: 'ACME' } },
    });
    expect(await byNumber.json()).toEqual({ accepted: true, sessions: 1 });
    await waitFor(
      async () =>
        (await existingRow(session.id)).title === 'renamed on the host' ? true : undefined,
      'the sync the delivery asked for',
    );
    await settle(session.id);

    // A merged pull request is read once more when the host speaks of it.
    merge(pull);
    await syncNow(session.id);
    await pass(session.id);
    expect((await existingRow(session.id)).next_sync_at).toBeNull();
    pull.title = 'renamed after the merge';
    expect(
      await (await deliver('pull_request', { number: pull.number, repository })).json(),
    ).toEqual({
      accepted: true,
      sessions: 1,
    });
    await waitFor(
      async () =>
        (await existingRow(session.id)).title === 'renamed after the merge' ? true : undefined,
      'the sync of a merged pull request',
    );
    await settle(session.id);
    expect((await existingRow(session.id)).next_sync_at).toBeNull();
  });

  it('finds the session by its branch when no pull request is linked yet', async () => {
    const session = await createSession('webhook discovery');
    await syncNow(session.id);
    await stack.db
      .updateTable('pull_requests')
      .set({ next_sync_at: new Date(Date.now() + 3_600_000) })
      .where('session_id', '=', session.id)
      .execute();
    const pull = openPull(session.branch ?? '');
    const response = await deliver('pull_request', {
      action: 'opened',
      number: pull.number,
      pull_request: { number: pull.number, head: { ref: session.branch, sha: pull.head.sha } },
      repository: { name: 'widgets', owner: { login: 'acme' } },
    });
    expect(await response.json()).toEqual({ accepted: true, sessions: 1 });
    await waitFor(
      async () => ((await existingRow(session.id)).number === pull.number ? true : undefined),
      'the pull request to be linked',
    );
    await settle(session.id);
  });

  it('refuses what is not signed with the secret, and ignores what it has no use for', async () => {
    const session = await createSession('webhook refused');
    const pull = openPull(session.branch ?? '');
    const before = await syncNow(session.id);
    const payload = {
      number: pull.number,
      repository: { name: 'widgets', owner: { login: 'acme' } },
    };
    const body = JSON.stringify(payload);
    const post = (headers: Record<string, string>, text = body): Promise<Response> =>
      fetch(`${stack.server.url}/api/webhooks/github`, { method: 'POST', headers, body: text });
    const json = { 'content-type': 'application/json', 'x-github-event': 'pull_request' };

    expect((await post(json)).status).toBe(401);
    expect((await post({ ...json, 'x-hub-signature-256': 'sha256=nonsense' })).status).toBe(401);
    expect(
      (await post({ ...json, 'x-hub-signature-256': signed(body, 'another-secret-entirely') }))
        .status,
    ).toBe(401);
    // Signed for another body.
    expect((await post({ ...json, 'x-hub-signature-256': signed(`${body} `) })).status).toBe(401);
    // Parsed and serialised again would not verify: the bytes are what is signed.
    const spaced = JSON.stringify(payload, null, 2);
    expect((await post({ ...json, 'x-hub-signature-256': signed(body) }, spaced)).status).toBe(401);
    expect(
      (
        await post(
          {
            'content-type': 'application/x-www-form-urlencoded',
            'x-hub-signature-256': signed(body),
          },
          body,
        )
      ).status,
    ).toBe(415);
    const notJson = 'payload=1';
    expect((await post({ ...json, 'x-hub-signature-256': signed(notJson) }, notJson)).status).toBe(
      400,
    );
    // Larger than a delivery the server has a use for: refused before it is checked.
    const huge = JSON.stringify({ ...payload, padding: 'x'.repeat(5 * 1024 * 1024) });
    expect((await post({ ...json, 'x-hub-signature-256': signed(huge) }, huge)).status).toBe(413);
    // A browser cannot be made to post here from another site.
    expect(
      (await post({ ...json, 'x-hub-signature-256': signed(body), 'sec-fetch-site': 'cross-site' }))
        .status,
    ).toBe(403);

    // Signed, and of no use: answered, nothing read.
    const requests = callsAbout(pull).length;
    expect(await (await deliver('ping', { zen: 'Keep it logically awesome.' })).json()).toEqual({
      accepted: true,
      sessions: 0,
    });
    expect(await (await deliver('issues', payload)).json()).toEqual({
      accepted: true,
      sessions: 0,
    });
    expect(
      await (
        await deliver('pull_request', {
          number: pull.number,
          repository: { name: 'gadgets', owner: { login: 'acme' } },
        })
      ).json(),
    ).toEqual({ accepted: true, sessions: 0 });
    expect(
      await (
        await deliver('pull_request', { number: 999_999, repository: payload.repository })
      ).json(),
    ).toEqual({
      accepted: true,
      sessions: 0,
    });
    expect(await (await deliver('pull_request', ['not', 'an', 'object'])).json()).toEqual({
      accepted: true,
      sessions: 0,
    });
    await pass(session.id);
    expect(callsAbout(pull)).toHaveLength(requests);
    expect((await existingRow(session.id)).updated_at).toEqual(before.updated_at);
  });
});

describe('ownership', () => {
  it('shares pull request reads with organization members', async () => {
    const session = await createSession('mine');
    openPull(session.branch ?? '');
    await syncNow(session.id);
    await stack.db
      .insertInto('users')
      .values({
        id: randomUUID(),
        email: 'second@example.com',
        password_hash: await hashPassword('second-user-password'),
      })
      .execute();
    const other = new ApiClient(stack.server.url);
    expect((await other.login('second@example.com', 'second-user-password')).status).toBe(200);

    for (const route of ['pull-request', 'activity']) {
      const path = `/api/sessions/${session.id}/${route}`;
      expect((await other.request('GET', path)).status, path).toBe(200);
      expect((await stack.api.request('GET', path)).status, path).toBe(200);
      expect((await fetch(`${stack.server.url}${path}`)).status, path).toBe(401);
      expect(
        (await other.request('GET', `/api/sessions/${randomUUID()}/${route}`)).status,
        route,
      ).toBe(404);
      expect(
        (await stack.api.request('GET', `/api/sessions/not-an-id/${route}`)).status,
        route,
      ).toBe(400);
    }
    expect((await detailOf(session.id)).number).toBeGreaterThan(0);
  });
});

describe('chat pull request lookup', () => {
  const path = (projectId: string, ...urls: string[]) =>
    `/api/projects/${projectId}/pull-requests/lookup?${new URLSearchParams(urls.map((url): [string, string] => ['url', url])).toString()}`;

  it('uses the tracked copy and caches untracked previews fetched through the project connection', async () => {
    const session = await createSession('tracked chat PR');
    const tracked = openPull(session.branch ?? '', { title: 'Tracked PR' });
    await syncNow(session.id);
    const trackedUrl = `${REPO_URL}/pull/${tracked.number}`;
    const remote = openPull('untracked-chat-pr', { title: 'Remote draft', draft: true });
    const remoteUrl = `${REPO_URL}/pull/${remote.number}`;
    const trackedCalls = callsAbout(tracked).length;
    const remoteCalls = () =>
      callsAbout(remote).filter(
        ({ path: requested }) => requested === `/repos/acme/widgets/pulls/${remote.number}`,
      ).length;

    const result = PullRequestLookupSchema.parse(
      await stack.api.json('GET', path(project.id, trackedUrl, remoteUrl, remoteUrl)),
    );
    expect(result).toMatchObject([
      { title: 'Tracked PR', state: 'open', head: session.branch },
      { title: 'Remote draft', state: 'draft', head: 'untracked-chat-pr' },
      { title: 'Remote draft', state: 'draft' },
    ]);
    expect(callsAbout(tracked)).toHaveLength(trackedCalls);
    expect(remoteCalls()).toBe(1);

    await expect(stack.api.json('GET', path(project.id, remoteUrl))).resolves.toEqual([result[1]]);
    expect(remoteCalls()).toBe(1);
  });

  it('refuses another repository or host without calling a provider', async () => {
    const asked = fake.requests.length;
    expect(
      await stack.api.json(
        'GET',
        path(
          project.id,
          `${WEB}/acme/gizmos/pull/1`,
          'https://outside.example/acme/widgets/pull/1',
        ),
      ),
    ).toEqual([null, null]);
    expect(fake.requests).toHaveLength(asked);
  });

  it('honors provider backoff across distinct untracked PRs', async () => {
    const first = openPull('lookup-rate-limit-first');
    const second = openPull('lookup-rate-limit-second');
    const previous = { remaining: fake.rateLimit.remaining, resetAt: fake.rateLimit.resetAt };
    const asked = fake.requests.length;
    try {
      fake.rateLimit.remaining = 0;
      fake.rateLimit.resetAt = Math.floor(fake.now() / 1000) + 60;
      const preview = await stack.api.json(
        'GET',
        path(project.id, `${REPO_URL}/pull/${first.number}`),
      );
      expect(preview).toEqual([null]);
      expect(fake.requests.length).toBeGreaterThan(asked);
      const limited = fake.requests.length;
      expect(
        await stack.api.json('GET', path(project.id, `${REPO_URL}/pull/${second.number}`)),
      ).toEqual([null]);
      expect(fake.requests).toHaveLength(limited);
    } finally {
      Object.assign(fake.rateLimit, previous);
    }
  });

  it('refuses a private project the caller cannot read', async () => {
    const repoUrl = 'https://example.test/team/private-lookup';
    const privateProject = await stack.api.json<Project>('POST', '/api/projects', {
      name: 'Private chat lookup',
      repoUrl,
      visibility: 'private',
    });
    const email = 'lookup-viewer@example.com';
    const password = 'lookup-viewer-password';
    await stack.db
      .insertInto('users')
      .values({
        id: randomUUID(),
        email,
        password_hash: await hashPassword(password),
      })
      .execute();
    const other = new ApiClient(stack.server.url);
    expect((await other.login(email, password)).status).toBe(200);
    const target = path(privateProject.id, `${repoUrl}/pull/1`);
    expect((await stack.api.request('GET', target)).status).toBe(200);
    expect((await other.request('GET', target)).status).toBe(404);
  });
});

describe('secrets', () => {
  it('keeps tokens and the webhook secret out of the logs, the rows and the commands', async () => {
    const logs = written.join('');
    // The lines that could carry them were written.
    expect(logs).toContain('github installation token issued');
    expect(logs).toContain('pull request sync failed');
    expect(logs).toContain('github webhook delivery');
    expect(logs).toContain('automatic fix prompt stored');
    expect(fake.tokens.length).toBeGreaterThan(5);
    const rows = await stack.db.selectFrom('pull_requests').selectAll().execute();
    const commands = await stack.db.selectFrom('runner_commands').select('command').execute();
    const actions = await stack.db.selectFrom('pull_request_actions').selectAll().execute();
    const stored = JSON.stringify([rows, commands, actions]);
    expect(rows.some((row) => row.sync_error !== null)).toBe(true);
    for (const issued of fake.tokens) {
      expect(logs).not.toContain(issued.token);
      expect(stored).not.toContain(issued.token);
    }
    for (const secret of [WEBHOOK_SECRET, 'Bearer ', 'sha256=']) {
      expect(logs).not.toContain(secret);
      expect(stored).not.toContain(secret);
    }
    for (const line of fake.privateKeyPem.split('\n').filter((part) => part.length > 20)) {
      expect(logs).not.toContain(line);
    }
  });
});
