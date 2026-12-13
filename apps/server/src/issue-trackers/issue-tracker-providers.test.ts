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
