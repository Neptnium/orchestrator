// Public pull requests and issues open in the center pane when no source
// control connection serves their repository: read without a credential,
// read-only, never a private one (owner's report, case B).
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type {
  Project,
  PullRequestDocument,
  SessionDetail,
  SessionIssueDocument,
} from '@app/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PullRequestSyncService } from '../src/pull-requests/pull-request-sync.service.js';
import type { RunningServer } from '../src/server.js';
import { FakeGitHub, type FakeRepository } from './fake-github.js';
import {
  ApiClient,
  createTestDatabase,
  StubSandboxProvider,
  startTestServer,
  testConfig,
} from './harness.js';
import { grantTestRepository } from './repository-grant-fixtures.js';

describe('a public repository no connection serves', () => {
  let fake: FakeGitHub;
  let open: FakeRepository;
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: RunningServer;
  let config: ReturnType<typeof testConfig>;
  let owner: ApiClient;

  async function sessionOn(repo: string): Promise<SessionDetail> {
    const project = await owner.json<Project>('POST', '/api/projects', {
      name: repo.replace('/', '-'),
      repoUrl: `https://github.example/${repo}.git`,
      defaultBranch: 'main',
      visibility: 'public',
    });
    return owner.json<SessionDetail>('POST', '/api/sessions', {
      name: `on ${repo}`,
      projectId: project.id,
    });
  }

  beforeAll(async () => {
    fake = await FakeGitHub.start({ webOrigin: 'https://github.example' });
    // The App is installed on another account only.
    fake.addInstallation({ account: 'acme' });
    fake.addRepository({ owner: 'acme', name: 'widgets' });
    open = fake.addRepository({ owner: 'beam', name: 'server', private: false, installed: false });
    fake.addRepository({ owner: 'beam', name: 'secret', private: true, installed: false });
    fake.addBranch(open, 'feature');
    fake.addPullRequest(open, { head: 'feature', title: 'Public change' });
    open.issues.push({
      id: 9002,
      number: 2,
      title: 'Public bug',
      body: 'Steps to reproduce',
      state: 'open',
      comments: [],
      labels: ['bug'],
    });
    open.issues.push(
      {
        id: 9003,
        number: 3,
        title: 'Fixed bug',
        body: '',
        state: 'closed',
        stateReason: 'completed',
        comments: [],
      },
      {
        id: 9004,
        number: 4,
        title: 'Declined idea',
        body: '',
        state: 'closed',
        stateReason: 'not_planned',
        comments: [],
      },
    );
    database = await createTestDatabase();
    config = testConfig(database.url, {
      ORCH_GITHUB_APP_ID: fake.appId,
      ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem.trim().replaceAll('\n', '\\n'),
      ORCH_GITHUB_API_URL: fake.url,
      ORCH_GITHUB_HOST: 'github.example',
      ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
    });
    server = await startTestServer(config, new StubSandboxProvider());
    server.app.get(PullRequestSyncService).stop();
    owner = new ApiClient(server.url);
    await owner.login();
    await grantTestRepository(owner);
  });

  afterAll(async () => {
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
    await fake.close();
  });

  it('opens a public pull request and issue read-only, without a credential', async () => {
    const session = await sessionOn('beam/server');
    const before = fake.anonymousReads;
    const pull = await owner.json<PullRequestDocument>(
      'GET',
      `/api/sessions/${session.id}/pull-request/document?number=1`,
    );
    expect(pull).toMatchObject({ number: 1, publicRead: true });
    expect(pull.detail?.title).toBe('Public change');
    const issue = await owner.json<SessionIssueDocument>(
      'GET',
      `/api/sessions/${session.id}/issue?ref=2`,
    );
    expect(issue).toMatchObject({
      key: '#2',
      title: 'Public bug',
      provider: 'github',
      labels: ['bug'],
      publicRead: true,
    });
    expect(fake.anonymousReads).toBeGreaterThan(before);
  });

  it('says how a closed issue was closed, for its icon and colour', async () => {
    const session = await sessionOn('beam/server');
    const read = (ref: number) =>
      owner.json<SessionIssueDocument>(
        'GET',
        `/api/sessions/${session.id}/issue?ref=${String(ref)}`,
      );
    expect((await read(2)).closedAs).toBeUndefined();
    expect(await read(3)).toMatchObject({ status: 'closed', closedAs: 'completed' });
    expect(await read(4)).toMatchObject({ status: 'closed', closedAs: 'not_planned' });
  });

  it('reads every page of a public pull request files, up to the document limit', async () => {
    const session = await sessionOn('beam/server');
    const files = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        filename: `src/file-${String(index)}.ts`,
        status: 'modified',
        additions: 1,
        deletions: 0,
      }));
    fake.addBranch(open, 'many');
    const many = fake.addPullRequest(open, { head: 'many', title: 'Many files' });
    many.files = files(101);
    const read = await owner.json<PullRequestDocument>(
      'GET',
      `/api/sessions/${session.id}/pull-request/document?number=${String(many.number)}`,
    );
    expect(read.files).toHaveLength(101);
    expect(read.filesTruncated).toBe(false);

    fake.addBranch(open, 'huge');
    const huge = fake.addPullRequest(open, { head: 'huge', title: 'Huge' });
    huge.files = files(301);
    const cut = await owner.json<PullRequestDocument>(
      'GET',
      `/api/sessions/${session.id}/pull-request/document?number=${String(huge.number)}`,
    );
    expect(cut.files).toHaveLength(300);
    expect(cut.filesTruncated).toBe(true);
  });

  it('says not found or private for a private repository, and shows nothing of it', async () => {
    const session = await sessionOn('beam/secret');
    for (const path of [
      `/api/sessions/${session.id}/pull-request/document?number=1`,
      `/api/sessions/${session.id}/issue?ref=1`,
    ]) {
      const response = await owner.request('GET', path);
      expect(response.status, path).toBe(404);
      expect(((await response.json()) as { message: string }).message).toMatch(
        /private: connect the repository in Settings › Source control/,
      );
    }
  });

  it('says when to try again once the anonymous limit is reached', async () => {
    const session = await sessionOn('beam/server');
    const reset = Math.floor(Date.now() / 1000) + 600;
    fake.failNext({
      method: 'GET',
      path: /^\/repos\/beam\/server\/issues\/7$/,
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) },
      body: { message: 'API rate limit exceeded' },
    });
    const response = await owner.request('GET', `/api/sessions/${session.id}/issue?ref=7`);
    expect(response.status).toBe(429);
    const { message } = (await response.json()) as { message: string };
    expect(message).toContain('try again at');
    expect(message).toContain('Settings › Source control');
  });
});
