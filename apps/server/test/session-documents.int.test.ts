import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type {
  CreatedShareLink,
  IssueReferenceLookup,
  IssueSearchResult,
  IssueTrackerSettings,
  Me,
  Project,
  PullRequestDocument,
  SessionDetail,
  SessionIssueDocument,
} from '@app/protocol';
import { MAX_ISSUE_REFERENCE_LOOKUPS, SHARE_LINK_REDEEM_PATH } from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { IssueCommentDelivery } from '../src/issue-trackers/issue-comment-delivery.service.js';
import { PullRequestSyncService } from '../src/pull-requests/pull-request-sync.service.js';
import type { RunningServer } from '../src/server.js';
import { FakeGitHub, type FakeIssue, type FakeRepository } from './fake-github.js';
import { grantTestRepository } from './repository-grant-fixtures.js';
import {
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
} from './harness.js';

const GITHUB = 'https://github.example';
const REPO = `${GITHUB}/acme/widgets`;

let github: FakeGitHub;
let widgets: FakeRepository;
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let server: RunningServer;
let db: Db;
let owner: ApiClient;
let config: ReturnType<typeof testConfig>;
const sandboxes = new StubSandboxProvider();
const cleanups: (() => Promise<void>)[] = [];

const issue: FakeIssue = {
  id: 9001,
  number: 42,
  title: 'Fix the widget search',
  body: 'Match the **widget** name.',
  state: 'open',
  comments: [{ id: 501, body: 'Seen on mobile too.' }],
  labels: ['bug'],
  assignees: ['octocat'],
};

beforeAll(async () => {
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
  widgets.issues.push(issue);
  database = await createTestDatabase();
  cleanups.push(database.drop);
  config = testConfig(database.url, {
    ORCH_GITHUB_APP_ID: github.appId,
    ORCH_GITHUB_APP_PRIVATE_KEY: github.privateKeyPem.trim().replaceAll('\n', '\\n'),
    ORCH_GITHUB_API_URL: github.url,
    ORCH_GITHUB_HOST: 'github.example',
  });
  cleanups.push(() => rm(config.blob.dir, { recursive: true, force: true }));
  server = await startTestServer(config, sandboxes);
  cleanups.push(() => server.close());
  db = server.app.get<Db>(DATABASE);
  await server.app.get(IssueCommentDelivery).stop();
  server.app.get(PullRequestSyncService).stop();
  owner = new ApiClient(server.url);
  expect((await owner.login()).status).toBe(200);
  await grantTestRepository(owner);
});

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

/**
 * Creates a viewer of the organization and signs it in. It reads a private
 * project's sessions only when invited to them.
 *
 * @param organizationId - The organization.
 * @returns The user's id and client.
 */
async function account(organizationId: string): Promise<{ id: string; api: ApiClient }> {
  const id = randomUUID();
  const email = `${id}@example.test`;
  const password = 'sample documents password';
  await db
    .insertInto('users')
    .values({
      id,
      email,
      password_hash: await hashPassword(password),
      current_organization_id: organizationId,
      display_name: 'Document reader',
    })
    .execute();
  await db
    .insertInto('organization_members')
    .values({ organization_id: organizationId, user_id: id, role: 'viewer' })
    .onConflict((conflict) =>
      conflict.columns(['organization_id', 'user_id']).doUpdateSet({ role: 'viewer' }),
    )
    .execute();
  await db.deleteFrom('login_attempts').execute();
  const api = new ApiClient(server.url);
  expect((await api.login(email, password)).status).toBe(200);
  return { id, api };
}

/**
 * Starts a worker session from issue #42 and opens its pull request.
 *
 * @returns The session.
 */
