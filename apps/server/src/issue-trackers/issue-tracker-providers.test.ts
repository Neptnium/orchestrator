import { afterEach, expect, it, vi } from 'vitest';
import { githubIssues } from '../github/github-issues.js';
import { TrackerRequestError } from './issue-tracker-provider.js';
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

it('GitHub details carry labels, assignees, the author and the first comments', async () => {
  const issue = {
    id: 3042,
    number: 42,
    title: 'Read this',
    html_url: 'https://github.example/org/repo/issues/42',
    state: 'open',
    body: 'Body',
    user: { login: 'ada' },
    labels: [{ name: 'bug' }, 'ui'],
    assignees: [{ login: 'grace' }],
    comments: 1,
    created_at: '2026-12-18T09:00:00Z',
    updated_at: '2026-12-19T09:00:00Z',
  };
  const request = vi
    .fn<Parameters<typeof githubIssues>[1]>()
    .mockResolvedValueOnce(issue)
    .mockResolvedValueOnce([
      { id: 7, user: null, body: 'First', created_at: '2026-12-18T10:00:00Z' },
    ]);
  const tracker = githubIssues({ owner: 'org', name: 'repo' }, request);
  expect(await tracker.detail?.('42:3042', signal)).toMatchObject({
    key: '#42',
    body: 'Body',
    labels: ['bug', 'ui'],
    assignees: ['grace'],
    author: 'ada',
    commentCount: 1,
    comments: [{ id: '7', author: null, body: 'First', createdAt: '2026-12-18T10:00:00Z' }],
  });
  expect(request.mock.calls[1]?.[1]).toMatchObject({
    path: '/issues/42/comments',
    query: { per_page: 50 },
  });
  // Another issue behind the same number (recreated) is not this one.
  request.mockResolvedValueOnce({ ...issue, id: 9999 });
  expect(await tracker.detail?.('42:3042', signal)).toBeNull();
});

it("GitHub details ask for GitHub's rendering, anew, and say what it resolved", async () => {
  const proxied =
    'https://camo.githubusercontent.com/8f4a/68747470733a2f2f706c616365686f6c642e636f2f31783170';
  const request = vi
    .fn<Parameters<typeof githubIssues>[1]>()
    .mockResolvedValueOnce({
      id: 3042,
      number: 42,
      title: 'Read this',
      html_url: 'https://github.example/org/repo/issues/42',
      state: 'open',
      body: 'See #7\n\n![shot](https://placehold.co/1x1)',
      body_html: [
        '<p>See <a class="issue-link js-issue-link" href="https://github.example/org/repo/pull/7">#7</a></p>',
        `<p><a href="${proxied}"><img src="${proxied}" alt="shot" data-canonical-src="https://placehold.co/1x1"></a></p>`,
      ].join('\n'),
      comments: 1,
    })
    .mockResolvedValueOnce([
      {
        id: 7,
        user: { login: 'ada' },
        body: 'Done in 1a2b3c4',
        body_html:
          '<p>Done in <a class="commit-link" href="https://github.example/org/repo/commit/1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d"><tt>1a2b3c4</tt></a></p>',
        created_at: '2026-12-18T10:00:00Z',
      },
    ]);
  const detail = await githubIssues({ owner: 'org', name: 'repo' }, request).detail?.(
    '42:3042',
    signal,
  );
  expect(detail?.rendered).toEqual({
    images: [{ source: 'https://placehold.co/1x1', url: proxied }],
    links: [{ text: '#7', url: 'https://github.example/org/repo/pull/7' }],
  });
  expect(detail?.comments[0]?.rendered).toEqual({
    images: [],
    links: [
      {
        text: '1a2b3c4',
        url: 'https://github.example/org/repo/commit/1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d',
      },
    ],
  });
  // A signed image address lasts five minutes: never an answer confirmed from the cache.
  for (const [, args] of request.mock.calls) {
    expect(args).toMatchObject({
      accept: 'application/vnd.github.full+json',
      conditional: false,
    });
  }
});

