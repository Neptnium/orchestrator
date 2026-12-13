import { randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  type IssueSearchResult,
  type IssueTrackerSettings,
  MAX_PROMPT_LENGTH,
  type Project,
  type PutIssueTrackerRequest,
  type SessionDetail,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { JsonLogger } from '../src/common/logger.js';
import { readEnvironmentKeys } from '../src/environment/environment-cipher.js';
import { IssueTrackersService } from '../src/issue-trackers/issue-trackers.service.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { IssueCommentDelivery } from '../src/issue-trackers/issue-comment-delivery.service.js';
import { PullRequestSyncService } from '../src/pull-requests/pull-request-sync.service.js';
import type { RunningServer } from '../src/server.js';
import { FakeGitHub, type FakeIssue, type FakeRepository } from './fake-github.js';
import { grantTestRepository } from './repository-grant-fixtures.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitForSandboxStart,
} from './harness.js';

const GITHUB = 'https://github.example';
const REPO = `${GITHUB}/acme/widgets`;
const JIRA_SITE = 'demo.atlassian.net';
const JIRA_CLOUD_ID = randomUUID();
const JIRA_SCOPED_PATH = `/ex/jira/${JIRA_CLOUD_ID}`;
const TEAM = randomUUID();
const OTHER_TEAM = randomUUID();
const LINEAR_ISSUE = randomUUID();
const LINEAR_COMMENT = randomUUID();
const jiraToken = randomUUID();
const jiraScopedToken = randomUUID();
const linearToken = randomUUID();
const jiraIssue = {
  id: '1042',
  key: 'ENG-42',
  fields: {
    summary: 'Improve keyboard navigation',
    status: { name: 'To Do' },
    description: {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Keep focus in the modal.' }] },
      ],
    },
  },
};
const linearIssue = {
  id: LINEAR_ISSUE,
  identifier: 'UI-45',
  title: 'Update the page layout',
  url: 'https://linear.app/acme/issue/ui-45',
  description: 'Use the shared spacing scale.',
  team: { id: TEAM },
  state: { name: 'Todo' },
};
const jiraComments: { method: string; path: string; payload: unknown }[] = [];
const linearComments: { operation: string; variables: unknown }[] = [];
let refuseLinearComment = false;
let github: FakeGitHub;
let widgets: FakeRepository;
let githubIssue: FakeIssue;
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let server: RunningServer;
let api: ApiClient;
let other: ApiClient;
let db: Db;
let delivery: IssueCommentDelivery;
let config: ReturnType<typeof testConfig>;
const sandboxes = new StubSandboxProvider();
const initialKey = randomBytes(32).toString('base64');
const cleanups: (() => Promise<void>)[] = [];