async function issueSessionWithPullRequest(): Promise<SessionDetail> {
  const project = await owner.json<Project>('POST', '/api/projects', {
    name: `documents-${randomUUID().slice(0, 8)}`,
    repoUrl: REPO,
    defaultBranch: 'main',
    visibility: 'private',
  });
  const settings = await owner.json<IssueTrackerSettings>(
    'PUT',
    `/api/projects/${project.id}/issue-tracker`,
    { provider: 'github' },
  );
  const trackerId = settings.tracker?.id ?? '';
  const found = await owner.json<IssueSearchResult>(
    'GET',
    `/api/projects/${project.id}/issues?q=%2342`,
  );
  const session = await owner.json<SessionDetail>('POST', '/api/sessions', {
    name: 'documents',
    projectId: project.id,
    issue: { trackerId, issueId: found.issues[0]?.id ?? '' },
  });
  if (session.branch === null) throw new Error('Expected a worker branch');
  github.addBranch(widgets, session.branch);
  await owner.json('POST', `/api/sessions/${session.id}/pull-request`, {
    title: 'Fix the widget search',
    body: 'Closes #42.\n\n- Matches the widget name.',
  });
  const pull = widgets.pulls.at(-1);
  if (pull === undefined) throw new Error('Expected a pull request');
  pull.files = [
    { filename: 'src/search.ts', status: 'modified', additions: 4, deletions: 1 },
    {
      filename: 'src/match.ts',
      status: 'renamed',
      additions: 0,
      deletions: 0,
      previousFilename: 'src/find.ts',
    },
  ];
  return session;
}

it('serves the linked issue and the pull request document to readers of the session only', async () => {
  const session = await issueSessionWithPullRequest();
  const issuePath = `/api/sessions/${session.id}/issue`;
  const documentPath = `/api/sessions/${session.id}/pull-request/document`;

  const read = await owner.json<SessionIssueDocument>('GET', issuePath);
  expect(read).toMatchObject({
    key: '#42',
    title: 'Fix the widget search',
    provider: 'github',
    status: 'open',
    body: 'Match the **widget** name.',
    labels: ['bug'],
    assignees: ['octocat'],
    author: 'octocat',
    commentCount: 1,
    comments: [{ id: '501', author: 'octocat', body: 'Seen on mobile too.' }],
  });
  const document = await owner.json<PullRequestDocument>('GET', documentPath);
  expect(document).toMatchObject({
    body: 'Closes #42.\n\n- Matches the widget name.',
    filesTruncated: false,
    files: [
      { path: 'src/search.ts', previousPath: null, status: 'modified', additions: 4, deletions: 1 },
      { path: 'src/match.ts', previousPath: 'src/find.ts', status: 'renamed' },
    ],
  });

  // In a private project, a viewer who is a project member reads what the
  // session shows; one who is not gets the same 404 as for the session itself.
  const me = await owner.json<Me>('GET', '/api/auth/me');
  const organizationId = me.currentOrganization?.id ?? '';
  const viewer = await account(organizationId);
  await db
    .insertInto('project_members')
    .values({
      project_id: session.projectId ?? '',
      organization_id: organizationId,
      user_id: viewer.id,
      added_by: null,
    })
    .execute();
  expect((await viewer.api.request('GET', `/api/sessions/${session.id}`)).status).toBe(200);
  expect((await viewer.api.request('GET', issuePath)).status).toBe(200);
  expect((await viewer.api.request('GET', documentPath)).status).toBe(200);

  github.addBranch(widgets, 'another-change');
  const another = github.addPullRequest(widgets, {
    head: 'another-change',
    title: 'Another pull request',
  });
  widgets.issues.push({ ...issue, id: 9002, number: 43, title: 'Another issue' });
  const otherPull = `${documentPath}?number=${String(another.number)}`;
  const otherIssue = `${issuePath}?ref=43`;
  expect(await viewer.api.json('GET', otherPull)).toMatchObject({
    number: another.number,
    detail: { title: 'Another pull request' },
  });
  expect(await viewer.api.json('GET', otherIssue)).toMatchObject({
    key: '#43',
    title: 'Another issue',
    comments: [{ id: '501' }],
  });

  const outsider = await account(organizationId);
  expect((await outsider.api.request('GET', `/api/sessions/${session.id}`)).status).toBe(404);
  expect((await outsider.api.request('GET', issuePath)).status).toBe(404);
  expect((await outsider.api.request('GET', documentPath)).status).toBe(404);
  const watch = await owner.json<CreatedShareLink>(
    'POST',
    `/api/sessions/${session.id}/share-links`,
    { role: 'watch', scope: 'instance', expiresInHours: null },
  );
  expect(
    (await outsider.api.request('POST', SHARE_LINK_REDEEM_PATH, { token: watch.token })).status,
  ).toBe(200);
  expect(
    (await outsider.api.request('GET', `/api/projects/${session.projectId ?? ''}`)).status,
  ).toBe(404);
  expect((await outsider.api.request('GET', issuePath)).status).toBe(200);
  expect((await outsider.api.request('GET', `${issuePath}?ref=42`)).status).toBe(200);
  expect(
    (await outsider.api.request('GET', `${documentPath}?number=${document.number}`)).status,
  ).toBe(200);
  // The earlier authorized reads populated the cache; session access alone
  // still cannot read either unlinked document.
  expect((await outsider.api.request('GET', otherPull)).status).toBe(404);
  expect((await outsider.api.request('GET', otherIssue)).status).toBe(404);
});

