import { grantTestRepository } from './repository-grant-fixtures.js';
// Branches and pull requests of worker sessions, in the real server against
// the fake GitHub and a scripted runner: the branch a runner is told, what
// it reports back, and the pull request the server opens for the agent
// (`pull_request.requested`) or the user (`POST /api/sessions/:id/pull-request`).
import { randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type Me,
  type EventBody,
  EventsPageSchema,
  GitCredentialResponseSchema,
  type Project,
  PullRequestApiErrorSchema,
  PullRequestDetailSchema,
  type RunnerCommand,
  runnerGitCredentialPath,
  type SessionDetail,
} from '@app/protocol';
import pg from 'pg';
import type { JobWithMetadata } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE, type Db } from '../src/db/database.js';
import {
  PULL_REQUEST_REQUEST_LIMIT,
  PULL_REQUEST_REQUEST_WINDOW_MS,
  PullRequestsService,
} from '../src/pull-requests/pull-requests.service.js';
import { PullRequestSyncService } from '../src/pull-requests/pull-request-sync.service.js';
import type { RunningServer } from '../src/server.js';
import { CommandsService } from '../src/sessions/commands.service.js';
import { FakeGitHub, type FakeInstallation, type FakeRepository } from './fake-github.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
} from './harness.js';
import {
  notificationObserver,
  notificationsFor,
  subscribeToTestPush,
} from './notification-fixtures.js';

const WIDGETS_URL = 'https://github.example/acme/widgets.git';
/** What a runner of this change announces. */
const GIT_CAPABILITIES = ['git.credentials', 'git.branches', 'pull_requests'];
const SHA = (digit: string): string => digit.repeat(40);

/**
 * Waits for a session's sandbox to start, like the harness's
 * `waitForSandboxStart`, with three times its patience: this file starts
 * some twenty sandboxes on one server, and on a loaded machine the last of
 * them have taken longer than ten seconds.
 */
async function sandboxStarted(api: ApiClient, sessionId: string): Promise<void> {
  await waitFor(
    async () => {
      const session = await api.json<SessionDetail>('GET', `/api/sessions/${sessionId}`);
      const status = session.sandbox?.status;
      return status === 'starting' || status === 'running' ? true : undefined;
    },
    'committed sandbox start',
    30_000,
  );
}

/** A session with its scripted runner, which numbers the events it writes. */
class Attached {
  /** Next seq the runner writes: the server wrote `session.created`. */
  private seq = 2;

  constructor(
    readonly session: SessionDetail,
    readonly runner: FakeRunner,
    readonly attach: Extract<RunnerCommand, { kind: 'session.attach' }>,
  ) {}

  get id(): string {
    return this.session.id;
  }

  /** The session's branch; fails for a session without one. */
  get branch(): string {
    if (this.session.branch === null) throw new Error('this session has no branch');
    return this.session.branch;
  }

  /** Writes events as the runner, with the seqs it assigns. */
  async emit(...bodies: EventBody[]): Promise<number[]> {
    const events = await this.runner.emit(this.id, this.seq, bodies);
    this.seq += bodies.length;
    return events.map((event) => event.seq);
  }

  /** The agent asks for a pull request through the runner's tool. */
  request(requestId: string, title = 'feat: the task', draft = false): Promise<number[]> {
    return this.emit({
      type: 'pull_request.requested',
      payload: {
        requestId,
        turnId: null,
        toolCallId: null,
        title,
        body: 'Done by a worker.',
        draft,
      },
    });
  }
}

/** Runs one statement on the test database. */
async function query<R extends pg.QueryResultRow>(
  url: string,
  text: string,
  values: unknown[] = [],
): Promise<R[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<R>(text, values)).rows;
  } finally {
    await client.end();
  }
}

/** A claimed job attempt, for calling the handler as pg-boss would. */
function attempt(retryCount: number, retryLimit = 3): JobWithMetadata<unknown> {
  return { retryCount, retryLimit } as JobWithMetadata<unknown>;
}

describe('pull requests on a server without a git host', () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: RunningServer;
  let sandboxes: StubSandboxProvider;
  let config: ReturnType<typeof testConfig>;
  let api: ApiClient;

  beforeAll(async () => {
    database = await createTestDatabase();
    config = testConfig(database.url);
    sandboxes = new StubSandboxProvider();
    server = await startTestServer(config, sandboxes);
    api = new ApiClient(server.url);
    await api.login();
  });

  afterAll(async () => {
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
  });

  it('answers "not configured" to the user and to the agent', async () => {
    const project = await api.json<Project>('POST', '/api/projects', {
      name: 'Widgets',
      repoUrl: WIDGETS_URL,
      defaultBranch: 'main',
    });
    const session = await api.json<SessionDetail>('POST', '/api/sessions', {
      name: 'no git host',
      projectId: project.id,
    });
    const sandboxId = session.sandboxId ?? '';
    await sandboxStarted(api, session.id);
    const runner = new FakeRunner(server.url, sandboxId, sandboxes.tokenOf(sandboxId));
    await runner.connect([], GIT_CAPABILITIES);
    // The worker still gets its branch: it works on it, and pushes if it can.
    const attach = await runner.nextCommand('session.attach');
    expect(attach).toMatchObject({ branch: session.branch, baseBranch: 'main' });

    const response = await api.request('POST', `/api/sessions/${session.id}/pull-request`, {
      title: 'feat: the task',
    });
    expect(response.status).toBe(501);
    expect(PullRequestApiErrorSchema.parse(await response.json())).toMatchObject({
      statusCode: 501,
      code: 'not_configured',
      message: 'This server has no git host configured: it cannot open pull requests',
    });

    await runner.emit(session.id, 2, [
      {
        type: 'pull_request.requested',
        payload: {
          requestId: 'pr-1',
          turnId: null,
          toolCallId: null,
          title: 'feat: the task',
          body: '',
          draft: false,
        },
      },
    ]);
    const failed = await runner.nextCommand('session.fail_pull_request');
    expect(failed).toMatchObject({
      sessionId: session.id,
      requestId: 'pr-1',
      code: 'not_configured',
    });
    await runner.close();
    expect(
      await query(database.url, 'select session_id from pull_requests where number is not null'),
    ).toEqual([]);
  });
});