function mockTrackers(): void {
  const localFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === '127.0.0.1') return localFetch(input, init);

    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const payload: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    expect(init?.redirect).toBe('error');

    const jiraScoped =
      url.origin === 'https://api.atlassian.com' && url.pathname.startsWith(`${JIRA_SCOPED_PATH}/`);
    if (url.origin === `https://${JIRA_SITE}` || jiraScoped) {
      const token = jiraScoped ? jiraScopedToken : jiraToken;
      const path = jiraScoped ? url.pathname.slice(JIRA_SCOPED_PATH.length) : url.pathname;
      expect(headers.get('authorization')).toBe(
        `Basic ${Buffer.from(`jira-user@example.com:${token}`).toString('base64')}`,
      );
      if (method === 'POST' && path === '/rest/api/3/search/jql') {
        expect((payload as { jql?: string }).jql).toContain('project = "ENG"');
        return Response.json({ issues: [jiraIssue, { ...jiraIssue, id: '1099', key: 'OPS-99' }] });
      }
      if (method === 'GET' && path === '/rest/api/3/issue/1042') return Response.json(jiraIssue);
      if (method === 'GET' && path === '/rest/api/3/issue/1099') {
        return Response.json({ ...jiraIssue, id: '1099', key: 'OPS-99' });
      }
      if (
        path === '/rest/api/3/issue/1042/comment' ||
        path === '/rest/api/3/issue/1042/comment/100'
      ) {
        jiraComments.push({ method, path: url.pathname, payload });
        return Response.json({ id: '100' });
      }
    }

    if (url.href === 'https://api.linear.app/graphql') {
      expect(headers.get('authorization')).toBe(linearToken);
      const { query, variables } = payload as { query: string; variables: Record<string, unknown> };
      if (query.includes('query RecentIssues')) {
        expect(variables).toEqual({ filter: { team: { id: { eq: TEAM } } } });
        return Response.json({
          data: { issues: { nodes: [linearIssue, { ...linearIssue, team: { id: OTHER_TEAM } }] } },
        });
      }
      if (query.includes('query SearchIssues')) {
        expect(variables).toEqual({ teamId: TEAM, term: 'layout' });
        return Response.json({ data: { searchIssues: { nodes: [linearIssue] } } });
      }
      if (query.includes('query Issue(')) {
        expect(variables).toMatchObject({ filter: { team: { id: { eq: TEAM } } } });
        const { filter } = variables as { filter: { id: { eq: string } } };
        return Response.json({
          data: { issues: { nodes: filter.id.eq === LINEAR_ISSUE ? [linearIssue] : [] } },
        });
      }
      const operation = query.includes('mutation CreateComment')
        ? 'commentCreate'
        : 'commentUpdate';
      linearComments.push({ operation, variables });
      if (refuseLinearComment)
        return Response.json({ errors: [{ message: 'Temporary provider problem' }] });
      return Response.json({
        data: { [operation]: { success: true, comment: { id: LINEAR_COMMENT } } },
      });
    }
    throw new Error(`Unexpected fixture request ${method} ${url.origin}${url.pathname}`);
  });
}

async function boot(): Promise<void> {
  server = await startTestServer(config, sandboxes);
  db = server.app.get<Db>(DATABASE);
  delivery = server.app.get(IssueCommentDelivery);
  await delivery.stop();
  server.app.get(PullRequestSyncService).stop();
  api = new ApiClient(server.url);
  expect((await api.login()).status).toBe(200);
}

beforeAll(async () => {
  mockTrackers();
  github = await FakeGitHub.start({ webOrigin: GITHUB });
  cleanups.push(() => github.close());
  github.addInstallation({
    account: 'acme',
    permissions: {
      issues: 'write',
      contents: 'write',
      metadata: 'read',
      pull_requests: 'write',
      checks: 'read',
      statuses: 'read',
    },
  });
  widgets = github.addRepository({ owner: 'acme', name: 'widgets' });
  githubIssue = {
    id: 9001,
    number: 42,
    title: 'Fix the widget search',
    body: 'Match the widget name.',
    state: 'open',
    comments: [],
  };
  widgets.issues.push(githubIssue);
  const privateRepo = github.addRepository({ owner: 'acme', name: 'other' });
  privateRepo.issues.push({
    ...githubIssue,
    id: 9002,
    number: 43,
    title: 'Confidential widget',
    comments: [],
  });

  database = await createTestDatabase();
  cleanups.push(database.drop);
  config = testConfig(database.url, {
    ORCH_ENVIRONMENT_KEY: initialKey,
    ORCH_GITHUB_APP_ID: github.appId,
    ORCH_GITHUB_APP_PRIVATE_KEY: github.privateKeyPem.trim().replaceAll('\n', '\\n'),
    ORCH_GITHUB_API_URL: github.url,
    ORCH_GITHUB_HOST: 'github.example',
  });
  cleanups.push(() => rm(config.blob.dir, { recursive: true, force: true }));
  await boot();
  await grantTestRepository(api);
  cleanups.push(() => server.close());
  await db
    .insertInto('users')
    .values({
      id: randomUUID(),
      email: 'another@example.com',
      password_hash: await hashPassword('fixture-password'),
    })
    .execute();
  other = new ApiClient(server.url);
  expect((await other.login('another@example.com', 'fixture-password')).status).toBe(200);
});

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  vi.restoreAllMocks();
});

async function project(name: string, repoUrl = REPO): Promise<Project> {
  return api.json('POST', '/api/projects', { name, repoUrl, defaultBranch: 'main' });
}

