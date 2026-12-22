// The agent edits its own pull request (`gh pr edit`, `gh pr ready`,
// `glab mr update` in the sandbox, sent by the runner), in the real server
// against the fake GitHub: title, description and draft state of the
// session's own pull request only, under the rules that open one, audited.
import { randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { Me, Project, RunnerPullRequestEditOutcome, SessionDetail } from '@app/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE, type Db } from '../src/db/database.js';
import { PullRequestSyncService } from '../src/pull-requests/pull-request-sync.service.js';
import type { RunningServer } from '../src/server.js';
import { FakeGitHub, type FakePullRequest, type FakeRepository } from './fake-github.js';
import {
  ApiClient,
  createTestDatabase,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
} from './harness.js';
import { grantTestRepository } from './repository-grant-fixtures.js';

const WIDGETS_URL = 'https://github.example/acme/widgets.git';

describe('the agent edits its own pull request', () => {
  let fake: FakeGitHub;
  let widgets: FakeRepository;
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: RunningServer;
  let sandboxes: StubSandboxProvider;
  let config: ReturnType<typeof testConfig>;
  let db: Db;
  let owner: ApiClient;
  let organizationId: string;
  let project: Project;

  async function withPullRequest(name: string): Promise<{
    session: SessionDetail;
    pull: FakePullRequest;
  }> {
    const session = await owner.json<SessionDetail>('POST', '/api/sessions', {
      name,
      projectId: project.id,
    });
    fake.addBranch(widgets, session.branch ?? '');
    const pull = fake.addPullRequest(widgets, { head: session.branch ?? '', title: name });
    const linked = await owner.request('POST', `/api/sessions/${session.id}/pull-request`, {
      title: name,
    });
    expect(linked.status).toBe(200);
    return { session, pull };
  }

  async function edit(
    session: SessionDetail,
    body: Record<string, unknown>,
  ): Promise<{ status: number; outcome: RunnerPullRequestEditOutcome }> {
    const sandboxId = session.sandboxId ?? '';
    await waitFor(
      async () => {
        const detail = await owner.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
        return detail.sandbox?.status === 'running' || detail.sandbox?.status === 'starting'
          ? true
          : undefined;
      },
      'sandbox start',
      30_000,
    );
    const response = await fetch(`${server.url}/api/runner/sessions/${session.id}/pull-request`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${sandboxes.tokenOf(sandboxId)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      outcome: (await response.json()) as RunnerPullRequestEditOutcome,
    };
  }

  async function audit(sessionId: string) {
    return db
      .selectFrom('audit_events')
      .select(['action', 'outcome', 'metadata'])
      .where('target_id', '=', sessionId)
      .where('action', '=', 'pull_request.edit')
      .orderBy('occurred_at')
      .execute();
  }

  beforeAll(async () => {
    fake = await FakeGitHub.start({ webOrigin: 'https://github.example' });
    fake.addInstallation({ account: 'acme' });
    widgets = fake.addRepository({ owner: 'acme', name: 'widgets' });
    database = await createTestDatabase();
    config = testConfig(database.url, {
      ORCH_GITHUB_APP_ID: fake.appId,
      ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem.trim().replaceAll('\n', '\\n'),
      ORCH_GITHUB_API_URL: fake.url,
      ORCH_GITHUB_HOST: 'github.example',
      ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
    });
    sandboxes = new StubSandboxProvider();
    server = await startTestServer(config, sandboxes);
    server.app.get(PullRequestSyncService).stop();
    db = server.app.get<Db>(DATABASE);
    owner = new ApiClient(server.url);
    await owner.login();
    await grantTestRepository(owner);
    organizationId = (await owner.json<Me>('GET', '/api/auth/me')).currentOrganization!.id;
    project = await owner.json<Project>('POST', '/api/projects', {
      name: 'Widgets',
      repoUrl: WIDGETS_URL,
      defaultBranch: 'main',
      visibility: 'public',
    });
  });

  afterAll(async () => {
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
    await fake.close();
  });

  it('changes the title, the description and the draft state of its own pull request', async () => {
    const { session, pull } = await withPullRequest('edit own');
    const titled = await edit(session, { title: 'A better title', body: 'Why it changed' });
    expect(titled.status).toBe(200);
    expect(titled.outcome).toMatchObject({
      outcome: 'edited',
      number: pull.number,
      title: 'A better title',
      draft: false,
    });
    expect(pull.title).toBe('A better title');
    expect(pull.body).toBe('Why it changed');
    expect(fake.requestsTo('PATCH', /\/pulls\/\d+$/).at(-1)?.body).toEqual({
      title: 'A better title',
      body: 'Why it changed',
    });

    // Back to draft and ready again, by its number or as the session's own.
    expect((await edit(session, { number: pull.number, draft: true })).outcome).toMatchObject({
      outcome: 'edited',
      draft: true,
    });
    expect(pull.draft).toBe(true);
    expect((await edit(session, { draft: false })).outcome).toMatchObject({ draft: false });
    expect(pull.draft).toBe(false);
    expect((await audit(session.id)).map(({ outcome }) => outcome)).toEqual([
      'success',
      'success',
      'success',
    ]);
  });

  it('refuses another pull request, and one the session does not have', async () => {
    const { session, pull } = await withPullRequest('edit other');
    const other = fake.addPullRequest(widgets, { head: 'someone-else', title: 'Not yours' });
    const refused = await edit(session, { number: other.number, title: 'Hijacked' });
    expect(refused.outcome).toMatchObject({ outcome: 'refused', code: 'not_own' });
    expect(other.title).toBe('Not yours');
    expect(pull.title).toBe('edit other');

    const bare = await owner.json<SessionDetail>('POST', '/api/sessions', {
      name: 'no pull request',
      projectId: project.id,
    });
    expect((await edit(bare, { title: 'Anything' })).outcome).toMatchObject({
      outcome: 'refused',
      code: 'no_pull_request',
    });
    expect((await audit(session.id)).map(({ outcome }) => outcome)).toEqual(['denied']);
  });

  it('checks a URL against the session pull request: the same number elsewhere is refused', async () => {
    const { session, pull } = await withPullRequest('edit by url');
    const other = `https://github.example/acme/other/pull/${String(pull.number)}`;
    const refused = await edit(session, { number: pull.number, url: other, title: 'Hijacked' });
    expect(refused.outcome).toMatchObject({ outcome: 'refused', code: 'not_own' });
    expect(pull.title).toBe('edit by url');
    const own = `https://github.example/acme/widgets/pull/${String(pull.number)}`;
    expect(
      (await edit(session, { number: pull.number, url: own, title: 'By its URL' })).outcome,
    ).toMatchObject({ outcome: 'edited', title: 'By its URL' });
  });

  it('checks a repository selector against the session pull request', async () => {
    const { session, pull } = await withPullRequest('edit by repository');
    expect(
      (await edit(session, { number: pull.number, repository: 'acme/other', title: 'No' })).outcome,
    ).toMatchObject({ outcome: 'refused', code: 'not_own' });
    expect(pull.title).toBe('edit by repository');
    for (const repository of [
      'acme/widgets',
      'github.example/acme/widgets',
      'https://github.example/acme/widgets.git',
    ]) {
      expect(
        (await edit(session, { number: pull.number, repository, title: repository })).outcome,
        repository,
      ).toMatchObject({ outcome: 'edited', title: repository });
    }
  });

  it('says what changed when only part of the edit was made', async () => {
    const { session, pull } = await withPullRequest('edit in part');
    fake.failNext({ method: 'POST', path: /^\/graphql$/, status: 502, times: 5 });
    const partial = await edit(session, { title: 'New text', draft: true });
    expect(partial.outcome).toMatchObject({ outcome: 'refused', code: 'partial' });
    expect(partial.outcome.outcome === 'refused' && partial.outcome.message).toMatch(
      /title and description were changed, but not the draft state/,
    );
    expect(pull.title).toBe('New text');
    expect(pull.draft).toBe(false);
    const [row] = (await audit(session.id)).slice(-1);
    expect(row).toMatchObject({ outcome: 'failure', metadata: { code: 'partial', partial: true } });
  });

  it('bounds the edits of a session before asking the git host', async () => {
    const { session } = await withPullRequest('edit many times');
    const before = fake.requestsTo('PATCH', /\/pulls\/\d+$/).length;
    for (let index = 0; index < 10; index += 1) {
      expect((await edit(session, { title: `Title ${String(index)}` })).outcome).toMatchObject({
        outcome: 'edited',
      });
    }
    const refused = await edit(session, { title: 'One too many' });
    expect(refused.outcome).toMatchObject({ outcome: 'refused', code: 'rate_limited' });
    expect(refused.outcome.outcome === 'refused' && refused.outcome.message).toMatch(
      /try again after \d{4}-\d{2}-\d{2}T/,
    );
    expect(fake.requestsTo('PATCH', /\/pulls\/\d+$/).length - before).toBe(10);
  });

  it('refuses the edit when the session may not open a pull request', async () => {
    const { session, pull } = await withPullRequest('edit under policy');
    const policy = await owner.request('PUT', `/api/organizations/${organizationId}/policies`, {
      requirePullRequestReview: true,
    });
    expect(policy.status).toBe(200);
    try {
      const refused = await edit(session, { title: 'Under the policy' });
      expect(refused.outcome).toMatchObject({ outcome: 'refused', code: 'forbidden' });
      expect(pull.title).toBe('edit under policy');
    } finally {
      await owner.request('PUT', `/api/organizations/${organizationId}/policies`, {});
    }
  });

  it('refuses an empty change and a stranger runner', async () => {
    const { session } = await withPullRequest('edit invalid');
    expect((await edit(session, {})).status).toBe(400);
    const stranger = await fetch(`${server.url}/api/runner/sessions/${session.id}/pull-request`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${randomUUID()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'x' }),
    });
    expect(stranger.status).toBe(401);
  });
});