describe('branches and pull requests on a server with a GitHub App', () => {
  let fake: FakeGitHub;
  let widgets: FakeRepository;
  let readOnly: FakeInstallation;
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: RunningServer;
  let sandboxes: StubSandboxProvider;
  let config: ReturnType<typeof testConfig>;
  let api: ApiClient;
  let project: Project;
  const runners: FakeRunner[] = [];

  /** Creates a session, connects its runner and takes its attach command. */
  async function attached(
    body: Record<string, unknown>,
    capabilities: string[] = GIT_CAPABILITIES,
  ): Promise<Attached> {
    const session = await api.json<SessionDetail>('POST', '/api/sessions', body);
    const sandboxId = session.sandboxId ?? '';
    await sandboxStarted(api, session.id);
    const runner = new FakeRunner(server.url, sandboxId, sandboxes.tokenOf(sandboxId));
    runners.push(runner);
    await runner.connect([], capabilities);
    return new Attached(session, runner, await runner.nextCommand('session.attach'));
  }

  /** A worker of the project, with a runner that knows git. */
  function worker(name: string, capabilities?: string[]): Promise<Attached> {
    return attached({ name, projectId: project.id }, capabilities);
  }

  /** The worker pushed its branch (scripted on the host). */
  function push(from: Attached): string {
    return fake.addBranch(widgets, from.branch);
  }

  function open(sessionId: string, body: Record<string, unknown>): Promise<Response> {
    return api.request('POST', `/api/sessions/${sessionId}/pull-request`, body);
  }

  /** The commands about pull requests stored for a session, oldest first. */
  async function answers(sessionId: string): Promise<{ status: string; command: RunnerCommand }[]> {
    return query(
      database.url,
      `select status, command from runner_commands
       where session_id = $1
         and kind in ('session.link_pull_request', 'session.fail_pull_request')
       order by position`,
      [sessionId],
    );
  }

  /** The code of each answer stored for a session's requests, oldest first (`linked` for a link). */
  async function codes(sessionId: string): Promise<string[]> {
    return (await answers(sessionId)).map(({ command }) =>
      'code' in command ? command.code : 'linked',
    );
  }

  /**
   * Stores an agent's request as its event would be, without the job the
   * ingest enqueues for it: the test runs the handler itself.
   */
  async function storeRequest(sessionId: string, seq: number, requestId: string): Promise<void> {
    await query(
      database.url,
      `insert into session_events (session_id, seq, type, payload, created_at)
       values ($1, $2, 'pull_request.requested', $3, now())`,
      [
        sessionId,
        seq,
        JSON.stringify({
          requestId,
          turnId: null,
          toolCallId: null,
          title: 'feat: the task',
          body: '',
          draft: false,
        }),
      ],
    );
  }

  /** Makes what the quota of a session counts older, as if that time had passed. */
  async function age(sessionId: string, seconds: number): Promise<void> {
    await query(
      database.url,
      `update session_pull_request_admissions
       set admitted_at = admitted_at - make_interval(secs => $2) where session_id = $1`,
      [sessionId, seconds],
    );
  }

  function link(sessionId: string): Promise<Record<string, unknown>[]> {
    return query(
      database.url,
      'select *, link_origin as origin, host as git_host, repo_owner as repository_owner, repo_name as repository_name from pull_requests where session_id = $1 and number is not null',
      [sessionId],
    );
  }

  beforeAll(async () => {
    fake = await FakeGitHub.start({ webOrigin: 'https://github.example' });
    fake.addInstallation({ account: 'acme' });
    widgets = fake.addRepository({ owner: 'acme', name: 'widgets' });
    // An installation that may read pull requests and never write them.
    readOnly = fake.addInstallation({
      account: 'readers',
      permissions: { metadata: 'read', contents: 'write', pull_requests: 'read' },
    });
    fake.addRepository({ owner: 'readers', name: 'notes' });
    fake.addRepository({ owner: 'elsewhere', name: 'things' });

    database = await createTestDatabase();
    config = testConfig(database.url, {
      ORCH_GITHUB_APP_ID: fake.appId,
      ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem.trim().replaceAll('\n', '\\n'),
      ORCH_GITHUB_API_URL: fake.url,
      ORCH_GITHUB_HOST: 'github.example',
      ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
      ORCH_PUSH_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
    });
    sandboxes = new StubSandboxProvider();
    server = await startTestServer(config, sandboxes);
    server.app.get(PullRequestSyncService).stop();
    api = new ApiClient(server.url);
    await api.login();
    await grantTestRepository(api);
    project = await api.json<Project>('POST', '/api/projects', {
      name: 'Widgets',
      repoUrl: WIDGETS_URL,
      defaultBranch: 'main',
    });
  });

  afterAll(async () => {
    await Promise.all(runners.map((runner) => runner.close()));
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
    await fake.close();
  });

  it("tells a worker's runner its branch and its base, when the runner knows branches", async () => {
    const knows = await worker('fix login');
    expect(knows.session.branch).toBe(`${project.branchPrefix}/fix-login/root`);
    expect(knows.attach).toMatchObject({
      sessionId: knows.id,
      repoUrl: WIDGETS_URL,
      branch: knows.session.branch,
      baseBranch: 'main',
    });

    // An older runner gets the command it understands.
    const older = await worker('older runner', ['session.configure']);
    expect(older.session.branch).not.toBeNull();
    expect(older.attach).not.toHaveProperty('branch');
    expect(older.attach).not.toHaveProperty('baseBranch');

    // Only a worker of a project has a branch.
    const reviewer = await attached({ name: 'review', projectId: project.id, role: 'reviewer' });
    expect(reviewer.attach).not.toHaveProperty('branch');
    const loose = await attached({ name: 'no project', repoUrl: WIDGETS_URL });
    expect(loose.attach).not.toHaveProperty('branch');

    // A base the runner's parser would refuse is left out, not sent.
    await query(database.url, `update projects set default_branch = '-rf' where id = $1`, [
      project.id,
    ]);
    try {
      const odd = await worker('odd base');
      expect(odd.attach).toMatchObject({ branch: odd.session.branch });
      expect(odd.attach).not.toHaveProperty('baseBranch');
    } finally {
      await query(database.url, `update projects set default_branch = 'main' where id = $1`, [
        project.id,
      ]);
    }
  });

  it('records the branch and the pushes its runner reports, with the seqs the runner assigns', async () => {
    const from = await worker('report pushes');
    const pushed = (headCommit: string, previousCommit: string | null): EventBody => ({
      type: 'branch.pushed',
      payload: {
        branch: from.branch,
        headCommit,
        previousCommit,
        forced: false,
        commitCount: 1,
        commits: [{ sha: headCommit, subject: 'fix: it', authoredAt: null, replaces: null }],
      },
    });
    const seqs = await from.emit(
      {
        type: 'branch.created',
        payload: { branch: from.branch, baseBranch: 'main', baseCommit: SHA('a') },
      },
      pushed(SHA('b'), null),
      pushed(SHA('c'), SHA('b')),
    );
    // The runner numbers them: the server wrote nothing in between.
    expect(seqs).toEqual([2, 3, 4]);
    const page = EventsPageSchema.parse(await api.json('GET', `/api/sessions/${from.id}/events`));
    expect(page.events.map((event) => [event.seq, event.type])).toEqual([
      [1, 'session.created'],
      [2, 'branch.created'],
      [3, 'branch.pushed'],
      [4, 'branch.pushed'],
    ]);

    const rows = (): Promise<Record<string, unknown>[]> =>
      query(database.url, 'select * from session_branches where session_id = $1', [from.id]);
    const [row] = await rows();
    expect(row).toMatchObject({
      branch: from.branch,
      base_branch: 'main',
      base_commit: SHA('a'),
      head_commit: SHA('c'),
      push_count: 2,
    });
    expect((row?.created_at as Date).toISOString()).toBe(page.events[1]?.ts);
    expect((row?.pushed_at as Date).toISOString()).toBe(page.events[3]?.ts);

    // A resend of a stored event (the very same event) changes nothing: the
    // next event is handled after it, on the same connection.
    const resent = page.events[2];
    if (resent === undefined) throw new Error('missing event');
    from.runner.send({ type: 'events', sessionId: from.id, events: [resent] });
    // A report about a branch that is not the session's is an event, and no more.
    await from.emit({
      type: 'branch.pushed',
      payload: {
        branch: 'main',
        headCommit: SHA('d'),
        previousCommit: null,
        forced: false,
        commitCount: 0,
        commits: [],
      },
    });
    expect(await rows()).toMatchObject([{ head_commit: SHA('c'), push_count: 2 }]);
    expect((await api.json<SessionDetail>('GET', `/api/sessions/${from.id}`)).lastSeq).toBe(5);

    // A session without a branch has nothing to record.
    const reviewer = await attached({ name: 'reports', projectId: project.id, role: 'reviewer' });
    await reviewer.emit({
      type: 'branch.created',
      payload: { branch: from.branch, baseBranch: null, baseCommit: null },
    });
    expect(
      await query(database.url, 'select * from session_branches where session_id = $1', [
        reviewer.id,
      ]),
    ).toEqual([]);
  });

  it('opens the pull request an agent asks for, and answers each request once', async () => {
    const from = await worker('agent asks');
    const head = push(from);
    await from.request('pr-1');
    const linked = await from.runner.nextCommand('session.link_pull_request');
    expect(linked).toMatchObject({
      sessionId: from.id,
      requestId: 'pr-1',
      origin: 'agent',
      number: 1,
      title: 'feat: the task',
      draft: false,
      headRef: from.branch,
      baseRef: 'main',
    });
    // On the host: from the session's branch to the project's default branch.
    expect(widgets.pulls).toHaveLength(1);
    expect(widgets.pulls[0]).toMatchObject({
      title: 'feat: the task',
      body: 'Done by a worker.',
      draft: false,
      state: 'open',
      head: { ref: from.branch, sha: head },
      base: { ref: 'main' },
    });
    // Opened with a token that writes pull requests and nothing else.
    const post = fake.requestsTo('POST', /\/pulls$/).at(-1);
    expect(fake.tokens.find((token) => token.token === post?.token)?.permissions).toEqual({
      metadata: 'read',
      pull_requests: 'write',
    });
    expect(await link(from.id)).toMatchObject([
      {
        git_host: 'github',
        repository_owner: 'acme',
        repository_name: 'widgets',
        number: 1,
        url: 'https://github.example/acme/widgets/pull/1',
        head_ref: from.branch,
        base_ref: 'main',
        origin: 'agent',
      },
    ]);
    expect(await notificationsFor(api, from.id)).toMatchObject([
      { type: 'pr_opened', title: 'PR #1 opened' },
    ]);

    // The runner writes the event of the timeline, with its own seq.
    const [seq] = await from.emit({
      type: 'pull_request.linked',
      payload: {
        commandId: linked.commandId,
        requestId: 'pr-1',
        origin: 'agent',
        number: 1,
        title: linked.title,
        draft: false,
        headRef: linked.headRef,
        baseRef: linked.baseRef,
      },
    });
    expect(seq).toBe(3);

    // Asked again: the open pull request is linked, not duplicated.
    await from.request('pr-2', 'feat: the task, again');
    expect(await from.runner.nextCommand('session.link_pull_request')).toMatchObject({
      requestId: 'pr-2',
      origin: 'detected',
      number: 1,
      title: 'feat: the task',
    });
    expect(widgets.pulls).toHaveLength(1);
    expect(fake.requestsTo('POST', /\/pulls$/)).toHaveLength(1);
    // The link keeps how the pull request first came to the session.
    expect(await link(from.id)).toMatchObject([{ number: 1, origin: 'agent' }]);

    // The job of a request running again, and a request id used twice: no second answer.
    const pullRequests = server.app.get(PullRequestsService);
    await pullRequests.answerRequest({ sessionId: from.id, seq: 2 }, attempt(1));
    await from.request('pr-1', 'another title');
    await from.request('pr-3');
    expect(await from.runner.nextCommand('session.link_pull_request')).toMatchObject({
      requestId: 'pr-3',
    });
    expect(
      (await answers(from.id)).map(({ command }) => 'requestId' in command && command.requestId),
    ).toEqual(['pr-1', 'pr-2', 'pr-3']);
    expect(widgets.pulls).toHaveLength(1);
  });

  it('tells the agent why a pull request could not be opened', async () => {
    const from = await worker('agent is refused');
    // Nothing was pushed yet.
    await from.request('no-push');
    const noPush = await from.runner.nextCommand('session.fail_pull_request');
    expect(noPush).toMatchObject({
      sessionId: from.id,
      requestId: 'no-push',
      code: 'no_branch',
      message: `Branch ${from.branch} is not on the git host yet: push it, then ask again`,
    });
    // The host was not asked to open anything.
    const creations = fake.requestsTo('POST', /\/pulls$/).length;
    expect(widgets.pulls.filter((pull) => pull.head.ref === from.branch)).toEqual([]);

    // The host refuses it: nothing to merge.
    push(from);
    fake.failNext({
      method: 'POST',
      path: /\/pulls$/,
      status: 422,
      body: {
        message: 'Validation Failed',
        errors: [
          {
            resource: 'PullRequest',
            code: 'custom',
            message: `No commits between main and ${from.branch}`,
          },
        ],
      },
    });
    await from.request('no-commit');
    expect(await from.runner.nextCommand('session.fail_pull_request')).toMatchObject({
      requestId: 'no-commit',
      code: 'rejected',
      message: `The git host refused the pull request: Validation Failed; No commits between main and ${from.branch}`,
    });

    expect(fake.requestsTo('POST', /\/pulls$/)).toHaveLength(creations + 1);

    // A title that is only spaces is refused before the host is asked to open anything.
    await from.request('no-title', '   ');
    expect(await from.runner.nextCommand('session.fail_pull_request')).toMatchObject({
      requestId: 'no-title',
      code: 'rejected',
    });
    expect(fake.requestsTo('POST', /\/pulls$/)).toHaveLength(creations + 1);
    expect(await link(from.id)).toEqual([]);

    // The runner writes what the agent's tool is told.
    await from.emit({
      type: 'pull_request.failed',
      payload: {
        commandId: noPush.commandId,
        requestId: 'no-push',
        code: noPush.code,
        message: noPush.message,
      },
    });

    // Only a worker opens a pull request.
    const reviewer = await attached({ name: 'asks too', projectId: project.id, role: 'reviewer' });
    await reviewer.request('as-reviewer');
    expect(await reviewer.runner.nextCommand('session.fail_pull_request')).toMatchObject({
      requestId: 'as-reviewer',
      code: 'forbidden',
      message: 'Only a worker session opens a pull request',
    });
    // And only for a session that has a branch.
    const loose = await attached({ name: 'no project asks', repoUrl: WIDGETS_URL });
    await loose.request('no-branch');
    expect(await loose.runner.nextCommand('session.fail_pull_request')).toMatchObject({
      requestId: 'no-branch',
      code: 'no_branch',
    });
  });

  it('reports a git host that lacks the permission, or cannot see the repository', async () => {
    // The App may not write pull requests on this installation.
    const notes = await api.json<Project>('POST', '/api/projects', {
      name: 'Notes',
      repoUrl: 'https://github.example/readers/notes.git',
      defaultBranch: 'main',
    });
    const from = await attached({ name: 'no permission', projectId: notes.id });
    const repository = fake.repositories.find((candidate) => candidate.name === 'notes');
    if (repository === undefined) throw new Error('missing repository');
    fake.addBranch(repository, from.branch);
    await from.request('no-permission');
    expect(await from.runner.nextCommand('session.fail_pull_request')).toMatchObject({
      requestId: 'no-permission',
      code: 'forbidden',
      message:
        'The git host refused: The GitHub App installation on readers/notes lacks the permission pull_requests: write',
    });
    const refused = await open(from.id, { title: 'feat: notes' });
    expect(PullRequestApiErrorSchema.parse(await refused.json())).toMatchObject({
      statusCode: 403,
      code: 'forbidden',
    });
    expect(repository.pulls).toHaveLength(0);
    expect(readOnly.permissions.pull_requests).toBe('read');

    // The App is not installed on this repository.
    const things = await api.json<Project>('POST', '/api/projects', {
      name: 'Things',
      repoUrl: 'https://github.example/elsewhere/things.git',
      defaultBranch: 'main',
    });
    const unseen = await attached({ name: 'not installed', projectId: things.id });
    const unavailable = await open(unseen.id, { title: 'feat: things' });
    expect(PullRequestApiErrorSchema.parse(await unavailable.json())).toMatchObject({
      statusCode: 422,
      code: 'repository_unavailable',
      message: "The server's identity on the git host cannot see elsewhere/things",
    });

    // A project on another host: the server's git host does not serve it.
    const gitlab = await api.json<Project>('POST', '/api/projects', {
      name: 'Elsewhere',
      repoUrl: 'https://gitlab.example/acme/widgets.git',
      defaultBranch: 'main',
    });
    const other = await attached({ name: 'another host', projectId: gitlab.id });
    const requestsBefore = fake.requests.length;
    const notServed = await open(other.id, { title: 'feat: elsewhere' });
    expect(PullRequestApiErrorSchema.parse(await notServed.json())).toMatchObject({
      statusCode: 501,
      code: 'not_configured',
    });
    expect(fake.requests).toHaveLength(requestsBefore);
  });

  it('retries while the git host fails, then answers the failure', async () => {
    const from = await worker('host is down');
    push(from);
    // The first attempt meets a failing host (the client's own retries included).
    fake.failNext({ method: 'GET', path: /\/pulls$/, status: 503, times: 4 });
    await from.request('flaky');
    const linked = await from.runner.nextCommand('session.link_pull_request', 30_000);
    expect(linked).toMatchObject({ requestId: 'flaky', origin: 'agent' });
    expect(fake.requestsTo('GET', /\/pulls$/).filter((r) => r.status === 503)).toHaveLength(4);

    // The last attempt answers what it met.
    const down = await worker('host stays down');
    push(down);
    const [seq] = await down.emit({
      type: 'turn.started',
      payload: { turnId: 't1' },
    });
    expect(seq).toBe(2);
    fake.failNext({ method: 'GET', path: /\/pulls$/, status: 503, times: 100 });
    try {
      const pullRequests = server.app.get(PullRequestsService);
      // Not the event of a request: nothing to answer.
      await pullRequests.answerRequest({ sessionId: down.id, seq: 2 }, attempt(3));
      expect(await answers(down.id)).toEqual([]);
      await query(
        database.url,
        `insert into session_events (session_id, seq, type, payload, created_at)
         values ($1, 3, 'pull_request.requested', $2, now())`,
        [
          down.id,
          JSON.stringify({
            requestId: 'down',
            turnId: null,
            toolCallId: null,
            title: 'feat: down',
            body: '',
            draft: false,
          }),
        ],
      );
      // An attempt that may be retried fails the job and answers nothing yet.
      await expect(
        pullRequests.answerRequest({ sessionId: down.id, seq: 3 }, attempt(0)),
      ).rejects.toMatchObject({ code: 'host_unavailable' });
      expect(await answers(down.id)).toEqual([]);
      await pullRequests.answerRequest({ sessionId: down.id, seq: 3 }, attempt(3));
    } finally {
      fake.clearFaults();
    }
    expect(await down.runner.nextCommand('session.fail_pull_request')).toMatchObject({
      requestId: 'down',
      code: 'host_unavailable',
      message: 'The git host failed or did not answer; try again',
    });
  });

  it('opens a pull request for the user, and links instead of duplicating', async () => {
    const from = await worker('user asks');
    const before = widgets.pulls.length;
    // Not pushed yet: a clear refusal, and nothing opened.
    const early = await open(from.id, { title: 'feat: for the user' });
    expect(early.status).toBe(409);
    expect(PullRequestApiErrorSchema.parse(await early.json())).toMatchObject({
      statusCode: 409,
      code: 'no_branch',
      message: `Branch ${from.branch} is not on the git host yet: push it, then ask again`,
    });

    const head = push(from);
    const response = await open(from.id, {
      title: '  feat: for the user  ',
      body: 'Why and how.',
      draft: true,
      // Not the caller's to choose.
      head: 'main',
      base: 'production',
    });
    expect(response.status).toBe(201);
    const detail = PullRequestDetailSchema.parse(await response.json());
    const number = before + 1;
    expect(detail).toMatchObject({
      host: 'github',
      repository: { owner: 'acme', name: 'widgets' },
      number,
      url: `https://github.example/acme/widgets/pull/${number.toString()}`,
      title: 'feat: for the user',
      state: 'draft',
      draft: true,
      head: { ref: from.branch, sha: head },
      base: { ref: 'main' },
      commits: [],
      checks: { state: 'none', items: [] },
      reviews: { state: 'required', items: [] },
      mergeability: { state: 'unknown', hostState: 'unknown' },
      autoFixInProgress: false,
      closedAt: null,
      mergedAt: null,
    });
    expect(widgets.pulls.at(-1)).toMatchObject({
      title: 'feat: for the user',
      body: 'Why and how.',
      draft: true,
      head: { ref: from.branch },
      base: { ref: 'main' },
    });
    // The timeline is told through the runner.
    expect(await from.runner.nextCommand('session.link_pull_request')).toMatchObject({
      requestId: null,
      origin: 'user',
      number,
      draft: true,
      headRef: from.branch,
      baseRef: 'main',
    });
    expect(await link(from.id)).toMatchObject([{ number, origin: 'user' }]);

    // Asked again: 200, the same pull request, no second one, no second line in the timeline.
    const again = await open(from.id, { title: 'another title' });
    expect(again.status).toBe(200);
    expect(PullRequestDetailSchema.parse(await again.json())).toMatchObject({
      number,
      title: 'feat: for the user',
    });
    expect(widgets.pulls).toHaveLength(number);
    expect(await answers(from.id)).toHaveLength(1);

    // Two requests at the same moment: one pull request.
    const twice = await worker('user asks twice');
    push(twice);
    const both = await Promise.all([
      open(twice.id, { title: 'feat: at once' }),
      open(twice.id, { title: 'feat: at once' }),
    ]);
    expect(both.map((answer) => answer.status).sort()).toEqual([200, 201]);
    const numbers = await Promise.all(
      both.map(async (answer) => PullRequestDetailSchema.parse(await answer.json()).number),
    );
    expect(new Set(numbers).size).toBe(1);
    expect(widgets.pulls.filter((pull) => pull.head.ref === twice.branch)).toHaveLength(1);

    // Once it is closed, the next request opens a new one and the link follows.
    const closed = widgets.pulls.find((pull) => pull.number === number);
    if (closed === undefined) throw new Error('missing pull request');
    closed.state = 'closed';
    const reopened = await open(from.id, { title: 'feat: second try' });
    expect(reopened.status).toBe(201);
    const second = PullRequestDetailSchema.parse(await reopened.json());
    expect(second.number).toBeGreaterThan(number);
    expect(second).toMatchObject({ state: 'open', draft: false });
    expect(await link(from.id)).toMatchObject([{ number: second.number, origin: 'user' }]);
    expect(await from.runner.nextCommand('session.link_pull_request')).toMatchObject({
      number: second.number,
      origin: 'user',
    });
  });

  it('notifies once when the product opens a PR, with a durable push for the owner', async () => {
    const subscription = await subscribeToTestPush(api);
    try {
      const ownerDb = server.app.get<Db>(DATABASE);
      const observer = await notificationObserver(api, ownerDb);
      const { id } = await observer.json<Me>('GET', '/api/auth/me');
      await ownerDb
        .updateTable('organization_members')
        .set({ role: 'viewer' })
        .where('user_id', '=', id)
        .execute();
      const fresh = await worker('notify about opening');
      push(fresh);
      const path = `/api/sessions/${fresh.id}/pull-request`;
      expect((await observer.request('POST', path, { title: 'Unauthorized' })).status).toBe(403);
      expect(await notificationsFor(api, fresh.id)).toEqual([]);

      const pr = PullRequestDetailSchema.parse(
        await api.json('POST', path, { title: 'Opened through the product' }, [201]),
      );
      const [notice, ...more] = await notificationsFor(api, fresh.id);
      expect(more).toEqual([]);
      expect(notice).toMatchObject({
        type: 'pr_opened',
        title: `PR #${pr.number.toString()} opened`,
        description: 'A worker opened a pull request against main.',
        pullRequest: { number: pr.number, url: pr.url },
        readAt: null,
      });
      expect(await notificationsFor(observer, fresh.id)).toEqual([]);
      await subscription.expectOne(ownerDb, notice!);

      await server.close();
      server = await startTestServer(config, sandboxes);
      server.app.get(PullRequestSyncService).stop();
      api = new ApiClient(server.url);
      expect((await api.login()).status).toBe(200);
      expect((await open(fresh.id, { title: 'Retry after restart' })).status).toBe(200);
      expect(await notificationsFor(api, fresh.id)).toEqual([notice]);
      await subscription.expectOne(server.app.get<Db>(DATABASE), notice!);

      const existing = await worker('link an external pull request');
      push(existing);
      fake.addPullRequest(widgets, { head: existing.branch });
      expect((await open(existing.id, { title: 'Link only' })).status).toBe(200);
      expect(await notificationsFor(api, existing.id)).toEqual([]);

      const archived = await worker('open for an archived session');
      push(archived);
      await api.json('PATCH', `/api/sessions/${archived.id}`, { archived: true });
      expect((await open(archived.id, { title: 'Archived worker' })).status).toBe(201);
      const archivedNotices = await notificationsFor(api, archived.id);
      expect(archivedNotices).toMatchObject([{ type: 'pr_opened', readAt: null }]);
      await subscription.expectOne(server.app.get<Db>(DATABASE), archivedNotices[0]!);
    } finally {
      await subscription.close(api);
    }
  });

  it('stores the synced snapshot before returning a newly opened pull request', async () => {
    const from = await worker('opening updates the snapshot', ['git.branches']);
    const head = push(from);
    const response = await open(from.id, { title: 'feat: immediately visible' });
    expect(response.status).toBe(201);
    const { number } = PullRequestDetailSchema.parse(await response.json());
    const detail = await api.json('GET', `/api/sessions/${from.id}/pull-request`);
    expect(PullRequestDetailSchema.parse(detail)).toMatchObject({
      number,
      title: 'feat: immediately visible',
      head: { sha: head },
    });
    expect(await answers(from.id)).toEqual([]);
  });

  it('links a pull request that was opened outside, as detected', async () => {
    const from = await worker('opened by hand');
    push(from);
    // Opened on the host by someone, to another base first, then to the default branch.
    fake.addBranch(widgets, 'release');
    fake.addPullRequest(widgets, { head: from.branch, base: 'release', title: 'To the release' });
    const byHand = fake.addPullRequest(widgets, { head: from.branch, title: 'By hand' });
    const creations = fake.requestsTo('POST', /\/pulls$/).length;

    const response = await open(from.id, { title: 'feat: mine' });
    expect(response.status).toBe(200);
    expect(PullRequestDetailSchema.parse(await response.json())).toMatchObject({
      number: byHand.number,
      title: 'By hand',
      author: 'octocat',
      base: { ref: 'main' },
      mergeability: { state: 'mergeable', hostState: 'clean' },
    });
    expect(fake.requestsTo('POST', /\/pulls$/)).toHaveLength(creations);
    expect(await link(from.id)).toMatchObject([{ number: byHand.number, origin: 'detected' }]);
    expect(await from.runner.nextCommand('session.link_pull_request')).toMatchObject({
      requestId: null,
      origin: 'detected',
      number: byHand.number,
      title: 'By hand',
    });
  });

  it('opens and reuses a pull request from the session repository despite a same-owner fork', async () => {
    const from = await worker('same branch name in a fork');
    push(from);
    const fork = fake.addRepository({ owner: widgets.owner, name: 'widgets-fork' });
    const foreign = fake.addPullRequest(widgets, { head: from.branch, headRepository: fork });

    const response = await open(from.id, { title: 'feat: from the session repository' });
    expect(response.status).toBe(201);
    const created = PullRequestDetailSchema.parse(await response.json());
    expect(created.number).not.toBe(foreign.number);
    expect(await link(from.id)).toMatchObject([{ number: created.number, origin: 'user' }]);

    const again = await open(from.id, { title: 'feat: same session again' });
    expect(again.status).toBe(200);
    expect(PullRequestDetailSchema.parse(await again.json()).number).toBe(created.number);
  });

  it('refuses what is not a worker with a branch, and what is not a request', async () => {
    const reviewer = await attached({ name: 'reviews', projectId: project.id, role: 'reviewer' });
    const forbidden = await open(reviewer.id, { title: 'feat: no' });
    expect(PullRequestApiErrorSchema.parse(await forbidden.json())).toMatchObject({
      statusCode: 403,
      code: 'forbidden',
      message: 'Only a worker session opens a pull request',
    });
    const loose = await attached({ name: 'without project', repoUrl: WIDGETS_URL });
    const noBranch = await open(loose.id, { title: 'feat: no' });
    expect(PullRequestApiErrorSchema.parse(await noBranch.json())).toMatchObject({
      statusCode: 409,
      code: 'no_branch',
    });

    const from = await worker('bad requests');
    for (const body of [{}, { title: '' }, { title: '   ' }, { title: 'x'.repeat(257) }]) {
      expect((await open(from.id, body)).status).toBe(400);
    }
    expect((await open(randomUUID(), { title: 'feat: nobody' })).status).toBe(404);
    expect((await open('not-an-id', { title: 'feat: nobody' })).status).toBe(400);
    // Only the owner's login opens it: not a runner token, not an anonymous call.
    const anonymous = await fetch(`${server.url}/api/sessions/${from.id}/pull-request`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${sandboxes.tokenOf(from.session.sandboxId ?? '')}`,
      },
      body: JSON.stringify({ title: 'feat: as a runner' }),
    });
    expect(anonymous.status).toBe(401);
    expect(widgets.pulls.filter((pull) => pull.head.ref === from.branch)).toHaveLength(0);
  });

  it('links without a command when no runner can write the event', async () => {
    // A runner that does not know pull requests.
    const older = await worker('older runner asks', ['git.branches']);
    push(older);
    const first = await open(older.id, { title: 'feat: older' });
    expect(first.status).toBe(201);
    expect(await link(older.id)).toHaveLength(1);
    expect(await answers(older.id)).toEqual([]);

    // A session that ended: its branch is still on the host.
    const ended = await worker('ended');
    push(ended);
    await query(database.url, `update sessions set status = 'stopped' where id = $1`, [ended.id]);
    const after = await open(ended.id, { title: 'feat: after the end' });
    expect(after.status).toBe(201);
    expect(await link(ended.id)).toMatchObject([{ origin: 'user' }]);
    expect(await answers(ended.id)).toEqual([]);

    // A command stored for a runner that knew, met by one that does not: settled, not resent.
    const from = await worker('runner replaced');
    push(from);
    expect((await open(from.id, { title: 'feat: replaced' })).status).toBe(201);
    await waitFor(
      () => from.runner.received.find((m) => m.type === 'command') ?? undefined,
      'the link command to reach the runner',
    );
    await from.runner.close();
    const replacement = new FakeRunner(
      server.url,
      from.session.sandboxId ?? '',
      sandboxes.tokenOf(from.session.sandboxId ?? ''),
    );
    runners.push(replacement);
    await replacement.connect([{ sessionId: from.id, lastSeq: 1 }], ['git.branches']);
    await waitFor(async () => {
      const [stored] = await answers(from.id);
      return stored?.status === 'rejected' ? true : undefined;
    }, 'the command to be settled');
    await sleep(200);
    expect(replacement.received.filter((m) => m.type === 'command')).toEqual([]);
  });

  it('never puts a known secret in the pull request it opens', async () => {
    const from = await worker('prints a token');
    push(from);
    // The session holds a git credential, and its agent quotes it in the title.
    const answer = await fetch(`${server.url}${runnerGitCredentialPath(from.id)}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${sandboxes.tokenOf(from.session.sandboxId ?? '')}`,
      },
      body: JSON.stringify({ requestId: randomUUID(), operation: 'push', repoUrl: WIDGETS_URL }),
    });
    const { token } = GitCredentialResponseSchema.parse(await answer.json());
    await from.request('leaky', `fix: use ${token}`);
    const linked = await from.runner.nextCommand('session.link_pull_request');
    expect(linked).toMatchObject({ requestId: 'leaky', title: 'fix: use [redacted]' });
    const pull = widgets.pulls.find((candidate) => candidate.head.ref === from.branch);
    expect(pull?.title).toBe('fix: use [redacted]');
    expect(JSON.stringify(widgets.pulls)).not.toContain(token);
  });

  it('never forwards a token of the host to a pull request, even one it does not remember', async () => {
    // Tokens that are valid and that this server process never saw issued:
    // what a server that restarted faces. In both forms the host issues (the
    // long one of today does not fit in a title).
    const installation = fake.installations[0];
    if (installation === undefined) throw new Error('missing installation');
    const short = fake.issueToken(installation, [widgets], { contents: 'write' }).token;
    fake.tokenFormat = 'stateless';
    const long = fake.issueToken(installation, [widgets], { contents: 'write' }).token;
    fake.tokenFormat = 'legacy';
    expect(short).toHaveLength(40);
    expect(long.length).toBeGreaterThan(450);

    // Asked by the agent: the event is stored without them, and so is what is opened.
    const agent = await worker('quotes old tokens');
    push(agent);
    await agent.emit({
      type: 'pull_request.requested',
      payload: {
        requestId: 'old-tokens',
        turnId: null,
        toolCallId: null,
        title: `fix: use ${short}`,
        body: `It was ${long}.`,
        draft: false,
      },
    });
    expect(await agent.runner.nextCommand('session.link_pull_request')).toMatchObject({
      requestId: 'old-tokens',
      title: 'fix: use [redacted]',
    });
    expect(widgets.pulls.find((pull) => pull.head.ref === agent.branch)).toMatchObject({
      title: 'fix: use [redacted]',
      body: 'It was [redacted].',
    });
    const stored = JSON.stringify(
      EventsPageSchema.parse(await api.json('GET', `/api/sessions/${agent.id}/events`)),
    );
    expect(stored).toContain('fix: use [redacted]');
    for (const token of [short, long]) expect(stored).not.toContain(token);

    // Asked by the user, who pasted them.
    const user = await worker('pastes old tokens');
    push(user);
    const response = await open(user.id, { title: `feat: ${short}`, body: `It was ${long}.` });
    expect(response.status).toBe(201);
    expect(PullRequestDetailSchema.parse(await response.json()).title).toBe('feat: [redacted]');
    expect(widgets.pulls.find((pull) => pull.head.ref === user.branch)).toMatchObject({
      title: 'feat: [redacted]',
      body: 'It was [redacted].',
    });
    for (const token of [short, long]) expect(JSON.stringify(widgets.pulls)).not.toContain(token);
  });

  it('drops an agent request from a runner that never announced pull requests', async () => {
    // A sandbox can write the event without announcing anything.
    const silent = await worker('silent runner', ['git.branches']);
    push(silent);
    await silent.request('uninvited');
    // Requests are handled in order: once the next one is answered, this one was handled.
    const witness = await worker('witness');
    await witness.request('after');
    expect(await witness.runner.nextCommand('session.fail_pull_request')).toMatchObject({
      requestId: 'after',
      code: 'no_branch',
    });

    // The git host was not asked about it, and nothing was opened or stored.
    const about = fake.requests.filter(
      (request) =>
        request.path.includes(silent.branch) || (request.query.head ?? '').includes(silent.branch),
    );
    expect(about).toEqual([]);
    expect(widgets.pulls.filter((pull) => pull.head.ref === silent.branch)).toEqual([]);
    expect(await link(silent.id)).toEqual([]);
    expect(await answers(silent.id)).toEqual([]);

    // The user's route still opens the pull request of such a session.
    expect((await open(silent.id, { title: 'feat: by the user' })).status).toBe(201);
  });

  it("bounds how many pull requests a session's agent can make the server ask for", async () => {
    const from = await worker('asks in a loop');
    // Nothing is pushed: each request costs the host two calls and is refused.
    const loop = Array.from({ length: PULL_REQUEST_REQUEST_LIMIT }, (_, index) => `loop-${index}`);
    for (const requestId of loop) await from.request(requestId);
    for (const requestId of loop) {
      expect(await from.runner.nextCommand('session.fail_pull_request')).toMatchObject({
        requestId,
        code: 'no_branch',
      });
    }
    // The oldest request that was let through.
    const [{ oldest } = { oldest: new Date(Number.NaN) }] = await query<{ oldest: Date }>(
      database.url,
      'select min(admitted_at) as oldest from session_pull_request_admissions where session_id = $1',
      [from.id],
    );

    // The next one is answered without asking the host.
    const asked = fake.requests.length;
    await from.request('one-too-many');
    const limited = await from.runner.nextCommand('session.fail_pull_request');
    expect(limited).toMatchObject({ requestId: 'one-too-many', code: 'rate_limited' });
    // It says when the oldest request that was let through leaves the window.
    expect(limited.message).toBe(
      `Too many pull requests asked for this session; ask again after ${new Date(
        oldest.getTime() + PULL_REQUEST_REQUEST_WINDOW_MS,
      ).toISOString()}`,
    );
    expect(fake.requests).toHaveLength(asked);

    // The limit is the session's: another one is answered, and so is the user.
    const other = await worker('asks once');
    await other.request('mine');
    expect(await other.runner.nextCommand('session.fail_pull_request')).toMatchObject({
      requestId: 'mine',
      code: 'no_branch',
    });
    expect((await open(from.id, { title: 'feat: by the user' })).status).toBe(409);
    expect(fake.requests.length).toBeGreaterThan(asked);

    // Once the window has passed (its requests are ten minutes older), it is handled again.
    await age(from.id, PULL_REQUEST_REQUEST_WINDOW_MS / 1000 + 1);
    await from.request('later');
    expect(await from.runner.nextCommand('session.fail_pull_request')).toMatchObject({
      requestId: 'later',
      code: 'no_branch',
    });
  });

  it('reserves a place in the quota before the git host is asked, and keeps it over retries', async () => {
    const from = await worker('host fails in a loop');
    const pullRequests = server.app.get(PullRequestsService);
    const all = Array.from({ length: PULL_REQUEST_REQUEST_LIMIT + 1 }, (_, index) => index);
    for (const index of all) await storeRequest(from.id, 2 + index, `failing-${index}`);
    // The host refuses the server's token: an attempt fails, and the job will try again.
    fake.failNext({ method: 'GET', path: /\/pulls$/, status: 401, times: 10_000 });
    try {
      for (const index of all.slice(0, PULL_REQUEST_REQUEST_LIMIT)) {
        await expect(
          pullRequests.answerRequest({ sessionId: from.id, seq: 2 + index }, attempt(0)),
        ).rejects.toMatchObject({ code: 'host_unavailable' });
      }
      // None has an answer yet, and every one of them was sent to the host:
      // the next request is refused without asking it.
      expect(await answers(from.id)).toEqual([]);
      const asked = fake.requests.length;
      await pullRequests.answerRequest(
        { sessionId: from.id, seq: 2 + PULL_REQUEST_REQUEST_LIMIT },
        attempt(0),
      );
      expect(fake.requests).toHaveLength(asked);
      expect(await codes(from.id)).toEqual(['rate_limited']);

      // A retry of an admitted request keeps its place: it reaches the host again.
      await expect(
        pullRequests.answerRequest({ sessionId: from.id, seq: 2 }, attempt(1)),
      ).rejects.toMatchObject({ code: 'host_unavailable' });
      expect(fake.requests.length).toBeGreaterThan(asked);
    } finally {
      fake.clearFaults();
    }
    // Its last attempt, the host being back, answers it.
    await pullRequests.answerRequest({ sessionId: from.id, seq: 2 }, attempt(3));
    expect(await codes(from.id)).toEqual(['rate_limited', 'no_branch']);
  });

  it('only lets the admitted event reuse a pull request reservation', async () => {
    const from = await worker('repeats a request id while its job is waiting to retry');
    const pullRequests = server.app.get(PullRequestsService);
    const original = { sessionId: from.id, seq: 2 };
    const duplicate = { sessionId: from.id, seq: 3 };
    await storeRequest(from.id, original.seq, 'reused');
    await storeRequest(from.id, duplicate.seq, 'reused');

    fake.failNext({ method: 'GET', path: /\/pulls$/, status: 401, times: 10_000 });
    try {
      await expect(pullRequests.answerRequest(original, attempt(0))).rejects.toMatchObject({
        code: 'host_unavailable',
      });
      expect(await answers(from.id)).toEqual([]);
      const asked = fake.requests.length;
      await pullRequests.answerRequest(duplicate, attempt(0));
      expect(fake.requests).toHaveLength(asked);
      expect(await answers(from.id)).toEqual([]);
    } finally {
      fake.clearFaults();
    }

    await pullRequests.answerRequest(original, attempt(1));
    expect(await codes(from.id)).toEqual(['no_branch']);
  });

  it('admits exactly the quota when requests are handled at the same moment', async () => {
    // Two server instances, or two workers of one, taking jobs together.
    const from = await worker('asks from everywhere');
    const pullRequests = server.app.get(PullRequestsService);
    const all = Array.from({ length: PULL_REQUEST_REQUEST_LIMIT + 5 }, (_, index) => index);
    for (const index of all) await storeRequest(from.id, 2 + index, `together-${index}`);
    await Promise.all(
      all.map((index) =>
        pullRequests.answerRequest({ sessionId: from.id, seq: 2 + index }, attempt(0)),
      ),
    );
    const answered = await codes(from.id);
    expect(answered.filter((code) => code === 'no_branch')).toHaveLength(
      PULL_REQUEST_REQUEST_LIMIT,
    );
    expect(answered.filter((code) => code === 'rate_limited')).toHaveLength(5);
  });

  it('serves the agent again at the time it was told, whatever it asked meanwhile', async () => {
    const from = await worker('asks far too often');
    const pullRequests = server.app.get(PullRequestsService);
    const handle = async (index: number): Promise<void> => {
      await storeRequest(from.id, 2 + index, `burst-${index}`);
      await pullRequests.answerRequest({ sessionId: from.id, seq: 2 + index }, attempt(0));
    };
    for (let index = 0; index < PULL_REQUEST_REQUEST_LIMIT; index++) await handle(index);
    // It keeps asking, well after the requests that were served.
    await sleep(1500);
    for (let index = 10; index < 30; index++) await handle(index);
    const stored = await answers(from.id);
    expect(await codes(from.id)).toEqual([
      ...Array.from({ length: PULL_REQUEST_REQUEST_LIMIT }, () => 'no_branch'),
      ...Array.from({ length: 20 }, () => 'rate_limited'),
    ]);
    // Every refusal names the same time: when the oldest served request leaves the window.
    const told = new Set(
      stored.flatMap(({ command }) =>
        'code' in command && command.code === 'rate_limited'
          ? [/ask again after (\S+)$/.exec(command.message)?.[1] ?? '']
          : [],
      ),
    );
    expect(told.size).toBe(1);
    const retryAt = Date.parse([...told][0] ?? '');
    expect(retryAt).toBeGreaterThan(Date.now() + PULL_REQUEST_REQUEST_WINDOW_MS - 60_000);

    // That time comes (everything the session did is that much older).
    await age(from.id, (retryAt - Date.now()) / 1000 + 1);
    await handle(30);
    expect((await codes(from.id)).at(-1)).toBe('no_branch');
  });

  it('lets the database refuse a second answer to the same request', async () => {
    // Two attempts of the job finishing at the same moment: whatever each
    // decided, the runner gets one answer.
    const from = await worker('answered twice', ['git.branches']);
    const commands = server.app.get(CommandsService);
    const db = server.app.get<Db>(DATABASE);
    const sandboxId = from.session.sandboxId ?? '';
    const linked = {
      kind: 'session.link_pull_request',
      sessionId: from.id,
      origin: 'agent',
      number: 1,
      title: 'feat: the task',
      draft: false,
      headRef: from.branch,
      baseRef: 'main',
    } as const;
    const failed = {
      kind: 'session.fail_pull_request',
      sessionId: from.id,
      code: 'host_unavailable',
      message: 'The git host failed or did not answer; try again',
    } as const;
    expect(
      await commands.enqueueAnswer(db, sandboxId, { ...failed, requestId: 'race' }),
    ).not.toBeNull();
    expect(
      await commands.enqueueAnswer(db, sandboxId, { ...linked, requestId: 'race' }),
    ).toBeNull();
    expect(
      await commands.enqueueAnswer(db, sandboxId, { ...failed, requestId: 'race' }),
    ).toBeNull();
    // Another request of the session, and the same id in another session, have their own.
    expect(
      await commands.enqueueAnswer(db, sandboxId, { ...linked, requestId: 'next' }),
    ).not.toBeNull();
    const other = await worker('answered once', ['git.branches']);
    expect(
      await commands.enqueueAnswer(db, other.session.sandboxId ?? '', {
        ...failed,
        sessionId: other.id,
        requestId: 'race',
      }),
    ).not.toBeNull();
    // A link that answers no request (the user's, a detected one) is never held back.
    await commands.enqueue(db, sandboxId, { ...linked, requestId: null, origin: 'user' });
    await commands.enqueue(db, sandboxId, { ...linked, requestId: null, origin: 'detected' });
    expect(
      (await answers(from.id)).map(({ command }) => 'requestId' in command && command.requestId),
    ).toEqual(['race', 'next', null, null]);

    // The rule is the database's: it holds whoever writes the row.
    await expect(
      query(
        database.url,
        `insert into runner_commands (id, sandbox_id, session_id, kind, command)
         values ($1, $2, $3, 'session.link_pull_request', $4)`,
        [randomUUID(), sandboxId, from.id, JSON.stringify({ ...linked, requestId: 'race' })],
      ),
    ).rejects.toThrow(/runner_commands_pull_request_answer_idx/);
  });

  it('keeps one shared pull request row and removes it with the session', async () => {
    expect(
      await query(database.url, "select to_regclass('session_pull_request_links') as legacy"),
    ).toEqual([{ legacy: null }]);
    // One pull request per session, and the link goes with its session.
    const from = await worker('deleted later');
    push(from);
    expect((await open(from.id, { title: 'feat: deleted later' })).status).toBe(201);
    expect(await link(from.id)).toHaveLength(1);
    await query(database.url, `update sessions set status = 'stopped' where id = $1`, [from.id]);
    await api.json('DELETE', `/api/sessions/${from.id}`, undefined, [204]);
    expect(await link(from.id)).toEqual([]);
  });
});