function linkPath(id: string): string {
  return `/api/projects/${id}/issue-tracker`;
}

function issuePath(id: string, query = ''): string {
  return `/api/projects/${id}/issues?${new URLSearchParams({ q: query }).toString()}`;
}

async function link(id: string, settings: PutIssueTrackerRequest): Promise<string> {
  const response = await api.json<IssueTrackerSettings>('PUT', linkPath(id), settings);
  if (response.tracker === null) throw new Error('Expected to link a tracker');
  return response.tracker.id;
}

async function start(id: string, trackerId: string, issueId: string): Promise<SessionDetail> {
  return api.json('POST', '/api/sessions', {
    name: `issue-${issueId}`,
    projectId: id,
    issue: { trackerId, issueId },
  });
}

async function openPr(session: SessionDetail): Promise<string> {
  if (session.branch === null) throw new Error('Expected a worker branch');
  github.addBranch(widgets, session.branch);
  await api.json('POST', `/api/sessions/${session.id}/pull-request`, {
    title: 'Address the issue',
  });
  const pr = await db
    .selectFrom('pull_requests')
    .select('url')
    .where('session_id', '=', session.id)
    .executeTakeFirstOrThrow();
  if (pr.url === null) throw new Error('Expected a pull request URL');
  return pr.url;
}

it('uses the existing GitHub App, scopes search and starts the runner with fresh issue context', async () => {
  const { id } = await project('GitHub intake');
  const trackerId = await link(id, { provider: 'github' });
  const browse = await api.json<IssueSearchResult>('GET', issuePath(id));
  expect(browse.trackerId).toBe(trackerId);
  expect(browse.issues.map((row) => row.key)).toEqual(['#42']);
  expect((await api.json<IssueSearchResult>('GET', issuePath(id, 'widget'))).issues).toEqual(
    browse.issues,
  );
  expect((await api.json<IssueSearchResult>('GET', issuePath(id, '#43'))).issues).toEqual([]);

  githubIssue.body = 'Use the current issue description.';
  const session = await start(id, trackerId, browse.issues[0]!.id);
  expect(session.title).toBe(githubIssue.title);
  await waitForSandboxStart(api, session.id);
  const sandboxId = session.sandboxId ?? '';
  const runner = new FakeRunner(server.url, sandboxId, sandboxes.tokenOf(sandboxId));
  try {
    await runner.connect();
    expect((await runner.nextCommand('session.attach')).sessionId).toBe(session.id);
    expect(await runner.nextCommand('session.prompt')).toMatchObject({
      sessionId: session.id,
      text: `Work on #42 — Fix the widget search\n${REPO}/issues/42\n\nUse the current issue description.`,
    });
  } finally {
    await runner.close();
  }

  const url = await openPr(session);
  await Promise.all([
    delivery.tick(),
    new IssueCommentDelivery(
      db,
      server.app.get(IssueTrackersService),
      new JsonLogger('error'),
    ).tick(),
  ]);
  expect(githubIssue.comments).toHaveLength(1);
  const original = githubIssue.comments[0]!;
  expect(original.body).toBe(`Pull request status: open\n${url}`);
  await db
    .updateTable('pull_requests')
    .set({ state: 'merged' })
    .where('session_id', '=', session.id)
    .execute();
  await delivery.tick();
  await delivery.tick();
  expect(githubIssue.comments).toEqual([
    { id: original.id, body: `Pull request status: merged\n${url}` },
  ]);
  expect(github.requestsTo('POST', /\/issues\/42\/comments$/)).toHaveLength(1);
  githubIssue.comments.length = 0;
  await db
    .updateTable('pull_requests')
    .set({ state: 'draft' })
    .where('session_id', '=', session.id)
    .execute();
  await delivery.tick();
  expect(githubIssue.comments).toHaveLength(1);
  const replacement = githubIssue.comments[0]!;
  expect(replacement.id).not.toBe(original.id);
  expect(replacement.body).toBe(`Pull request status: draft\n${url}`);
  const storedIssue = await db
    .selectFrom('session_issues')
    .select('comment_id')
    .where('session_id', '=', session.id)
    .executeTakeFirstOrThrow();
  expect(storedIssue.comment_id).toBe(String(replacement.id));
  const patchCount = github.requestsTo('PATCH', /\/issues\/comments\/\d+$/).length;
  widgets.issues[0] = { ...githubIssue, id: 9003, comments: [] };
  await db
    .updateTable('pull_requests')
    .set({ state: 'closed' })
    .where('session_id', '=', session.id)
    .execute();
  await delivery.tick();
  expect(github.requestsTo('PATCH', /\/issues\/comments\/\d+$/)).toHaveLength(patchCount);
  widgets.issues[0] = githubIssue;
});

