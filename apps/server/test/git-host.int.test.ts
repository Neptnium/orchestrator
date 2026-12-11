// The git host module inside the real server: selected by configuration,
// "not configured" without any GitHub setting, and every token it issues kept
// out of the logs and out of stored events by the central redaction.
import { rm } from 'node:fs/promises';
import { EventsPageSchema, type SessionDetail } from '@app/protocol';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GIT_HOST_PROVIDER, type GitHostProvider } from '../src/git-host/git-host-provider.js';
import type { RunningServer } from '../src/server.js';
import { FakeGitHub, type FakeRepository } from './fake-github.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

const WIDGETS = { owner: 'acme', name: 'widgets' };

describe('server without any GitHub setting', () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: RunningServer;
  let config: ReturnType<typeof testConfig>;

  beforeAll(async () => {
    database = await createTestDatabase();
    config = testConfig(database.url);
    server = await startTestServer(config, new StubSandboxProvider());
  });

  afterAll(async () => {
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
  });

  it('starts and works, and reports the git host as not configured', async () => {
    expect(config.gitHost).toEqual({ provider: 'none' });
    const provider = server.app.get<GitHostProvider>(GIT_HOST_PROVIDER);
    expect(provider.configured).toBe(false);
    expect(provider.name).toBe('none');
    await expect(provider.getRepository(WIDGETS)).rejects.toMatchObject({
      name: 'GitHostError',
      kind: 'not_configured',
    });
    await expect(
      provider.issueRepositoryCredential({
        repository: WIDGETS,
        permissions: { contents: 'read' },
      }),
    ).rejects.toMatchObject({ kind: 'not_configured' });

    expect((await fetch(`${server.url}/api/health`)).status).toBe(200);
    const api = new ApiClient(server.url);
    expect((await api.login()).status).toBe(200);
    const session = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'no git host' });
    expect(session.status).toBe('provisioning');
  });
});