it('GitHub references are one plain read each: identity and state, no rendering, no comments', async () => {
  const raw = {
    id: 3042,
    number: 42,
    title: 'Read this',
    html_url: 'https://github.example/org/repo/issues/42',
    state: 'closed',
    state_reason: 'not_planned',
    body: 'A long body the chip does not draw.',
    comments: 12,
  };
  const request = vi.fn<Parameters<typeof githubIssues>[1]>().mockResolvedValueOnce(raw);
  const tracker = githubIssues({ owner: 'org', name: 'repo' }, request);
  expect(await tracker.reference?.('42', signal)).toEqual({
    id: '42:3042',
    key: '#42',
    title: 'Read this',
    url: 'https://github.example/org/repo/issues/42',
    status: 'closed',
    closedAs: 'not_planned',
  });
  expect(request).toHaveBeenCalledTimes(1);
  const [, args] = request.mock.calls[0] ?? [];
  expect(args).toMatchObject({ method: 'GET', path: '/issues/42' });
  // The default representation, validated from the cache: never `body_html`.
  expect(args).not.toHaveProperty('accept');
  expect(args).not.toHaveProperty('conditional');

  // A pull request answers the issue address too: it is not an issue.
  request.mockResolvedValueOnce({ ...raw, state: 'open', pull_request: {} });
  expect(await tracker.reference?.('42', signal)).toBeNull();
  // Open: no closing reason.
  request.mockResolvedValueOnce({ ...raw, state: 'open', state_reason: null });
  expect(await tracker.reference?.('42', signal)).not.toHaveProperty('closedAs');
  // Not a number: nothing is asked.
  request.mockClear();
  expect(await tracker.reference?.('ABC-1', signal)).toBeNull();
  expect(await tracker.reference?.('0', signal)).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('GitHub details without a rendering carry none', async () => {
  const request = vi.fn<Parameters<typeof githubIssues>[1]>().mockResolvedValueOnce({
    id: 3042,
    number: 42,
    title: 'Read this',
    html_url: 'https://github.example/org/repo/issues/42',
    state: 'open',
    body: 'See #7',
    comments: 0,
  });
  const detail = await githubIssues({ owner: 'org', name: 'repo' }, request).detail?.(
    '42:3042',
    signal,
  );
  expect(detail).not.toBeNull();
  expect(detail).not.toHaveProperty('rendered');
});

it('Jira details read labels, people and comments, with ISO times', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    Response.json({
      id: '10',
      key: 'OPS-10',
      fields: {
        summary: 'Alert',
        status: { name: 'Open' },
        description: { type: 'doc', content: [{ type: 'text', text: 'Body' }] },
        labels: ['infra'],
        assignee: { displayName: 'Grace' },
        reporter: { displayName: 'Ada' },
        created: '2026-12-18T10:00:00.000+0100',
        updated: '2026-12-19T10:00:00.000+0100',
        comment: {
          total: 1,
          comments: [
            {
              id: '5',
              author: { displayName: 'Lin' },
              body: { type: 'doc', content: [{ type: 'text', text: 'Seen' }] },
              created: '2026-12-18T11:00:00.000+0100',
            },
          ],
        },
      },
    }),
  );
  vi.stubGlobal('fetch', fetch);
  const tracker = jiraIssues({
    site: 'demo.atlassian.net',
    cloudId: null,
    projectKey: 'OPS',
    email: 'jira@example.test',
    token: 'fixture-jira-credential',
  });
  expect(await tracker.detail?.('10', signal)).toMatchObject({
    key: 'OPS-10',
    body: 'Body',
    labels: ['infra'],
    assignees: ['Grace'],
    author: 'Ada',
    createdAt: '2026-12-18T09:00:00.000Z',
    commentCount: 1,
    comments: [{ id: '5', author: 'Lin', body: 'Seen', createdAt: '2026-12-18T10:00:00.000Z' }],
  });
  expect(fetch.mock.calls[0]?.[0]).toEqual(
    expect.stringContaining('fields=summary,status,description,labels'),
  );
  expect(await tracker.detail?.('not-a-number', signal)).toBeNull();
});