it('seals Jira credentials, uses ADF, checks issue scope, and protects settings and issues by ownership', async () => {
  const { id } = await project('Jira intake');
  const settings = {
    provider: 'jira',
    site: JIRA_SITE,
    projectKey: 'eng',
    email: 'jira-user@example.com',
    token: jiraToken,
  } as const;
  const trackerId = await link(id, settings);
  expect(await link(id, settings)).toBe(trackerId);
  const row = await db
    .selectFrom('project_issue_trackers')
    .selectAll()
    .where('id', '=', trackerId)
    .executeTakeFirstOrThrow();
  expect(row.sealed?.length).toBeGreaterThan(0);
  expect(JSON.stringify(row)).not.toContain(jiraToken);
  expect(row.scope).toEqual({ site: JIRA_SITE, projectKey: 'ENG', cloudId: null });
  const publicConfig = await api.request('GET', linkPath(id));
  expect(await publicConfig.text()).not.toContain('jira-user@example.com');
  expect(publicConfig.headers.get('cache-control')).toBe('no-store');

  const member = await db
    .selectFrom('users')
    .select('id')
    .where('email', '=', 'another@example.com')
    .executeTakeFirstOrThrow();
  await db
    .updateTable('organization_members')
    .set({ role: 'viewer' })
    .where('user_id', '=', member.id)
    .execute();
  for (const [method, path, body] of [
    ['GET', linkPath(id), undefined],
    ['PUT', linkPath(id), settings],
    ['DELETE', linkPath(id), undefined],
    ['GET', issuePath(id), undefined],
    [
      'POST',
      '/api/sessions',
      { name: 'viewer', projectId: id, issue: { trackerId, issueId: '1042' } },
    ],
  ] as const) {
    expect((await other.request(method, path, body)).status).toBe(403);
  }

  expect(
    (await api.json<IssueSearchResult>('GET', issuePath(id, 'keyboard'))).issues.map(
      (issue) => issue.key,
    ),
  ).toEqual(['ENG-42']);
  expect(
    (
      await api.request('POST', '/api/sessions', {
        name: 'wrong project',
        projectId: id,
        issue: { trackerId, issueId: '1099' },
      })
    ).status,
  ).toBe(404);
  const session = await start(id, trackerId, '1042');
  const prompt = await db
    .selectFrom('runner_commands')
    .select('command')
    .where('session_id', '=', session.id)
    .where('kind', '=', 'session.prompt')
    .executeTakeFirstOrThrow();
  expect(prompt.command).toMatchObject({
    text: `Work on ENG-42 — Improve keyboard navigation\nhttps://${JIRA_SITE}/browse/ENG-42\n\nKeep focus in the modal.`,
  });
  const url = await openPr(session);
  await delivery.tick();
  expect(jiraComments).toMatchObject([
    {
      method: 'POST',
      payload: {
        body: {
          type: 'doc',
          content: [
            { type: 'paragraph', content: [{ type: 'text', text: 'Pull request status: open' }] },
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: url, marks: [{ type: 'link', attrs: { href: url } }] },
              ],
            },
          ],
        },
      },
    },
  ]);
  const rotated = await api.json<IssueTrackerSettings>('PUT', linkPath(id), {
    ...settings,
    token: jiraScopedToken,
    cloudId: JIRA_CLOUD_ID,
  });
  expect(rotated.tracker).toMatchObject({ id: trackerId, cloudId: JIRA_CLOUD_ID });
  const association = await db
    .selectFrom('session_issues')
    .select(['tracker_id', 'comment_id'])
    .where('session_id', '=', session.id)
    .executeTakeFirstOrThrow();
  expect(association).toEqual({ tracker_id: trackerId, comment_id: '100' });
  await db
    .updateTable('pull_requests')
    .set({ state: 'closed' })
    .where('session_id', '=', session.id)
    .execute();
  await delivery.tick();
  expect(jiraComments.at(-1)).toMatchObject({
    method: 'PUT',
    path: `${JIRA_SCOPED_PATH}/rest/api/3/issue/1042/comment/100`,
  });

  const replacement = await link(id, { provider: 'linear', teamId: TEAM, token: linearToken });
  expect(replacement).not.toBe(trackerId);
  expect(
    (
      await api.request('POST', '/api/sessions', {
        name: 'stale',
        projectId: id,
        issue: { trackerId, issueId: '1042' },
      })
    ).status,
  ).toBe(409);
  expect(
    await db
      .selectFrom('session_issues')
      .select('session_id')
      .where('session_id', '=', session.id)
      .executeTakeFirst(),
  ).toBeUndefined();
});