describe('server with a GitHub App', () => {
  const WEBHOOK_SECRET = 'synthetic-webhook-secret-int';
  let fake: FakeGitHub;
  let widgets: FakeRepository;
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: RunningServer;
  let sandboxes: StubSandboxProvider;
  let config: ReturnType<typeof testConfig>;
  let provider: GitHostProvider;
  const written: string[] = [];

  beforeAll(async () => {
    fake = await FakeGitHub.start();
    fake.addInstallation({ account: 'acme' });
    widgets = fake.addRepository({ owner: 'acme', name: 'widgets' });
    fake.addRepository({ owner: 'acme', name: 'gadgets' });

    // Everything the server logs from its start, at the most verbose level.
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    database = await createTestDatabase();
    config = testConfig(database.url, {
      ORCH_LOG_LEVEL: 'debug',
      ORCH_GITHUB_APP_ID: fake.appId,
      // On one line, as an environment file holds it.
      ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem.trim().replaceAll('\n', '\\n'),
      ORCH_GITHUB_API_URL: fake.url,
      ORCH_GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    });
    sandboxes = new StubSandboxProvider();
    server = await startTestServer(config, sandboxes);
    provider = server.app.get<GitHostProvider>(GIT_HOST_PROVIDER);
  });

  afterAll(async () => {
    await server.close();
    vi.restoreAllMocks();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
    await fake.close();
  });

  it('selects the GitHub provider from the configuration', () => {
    expect(config.gitHost).toMatchObject({
      provider: 'github',
      github: { appId: fake.appId, apiUrl: fake.url, webhookSecret: WEBHOOK_SECRET },
    });
    expect(provider.configured).toBe(true);
    expect(provider.name).toBe('github');
    // Nothing is asked of the host until an operation runs.
    expect(fake.requests).toHaveLength(0);
  });

  it('issues a worker credential, opens a pull request and follows it', async () => {
    const credential = await provider.issueRepositoryCredential({
      repository: WIDGETS,
      permissions: { contents: 'write', pullRequests: 'write' },
    });
    expect(credential.username).toBe('x-access-token');
    expect(fake.tokens[0]).toMatchObject({
      token: credential.token,
      repositoryIds: [widgets.id],
      permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    });
    // Usable by a sandbox on its repository, and nowhere else.
    const as = (path: string): Promise<Response> =>
      fetch(`${fake.url}${path}`, { headers: { authorization: `Bearer ${credential.token}` } });
    expect((await as('/repos/acme/widgets')).status).toBe(200);
    expect((await as('/repos/acme/gadgets')).status).toBe(404);

    // The worker pushed its branch (scripted), the server opens the pull request.
    const sha = fake.addBranch(widgets, 'ao/task/root');
    expect(await provider.findPullRequestsByHead(WIDGETS, { branch: 'ao/task/root' })).toEqual([]);
    const created = await provider.createPullRequest(WIDGETS, {
      title: 'feat: the task',
      head: 'ao/task/root',
      base: 'main',
      body: 'Done by a worker.',
    });
    expect(created).toMatchObject({ number: 1, state: 'open', head: { sha } });
    const found = await provider.findPullRequestsByHead(WIDGETS, { branch: 'ao/task/root' });
    expect(found.map((pull) => pull.number)).toEqual([1]);

    // CI and a reviewer report on it.
    const pull = widgets.pulls[0]!;
    fake.addCommit(pull, { message: 'feat: the task', sha });
    fake.addCheckRun(widgets, sha, { name: 'build', conclusion: 'failure' });
    fake.addStatus(widgets, sha, { context: 'deploy/preview', state: 'pending' });
    const review = fake.addReview(pull, { user: 'reviewer', state: 'CHANGES_REQUESTED' });
    fake.addReviewComment(pull, {
      user: 'reviewer',
      body: 'Handle the error.',
      path: 'src/a.ts',
      reviewId: review.id,
    });
    pull.mergeable = false;
    pull.mergeableState = 'dirty';

    // Mergeability was not computed when the pull request was created.
    expect(created.mergeability).toEqual({ mergeable: null, state: 'unknown' });
    await waitFor(async () => {
      const details = await provider.getPullRequest(WIDGETS, 1);
      return details.mergeability.mergeable === null ? undefined : details;
    }, 'mergeability');
    expect((await provider.getPullRequest(WIDGETS, 1)).mergeability).toEqual({
      mergeable: false,
      state: 'conflicting',
    });
    expect((await provider.listPullRequestCommits(WIDGETS, 1)).map((commit) => commit.sha)).toEqual(
      [sha],
    );
    expect(await provider.listCheckRuns(WIDGETS, sha)).toMatchObject([
      { name: 'build', status: 'completed', conclusion: 'failure' },
    ]);
    expect(await provider.getCombinedStatus(WIDGETS, sha)).toMatchObject({
      state: 'pending',
      statuses: [{ context: 'deploy/preview', state: 'pending' }],
    });
    expect(await provider.listReviews(WIDGETS, 1)).toMatchObject([
      { author: 'reviewer', state: 'changes_requested' },
    ]);
    expect(await provider.listReviewComments(WIDGETS, 1)).toMatchObject([
      { author: 'reviewer', body: 'Handle the error.', path: 'src/a.ts' },
    ]);
  });

  it('keeps tokens, the App key and the webhook secret out of the logs', () => {
    const logs = written.join('');
    // The lines that would carry them exist, at debug level.
    expect(logs).toContain('github installation token issued');
    expect(logs).toContain('"msg":"github call"');
    expect(logs).toContain('git host configured');
    expect(fake.tokens.length).toBeGreaterThanOrEqual(4);
    for (const issued of fake.tokens) expect(logs).not.toContain(issued.token);
    for (const line of fake.privateKeyPem.split('\n').filter((part) => part.length > 20)) {
      expect(logs).not.toContain(line);
    }
    expect(logs).not.toContain(WEBHOOK_SECRET);
    expect(logs).not.toContain('Bearer ');
  });

  it('redacts an issued token from the events a runner sends, before they are stored', async () => {
    const { token } = await provider.issueRepositoryCredential({
      repository: WIDGETS,
      permissions: { contents: 'write', pullRequests: 'write' },
    });
    const api = new ApiClient(server.url);
    await api.login();
    const session = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'git push' });
    const sandboxId = session.sandboxId ?? '';
    await waitForSandboxStart(api, session.id);
    const runner = new FakeRunner(server.url, sandboxId, sandboxes.tokenOf(sandboxId));
    await runner.connect();
    await runner.nextCommand('session.attach');
    // An agent that prints its git remote, credential included.
    const remote = `https://x-access-token:${token}@github.example/acme/widgets.git`;
    await runner.emit(session.id, 2, [
      { type: 'turn.started', payload: { turnId: 't1' } },
      {
        type: 'tool.call',
        payload: {
          turnId: 't1',
          toolCallId: 'call-1',
          name: 'Bash',
          title: 'git remote -v',
          kind: 'execute',
          input: { command: `git push ${remote}` },
        },
      },
      {
        type: 'tool.result',
        payload: {
          turnId: 't1',
          toolCallId: 'call-1',
          status: 'completed',
          output: `origin\t${remote} (push)`,
          truncated: false,
          blobKey: null,
        },
      },
    ]);
    await runner.close();

    const page = EventsPageSchema.parse(
      await api.json('GET', `/api/sessions/${session.id}/events`),
    );
    const result = page.events.find((event) => event.type === 'tool.result')?.payload;
    expect(result).toMatchObject({
      output: 'origin\thttps://x-access-token:[redacted]@github.example/acme/widgets.git (push)',
    });
    expect(JSON.stringify(page)).not.toContain(token);

    // And Postgres never held it.
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    try {
      const stored = await client.query<{ hits: string }>(
        `select count(*) as hits from session_events where payload::text like '%' || $1 || '%'`,
        [token],
      );
      expect(stored.rows[0]?.hits).toBe('0');
      const events = await client.query<{ total: string }>(
        'select count(*) as total from session_events where session_id = $1',
        [session.id],
      );
      expect(Number(events.rows[0]?.total)).toBeGreaterThanOrEqual(4);
    } finally {
      await client.end();
    }
    expect(written.join('')).not.toContain(token);
  });
});