it('Linear details stay in the team and list comments oldest first', async () => {
  const node = {
    id: ISSUE_ID,
    identifier: 'UI-45',
    title: 'Layout',
    url: 'https://linear.app/acme/issue/ui-45',
    description: 'Body',
    team: { id: TEAM_ID },
    state: { name: 'Todo' },
    labels: { nodes: [{ name: 'design' }] },
    assignee: { name: 'Grace' },
    creator: null,
    createdAt: '2026-12-18T09:00:00.000Z',
    updatedAt: '2026-12-19T09:00:00.000Z',
    comments: {
      nodes: [
        { id: 'c2', body: 'Second', createdAt: '2026-12-19T08:00:00.000Z', user: null },
        { id: 'c1', body: 'First', createdAt: '2026-12-18T10:00:00.000Z', user: { name: 'Ada' } },
      ],
    },
  };
  vi.stubGlobal(
    'fetch',
    vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ data: { issues: { nodes: [node] } } }))
      .mockResolvedValueOnce(
        Response.json({ data: { issues: { nodes: [{ ...node, team: { id: ISSUE_ID } }] } } }),
      ),
  );
  const tracker = linearIssues({ teamId: TEAM_ID, token: 'fixture-linear-credential' });
  const detail = await tracker.detail?.(ISSUE_ID, signal);
  expect(detail).toMatchObject({ key: 'UI-45', labels: ['design'], assignees: ['Grace'] });
  expect(detail?.comments.map((comment) => comment.id)).toEqual(['c1', 'c2']);
  expect(await tracker.detail?.(ISSUE_ID, signal)).toBeNull();
});

it('keeps the tracker’s Retry-After on a 429, so reads wait it out', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response('slow down', { status: 429, headers: { 'Retry-After': '30' } }),
      ),
  );
  const tracker = linearIssues({ teamId: TEAM_ID, token: 'fixture-linear-credential' });
  const before = Date.now();
  const failure = await tracker.detail?.(ISSUE_ID, signal).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(TrackerRequestError);
  const { status, retryAt } = failure as TrackerRequestError;
  expect(status).toBe(429);
  expect(retryAt?.getTime()).toBeGreaterThanOrEqual(before + 30_000);
  expect(retryAt?.getTime()).toBeLessThan(before + 32_000);
});

it('GitHub lists open issues by label with labels and assignees, and closes an issue', async () => {
  const request = vi.fn<Parameters<typeof githubIssues>[1]>().mockResolvedValueOnce([
    {
      id: 3042,
      number: 42,
      title: 'Labelled',
      html_url: 'https://github.example/org/repo/issues/42',
      state: 'open',
      body: 'Body',
      labels: [{ name: 'agent' }, 'bug'],
      assignees: [{ login: 'octo' }],
    },
    {
      id: 3043,
      number: 43,
      title: 'A pull request',
      html_url: 'https://github.example/org/repo/issues/43',
      state: 'open',
      pull_request: {},
    },
  ]);
  const tracker = githubIssues({ owner: 'org', name: 'repo' }, request);
  expect(await tracker.listLabeled!('agent', signal)).toEqual([
    {
      id: '42:3042',
      key: '#42',
      title: 'Labelled',
      status: 'open',
      url: 'https://github.example/org/repo/issues/42',
      body: 'Body',
      labels: ['agent', 'bug'],
      assignees: ['octo'],
    },
  ]);
  expect(request.mock.calls[0]).toEqual([
    { issues: 'read' },
    {
      method: 'GET',
      path: '/issues',
      query: { labels: 'agent', state: 'open', sort: 'updated', per_page: 50 },
      signal,
    },
  ]);
  request.mockResolvedValueOnce({});
  await tracker.closeIssue!('42:3042', null, signal);
  expect(request.mock.calls[1]).toEqual([
    { issues: 'write' },
    {
      method: 'PATCH',
      path: '/issues/42',
      body: { state: 'closed', state_reason: 'completed' },
      signal,
    },
  ]);
});