it('polls Linear, retries a rejected comment and retains delivery state across a restart', async () => {
  const { id } = await project('Linear intake');
  const trackerId = await link(id, { provider: 'linear', teamId: TEAM, token: linearToken });
  const browse = await api.json<IssueSearchResult>('GET', issuePath(id));
  expect(browse.issues.map((issue) => issue.key)).toEqual(['UI-45']);
  expect((await api.json<IssueSearchResult>('GET', issuePath(id, 'layout'))).issues).toEqual(
    browse.issues,
  );
  const description = linearIssue.description;
  linearIssue.description = 'x'.repeat(MAX_PROMPT_LENGTH);
  const session = await start(id, trackerId, LINEAR_ISSUE);
  linearIssue.description = description;
  const { text } = (
    await db
      .selectFrom('runner_commands')
      .select('command')
      .where('session_id', '=', session.id)
      .where('kind', '=', 'session.prompt')
      .executeTakeFirstOrThrow()
  ).command as { text: string };
  expect(text).toHaveLength(MAX_PROMPT_LENGTH);
  expect(text).toContain(linearIssue.url);
  const url = await openPr(session);
  refuseLinearComment = true;
  await delivery.tick();
  await delivery.tick();
  expect(linearComments).toHaveLength(1);
  refuseLinearComment = false;
  await db
    .updateTable('session_issues')
    .set({ next_delivery_at: sql<Date>`now()` })
    .where('session_id', '=', session.id)
    .execute();
  await delivery.tick();
  expect(linearComments.at(-1)).toEqual({
    operation: 'commentCreate',
    variables: { input: { issueId: LINEAR_ISSUE, body: `Pull request status: open\n${url}` } },
  });

  await server.close();
  config = {
    ...config,
    environmentKeys: readEnvironmentKeys(randomBytes(32).toString('base64'), initialKey),
  };
  await boot();
  const resealed = await db
    .selectFrom('project_issue_trackers')
    .select('key_id')
    .where('id', '=', trackerId)
    .executeTakeFirstOrThrow();
  expect(resealed.key_id).toBe(config.environmentKeys.current?.id);
  await delivery.tick();
  expect(linearComments).toHaveLength(2);
  await db
    .updateTable('pull_requests')
    .set({ checks_state: 'passing' })
    .where('session_id', '=', session.id)
    .execute();
  await delivery.tick();
  expect(linearComments.at(-1)).toEqual({
    operation: 'commentUpdate',
    variables: {
      id: LINEAR_COMMENT,
      input: { body: `Pull request status: open (checks: passing)\n${url}` },
    },
  });
  expect((await api.request('DELETE', linkPath(id))).status).toBe(204);
  await db
    .updateTable('pull_requests')
    .set({ state: 'merged' })
    .where('session_id', '=', session.id)
    .execute();
  await delivery.tick();
  expect(linearComments).toHaveLength(3);
});