it("carries what GitHub's own rendering resolved, asked with the full media type and never from the cache", async () => {
  const web = GITHUB;
  const proxied =
    'https://camo.githubusercontent.com/8f4a/68747470733a2f2f706c616365686f6c642e636f2f31783170';
  issue.bodyHtml = [
    `<p>Match the <strong>widget</strong> name, as in <a class="issue-link js-issue-link" href="${REPO}/pull/7">#7</a>.</p>`,
    `<p><a href="${proxied}"><img src="${proxied}" alt="shot" data-canonical-src="https://placehold.co/1x1"></a></p>`,
    '<p><img src="https://evil.example/pixel.png" data-canonical-src="https://placehold.co/2x2"></p>',
  ].join('\n');
  const [comment] = issue.comments;
  if (comment === undefined) throw new Error('Expected a comment');
  comment.bodyHtml = `<p>Seen by <a class="user-mention notranslate" href="${web}/octocat">@octocat</a> too.</p>`;
  try {
    const session = await issueSessionWithPullRequest();
    // Whichever pull request the session got: every one of the repository.
    for (const pull of widgets.pulls) {
      pull.bodyHtml = `<p>Closes <a class="issue-link js-issue-link" href="${REPO}/issues/42">#42</a>.</p>`;
    }
    const before = github.requests.length;

    const read = await owner.json<SessionIssueDocument>('GET', `/api/sessions/${session.id}/issue`);
    expect(read.rendered).toEqual({
      // The image GitHub proxies; the one a rendering would serve from another host is dropped.
      images: [{ source: 'https://placehold.co/1x1', url: proxied }],
      links: [{ text: '#7', url: `${REPO}/pull/7` }],
    });
    expect(read.comments[0]?.rendered).toEqual({
      images: [],
      links: [{ text: '@octocat', url: `${web}/octocat` }],
    });
    const document = await owner.json<PullRequestDocument>(
      'GET',
      `/api/sessions/${session.id}/pull-request/document`,
    );
    expect(document.rendered).toEqual({
      images: [],
      links: [{ text: '#42', url: `${REPO}/issues/42` }],
    });

    const reads = github.requests
      .slice(before)
      .filter(
        (request) =>
          request.method === 'GET' &&
          /\/(?:issues\/42(?:\/comments)?|pulls\/\d+)$/.test(request.path),
      );
    expect(reads.length).toBeGreaterThanOrEqual(3);
    for (const request of reads) {
      expect(request.headers.accept, request.path).toBe('application/vnd.github.full+json');
      // A signed image address lasts five minutes: never an answer confirmed from the cache.
      expect(request.headers['if-none-match'], request.path).toBeUndefined();
    }
  } finally {
    delete issue.bodyHtml;
    delete comment.bodyHtml;
    for (const pull of widgets.pulls) delete pull.bodyHtml;
  }
});