it('Jira lists by label in a quoted JQL value, refuses other labels, and transitions to done', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
    Response.json({
      issues: [
        {
          id: '10',
          key: 'OPS-10',
          fields: {
            summary: 'Alert',
            status: { name: 'Open' },
            labels: ['agent'],
            assignee: { displayName: 'Ada' },
          },
        },
      ],
    }),
  );
  vi.stubGlobal('fetch', fetch);
  const tracker = jiraIssues({
    site: 'demo.atlassian.net',
    cloudId: null,
    projectKey: 'OPS',
    email: 'jira@example.test',
    token: 'fixture-jira-credential',
  });
  const [issue] = await tracker.listLabeled!('agent', signal);
  expect(issue).toMatchObject({ id: '10', key: 'OPS-10', labels: ['agent'], assignees: ['Ada'] });
  const body = JSON.parse(fetch.mock.calls[0]![1]!.body as string) as { jql: string };
  expect(body.jql).toBe(
    'project = "OPS" AND labels = "agent" AND statusCategory != Done ORDER BY updated DESC',
  );
  await expect(tracker.listLabeled!('a" OR project = OTHER', signal)).rejects.toThrow(
    'Invalid label',
  );
  expect(fetch).toHaveBeenCalledTimes(1);

  fetch
    .mockResolvedValueOnce(
      Response.json({
        transitions: [
          {
            id: '11',
            name: 'Start',
            to: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
          },
          { id: '31', name: 'Finish', to: { name: 'Done', statusCategory: { key: 'done' } } },
        ],
      }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  await tracker.closeIssue!('10', null, signal);
  expect(JSON.parse(fetch.mock.calls[2]![1]!.body as string)).toEqual({ transition: { id: '31' } });
});

it('Linear lists by label as a GraphQL variable and moves an issue to the named state', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json({
        data: {
          issues: {
            nodes: [
              {
                id: ISSUE_ID,
                identifier: 'ENG-1',
                title: 'Task',
                description: 'Do it',
                url: 'https://linear.app/acme/issue/ENG-1',
                team: { id: TEAM_ID },
                state: { name: 'Todo' },
                labels: { nodes: [{ name: 'Agent' }] },
                assignee: null,
              },
            ],
          },
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        data: {
          workflowStates: {
            nodes: [
              { id: TEAM_ID, name: 'Done', type: 'completed', position: 3 },
              { id: ISSUE_ID, name: 'Shipped', type: 'completed', position: 4 },
            ],
          },
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({ data: { issueUpdate: { success: true } } }));
  vi.stubGlobal('fetch', fetch);
  const tracker = linearIssues({ teamId: TEAM_ID, token: 'fixture-linear-credential' });
  const issues = await tracker.listLabeled!('agent"}', signal);
  expect(issues).toMatchObject([{ key: 'ENG-1', body: 'Do it', labels: ['Agent'], assignees: [] }]);
  const listed = JSON.parse(fetch.mock.calls[0]![1]!.body as string) as {
    query: string;
    variables: { filter: { labels: unknown } };
  };
  expect(listed.query).not.toContain('agent');
  expect(listed.variables.filter.labels).toEqual({ name: { eqIgnoreCase: 'agent"}' } });
  await tracker.closeIssue!(ISSUE_ID, 'shipped', signal);
  const update = JSON.parse(fetch.mock.calls[2]![1]!.body as string) as {
    variables: { input: { stateId: string } };
  };
  expect(update.variables.input.stateId).toBe(ISSUE_ID);
});
