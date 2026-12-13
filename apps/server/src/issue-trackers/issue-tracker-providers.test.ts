import { afterEach, expect, it, vi } from 'vitest';
import { githubIssues } from '../github/github-issues.js';
import { jiraIssues } from './jira-issues.js';
import { linearIssues } from './linear-issues.js';

const TEAM_ID = 'f5337c82-5ac8-43b0-baaa-a0114b65db1e';
const ISSUE_ID = '61cbf32e-0a0c-4c73-83c9-f146dff9f4ab';
const signal = new AbortController().signal;

afterEach(() => vi.unstubAllGlobals());

it('GitHub rejects pull requests and results outside the scoped repository', async () => {
  const valid = {
    id: 3042,
    number: 42,
    title: 'Read this',
    html_url: 'https://github.example/org/repo/issues/42',
    state: 'open',
  };
  const request = vi.fn<Parameters<typeof githubIssues>[1]>().mockResolvedValue({
    items: [
      valid,
      {
        ...valid,
        number: 43,
        html_url: 'https://github.example/org/repo/issues/43',
        pull_request: {},
      },
      { ...valid, number: 44, html_url: 'https://github.example/org/private/issues/44' },
    ],
  });
  const result = await githubIssues({ owner: 'org', name: 'repo' }, request).search(
    'repo:other/private',
    signal,
  );
  const [permissions, args] = request.mock.calls[0]!;
  expect(permissions).toEqual({ issues: 'read' });
  expect(args.query?.q).toBe('repo:org/repo is:issue "repo" "other" "private"');
  expect(result).toEqual([
    { id: '42:3042', key: '#42', title: 'Read this', status: 'open', url: valid.html_url },
  ]);
});

it('Jira sends scoped tokens to the Atlassian API and removes JQL syntax from a term', async () => {
  const cloudId = 'c5b62a67-018e-4d12-8dcb-affca9dbac05';
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    Response.json({
      issues: [{ id: '10', key: 'OPS-10', fields: { summary: 'Alert', status: { name: 'Open' } } }],
    }),
  );
  vi.stubGlobal('fetch', fetch);
  const tracker = jiraIssues({
    site: 'demo.atlassian.net',
    cloudId,
    projectKey: 'OPS',
    email: 'jira@example.test',
    token: 'fixture-jira-credential',
  });
  const issues = await tracker.search('"` OR project = OTHER', signal);
  expect(fetch).toHaveBeenCalledWith(
    `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3/search/jql`,
    expect.objectContaining({
      redirect: 'error',
      body: JSON.stringify({
        jql: 'project = "OPS" AND (text ~ "OR project OTHER") ORDER BY updated DESC',
        fields: ['summary', 'status'],
        maxResults: 20,
      }),
    }),
  );
  expect(issues[0]?.url).toBe('https://demo.atlassian.net/browse/OPS-10');
});

it('Linear rejects partial GraphQL responses and omits the provider error body', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      Response.json({
        data: { issues: { nodes: [{ id: ISSUE_ID }] } },
        errors: [{ message: 'private upstream error' }],
      }),
    ),
  );
  await expect(
    linearIssues({ teamId: TEAM_ID, token: 'fixture-linear-credential' }).get(ISSUE_ID, signal),
  ).rejects.toThrow('Issue tracker request failed');
});

it('Jira searches text resembling an issue key even when that key does not exist', async () => {
  const match = { id: '12', key: 'ENG-12', fields: { summary: 'UTF-8 support' } };
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation((_input, request) => {
    if (typeof request?.body === 'string' && request.body.includes('key =')) {
      return Promise.resolve(
        Response.json({ errorMessages: ['Issue key does not exist'] }, { status: 400 }),
      );
    }
    if (request?.method !== 'POST') return Promise.resolve(new Response(null, { status: 404 }));
    return Promise.resolve(Response.json({ issues: [match] }));
  });
  vi.stubGlobal('fetch', fetch);
  const tracker = jiraIssues({
    site: 'demo.atlassian.net',
    cloudId: null,
    projectKey: 'ENG',
    email: 'jira@example.test',
    token: 'fixture-jira-credential',
  });
  for (const term of ['utf-8', 'ENG-99999']) {
    expect((await tracker.search(term, signal)).map((issue) => issue.key)).toEqual(['ENG-12']);
  }
});

it('Jira returns an exact key match once and creates a replacement for a deleted comment', async () => {
  const match = { id: '12', key: 'ENG-12', fields: { summary: 'UTF-8 support' } };
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation((input, request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.endsWith('/ENG-12')) return Promise.resolve(Response.json(match));
    if (url.pathname.endsWith('/search/jql'))
      return Promise.resolve(Response.json({ issues: [match] }));
    if (request?.method === 'PUT') return Promise.resolve(new Response(null, { status: 404 }));
    return Promise.resolve(Response.json({ id: '101' }));
  });
  vi.stubGlobal('fetch', fetch);
  const tracker = jiraIssues({
    site: 'demo.atlassian.net',
    cloudId: null,
    projectKey: 'ENG',
    email: 'jira@example.test',
    token: 'fixture-jira-credential',
  });
  expect((await tracker.search('eng-12', signal)).map((issue) => issue.key)).toEqual(['ENG-12']);
  await expect(tracker.writeComment('12', '100', 'PR merged', signal)).resolves.toBe('101');
  expect(fetch.mock.calls.slice(-2).map(([url, request]) => [url, request?.method])).toEqual([
    ['https://demo.atlassian.net/rest/api/3/issue/12/comment/100', 'PUT'],
    ['https://demo.atlassian.net/rest/api/3/issue/12/comment', 'POST'],
  ]);
});

it('Linear confirms an edit failure refers to a missing comment before replacing it', async () => {
  const commentId = 'c0d3642f-4d91-4af0-949a-170e07c515dd';
  const newCommentId = '407693af-3ed4-48b3-a0b5-5382ecc18fec';
  let exists = true;
  let creates = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof globalThis.fetch>().mockImplementation((_input, request) => {
      const body = typeof request?.body === 'string' ? request.body : '{}';
      const { query, variables } = JSON.parse(body) as { query: string; variables: unknown };
      if (query.includes('mutation UpdateComment')) {
        return Promise.resolve(Response.json({ errors: [{ message: 'Cannot update comment' }] }));
      }
      if (query.includes('query CommentExists')) {
        expect(variables).toEqual({
          filter: { id: { eq: commentId }, issue: { id: { eq: ISSUE_ID } } },
        });
        return Promise.resolve(
          Response.json({ data: { comments: { nodes: exists ? [{ id: commentId }] : [] } } }),
        );
      }
      if (!query.includes('mutation CreateComment')) throw new Error('Unexpected Linear operation');
      creates++;
      return Promise.resolve(
        Response.json({
          data: { commentCreate: { success: true, comment: { id: newCommentId } } },
        }),
      );
    }),
  );
  const tracker = linearIssues({ teamId: TEAM_ID, token: 'fixture-linear-credential' });
  await expect(tracker.writeComment(ISSUE_ID, commentId, 'PR merged', signal)).rejects.toThrow(
    'Issue tracker request failed',
  );
  expect(creates).toBe(0);
  exists = false;
  await expect(tracker.writeComment(ISSUE_ID, commentId, 'PR merged', signal)).resolves.toBe(
    newCommentId,
  );
  expect(creates).toBe(1);
});