it('resolves the references of a text in one request: identity only, capped, each issue read once', async () => {
  const session = await issueSessionWithPullRequest();
  const path = `/api/sessions/${session.id}/issues/lookup`;
  // Twenty-nine issues, each with a rendering and comments a chip must never read.
  const numbers = Array.from(
    { length: MAX_ISSUE_REFERENCE_LOOKUPS - 1 },
    (_, index) => 101 + index,
  );
  const indexed: FakeIssue[] = numbers.map((number, index) => ({
    ...issue,
    id: 20_000 + index,
    number,
    title: `Referenced issue ${String(number)}`,
    state: index === 1 ? 'closed' : 'open',
    ...(index === 1 ? { stateReason: 'not_planned' } : {}),
    bodyHtml: '<p>Rendered.</p>',
    comments: [{ id: 30_000 + index, body: 'A comment.' }],
  }));
  widgets.issues.push(...indexed);
  const upstream = (from: number) =>
    github.requests.slice(from).filter((request) => request.path.includes('/issues'));
  try {
    const before = github.requests.length;
    const query = [...numbers, 999].map((number) => `ref=${String(number)}`).join('&');
    const found = await owner.json<IssueReferenceLookup>('GET', `${path}?${query}`);
    expect(found).toHaveLength(MAX_ISSUE_REFERENCE_LOOKUPS);
    expect(found[0]).toEqual({
      id: '101:20000',
      key: '#101',
      title: 'Referenced issue 101',
      url: `${REPO}/issues/101`,
      status: 'open',
      provider: 'github',
    });
    expect(found[1]).toMatchObject({ key: '#102', status: 'closed', closedAs: 'not_planned' });
    // A number that names nothing.
    expect(found.at(-1)).toBeNull();

    // One request to the provider per reference, and never its rendering or its comments.
    const reads = upstream(before);
    expect(reads).toHaveLength(MAX_ISSUE_REFERENCE_LOOKUPS);
    for (const request of reads) {
      expect(request.method).toBe('GET');
      expect(request.path).toMatch(/\/issues\/\d+$/);
      expect(request.headers.accept).toBe('application/vnd.github+json');
    }
    expect(new Set(reads.map((request) => request.path)).size).toBe(reads.length);

    // Asked again (another reader, a re-render): answered from the cache.
    const again = github.requests.length;
    expect(await owner.json<IssueReferenceLookup>('GET', `${path}?${query}`)).toEqual(found);
    expect(upstream(again)).toHaveLength(0);

    // A hundred references at once are refused, not read.
    const hundred = Array.from({ length: 100 }, (_, index) => `ref=${String(index + 1)}`).join('&');
    const refusedFrom = github.requests.length;
    expect((await owner.request('GET', `${path}?${hundred}`)).status).toBe(400);
    expect((await owner.request('GET', path)).status).toBe(400);
    expect((await owner.request('GET', `${path}?ref=not%20a%20ref`)).status).toBe(400);
    expect(upstream(refusedFrom)).toHaveLength(0);

    // A pull request's number is not an issue: its chip stays neutral.
    const pull = widgets.pulls.at(-1)?.number ?? 0;
    expect(await owner.json('GET', `${path}?ref=${String(pull)}&ref=42`)).toEqual([
      null,
      expect.objectContaining({ key: '#42', title: 'Fix the widget search' }),
    ]);
  } finally {
    for (const added of indexed) widgets.issues.splice(widgets.issues.indexOf(added), 1);
  }
});

it('answers 404 for a session without an issue or a pull request, and when the issue is gone', async () => {
  const plain = await owner.json<SessionDetail>('POST', '/api/sessions', { name: 'plain' });
  expect((await owner.request('GET', `/api/sessions/${plain.id}/issue`)).status).toBe(404);
  expect(
    (await owner.request('GET', `/api/sessions/${plain.id}/pull-request/document`)).status,
  ).toBe(404);

  const session = await issueSessionWithPullRequest();
  widgets.issues.splice(widgets.issues.indexOf(issue), 1);
  try {
    const gone = await owner.request('GET', `/api/sessions/${session.id}/issue`);
    expect(gone.status).toBe(404);
    expect(await gone.json()).toMatchObject({ message: 'The issue was not found in the tracker.' });
  } finally {
    widgets.issues.push(issue);
  }
});
