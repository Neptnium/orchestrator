import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FakeGitHub,
  type FakeInstallation,
  type FakeRepository,
  type FakeToken,
} from '../../test/fake-github.js';
import { GitHostError, type GitHostErrorKind } from '../git-host/git-host-provider.js';
import {
  GITHUB_API_VERSION,
  type GitHubAuth,
  GitHubHttp,
  type GitHubHttpOptions,
  type GitHubRequest,
  nextPageUrl,
} from './github-http.js';

let fake: FakeGitHub;
let installation: FakeInstallation;
let repository: FakeRepository;
let token: FakeToken;

const REPOSITORY = '/repos/acme/widgets';

beforeEach(async () => {
  fake = await FakeGitHub.start();
  installation = fake.addInstallation({ account: 'acme' });
  repository = fake.addRepository({ owner: 'acme', name: 'widgets' });
  token = fake.issueToken(installation, [repository]);
});

afterEach(async () => {
  await fake.close();
});

function auth(scope = 'test', rateLimitKey = 'installation:1'): GitHubAuth {
  return { token: token.token, scope, rateLimitKey };
}

interface LogLine {
  level: string;
  message: string;
  fields: unknown;
}

/** A transport on the fake's clock, whose waits are recorded and advance that clock. */
function client(options: Partial<GitHubHttpOptions> = {}): {
  http: GitHubHttp;
  sleeps: number[];
  lines: LogLine[];
} {
  const sleeps: number[] = [];
  const lines: LogLine[] = [];
  const log =
    (level: string) =>
    (message: string, fields?: unknown): void => {
      lines.push({ level, message, fields });
    };
  const http = new GitHubHttp({
    apiUrl: fake.url,
    userAgent: 'orch-test',
    now: () => fake.now(),
    sleep: (ms) => {
      sleeps.push(ms);
      fake.advance(ms);
      return Promise.resolve();
    },
    logger: { debug: log('debug'), info: log('info'), warn: log('warn') },
    ...options,
  });
  return { http, sleeps, lines };
}

/** Runs a call that must fail and returns its error, checked to be free of the token. */
async function failure(call: Promise<unknown>, kind: GitHostErrorKind): Promise<GitHostError> {
  const error = await call.then(
    () => {
      throw new Error('expected the call to fail');
    },
    (caught: unknown) => caught,
  );
  if (!(error instanceof GitHostError)) throw error;
  expect(error.kind).toBe(kind);
  expect(error.cause).toBeUndefined();
  for (const text of [error.message, error.stack ?? '', JSON.stringify(error), String(error)]) {
    expect(text).not.toContain(token.token);
  }
  return error;
}

describe('GitHubHttp: requests', () => {
  it('sends the token, a user agent, the JSON media type and the API version', async () => {
    const { http } = client();
    const response = await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    expect(response.body).toMatchObject({ full_name: 'acme/widgets' });
    expect(response.notModified).toBe(false);
    expect(response.nextUrl).toBeNull();
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]).toMatchObject({ method: 'GET', path: REPOSITORY, status: 200 });
    expect(fake.requests[0]?.headers).toMatchObject({
      authorization: `Bearer ${token.token}`,
      'user-agent': 'orch-test',
      accept: 'application/vnd.github+json',
      'x-github-api-version': GITHUB_API_VERSION,
    });
  });

  it('sends query parameters and a JSON body', async () => {
    fake.addBranch(repository, 'feature');
    const { http } = client();
    const created = await http.request({
      method: 'POST',
      path: `${REPOSITORY}/pulls`,
      body: { title: 'A change', head: 'feature', base: 'main' },
      auth: auth(),
    });
    expect(created.body).toMatchObject({ number: 1, title: 'A change' });
    expect(fake.requests[0]?.headers['content-type']).toBe('application/json');
    await http.request({
      method: 'GET',
      path: `${REPOSITORY}/pulls`,
      query: { state: 'all', per_page: 5, skipped: undefined },
      auth: auth(),
    });
    expect(fake.requests[1]?.query).toEqual({ state: 'all', per_page: '5' });
  });

  it('keeps the base path of a GitHub Enterprise Server API', async () => {
    const enterprise = await FakeGitHub.start({ basePath: '/api/v3' });
    try {
      const account = enterprise.addInstallation({ account: 'acme' });
      const repo = enterprise.addRepository({ owner: 'acme', name: 'widgets' });
      const pull = enterprise.addPullRequest(repo, { head: 'feature' });
      for (let index = 0; index < 5; index += 1) {
        enterprise.addCommit(pull, { message: `commit ${index}` });
      }
      const issued = enterprise.issueToken(account, [repo]);
      const http = new GitHubHttp({ apiUrl: enterprise.url, userAgent: 'orch-test' });
      expect(enterprise.url).toMatch(/\/api\/v3$/);
      const pages = await http.requestAllPages({
        method: 'GET',
        path: `${REPOSITORY}/pulls/1/commits`,
        query: { per_page: 2 },
        auth: { token: issued.token, scope: 'test', rateLimitKey: 'test' },
      });
      expect(pages.map((page) => (page as unknown[]).length)).toEqual([2, 2, 1]);
      expect(enterprise.requests.map((request) => request.status)).toEqual([200, 200, 200]);
    } finally {
      await enterprise.close();
    }
  });
});

describe('GitHubHttp: conditional requests (ETag)', () => {
  it('revalidates with If-None-Match and returns the cached body on 304', async () => {
    const { http } = client();
    const first = await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    const quotaAfterFirst = fake.rateLimit.remaining;
    const second = await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });

    expect(first.notModified).toBe(false);
    expect(second.notModified).toBe(true);
    expect(second.body).toEqual(first.body);
    expect(fake.requests[0]?.headers['if-none-match']).toBeUndefined();
    expect(fake.requests[1]?.headers['if-none-match']).toMatch(/^W\/"/);
    expect(fake.requests.map((request) => request.status)).toEqual([200, 304]);
    // What makes polling cheap: a 304 costs no rate limit quota.
    expect(fake.rateLimit.remaining).toBe(quotaAfterFirst);
  });

  it('returns new data as soon as the resource changes', async () => {
    const { http } = client();
    await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    repository.archived = true;
    const changed = await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    expect(changed.notModified).toBe(false);
    expect(changed.body).toMatchObject({ archived: true });
    const again = await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    expect(again.notModified).toBe(true);
    expect(again.body).toMatchObject({ archived: true });
    expect(fake.requests.map((request) => request.status)).toEqual([200, 200, 304]);
  });

  it('gives every caller its own copy of a cached body', async () => {
    const { http } = client();
    await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    const second = await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    (second.body as Record<string, unknown>).name = 'changed by a caller';
    const third = await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    expect(third.notModified).toBe(true);
    expect(third.body).toMatchObject({ name: 'widgets' });
  });

  it('asks for another media type when told, and caches that representation apart', async () => {
    const { http } = client();
    const full = 'application/vnd.github.full+json';
    await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    await http.request({ method: 'GET', path: REPOSITORY, accept: full, auth: auth() });
    await http.request({ method: 'GET', path: REPOSITORY, accept: full, auth: auth() });
    await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    expect(fake.requests.map((request) => request.headers.accept)).toEqual([
      'application/vnd.github+json',
      full,
      full,
      'application/vnd.github+json',
    ]);
    // The first answer of each representation is not validated against the other's.
    expect(fake.requests.map((request) => request.headers['if-none-match'] !== undefined)).toEqual([
      false,
      false,
      true,
      true,
    ]);
  });

  it('keeps cached answers apart per credential scope and per query', async () => {
    const { http } = client();
    await http.request({ method: 'GET', path: REPOSITORY, auth: auth('scope-a') });
    await http.request({ method: 'GET', path: REPOSITORY, auth: auth('scope-b') });
    await http.request({ method: 'GET', path: REPOSITORY, query: { x: 1 }, auth: auth('scope-a') });
    expect(fake.requests.map((request) => request.headers['if-none-match'])).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    await http.request({ method: 'GET', path: REPOSITORY, auth: auth('scope-b') });
    expect(fake.requests[3]?.status).toBe(304);
  });

  it('never makes a POST conditional', async () => {
    fake.addBranch(repository, 'one');
    fake.addBranch(repository, 'two');
    const { http } = client();
    for (const head of ['one', 'two']) {
      const created = await http.request({
        method: 'POST',
        path: `${REPOSITORY}/pulls`,
        body: { title: head, head, base: 'main' },
        auth: auth(),
      });
      expect(created.notModified).toBe(false);
    }
    expect(fake.requests.map((request) => request.headers['if-none-match'])).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('bounds the cache: the least recently used answer is dropped first', async () => {
    const other = fake.addRepository({ owner: 'acme', name: 'gadgets' });
    token = fake.issueToken(installation, [repository, other]);
    const size = JSON.stringify(
      (await client().http.request({ method: 'GET', path: REPOSITORY, auth: auth() })).body,
    ).length;
    fake.requests.length = 0;

    // Room for one answer, not two.
    const { http } = client({ responseCacheChars: Math.round(size * 1.5) });
    const get = (path: string) => http.request({ method: 'GET', path, auth: auth() });
    await get(REPOSITORY);
    await get(REPOSITORY);
    await get('/repos/acme/gadgets');
    await get(REPOSITORY);
    await get(REPOSITORY);
    expect(fake.requests.map((request) => request.status)).toEqual([200, 304, 200, 200, 304]);

    const none = client({ responseCacheChars: 10 }).http;
    fake.requests.length = 0;
    await none.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    await none.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    expect(fake.requests.map((request) => request.status)).toEqual([200, 200]);
  });

  it('fails on a 304 it did not ask for', async () => {
    fake.failNext({ status: 304 });
    const { http } = client();
    const error = await failure(
      http.request({ method: 'GET', path: REPOSITORY, auth: auth() }),
      'server',
    );
    expect(error.message).toContain('304 without a conditional request');
  });
});

describe('GitHubHttp: pagination', () => {
  beforeEach(() => {
    const pull = fake.addPullRequest(repository, { head: 'feature' });
    for (let index = 0; index < 250; index += 1) {
      fake.addCommit(pull, { message: `commit ${index}` });
    }
  });

  const commits = { method: 'GET', path: `${REPOSITORY}/pulls/1/commits` } as const;

  it('follows the Link header to the last page, in order', async () => {
    const { http } = client();
    const pages = await http.requestAllPages({
      ...commits,
      query: { per_page: 100 },
      auth: auth(),
    });
    const messages = pages.flatMap((page) =>
      (page as { commit: { message: string } }[]).map((item) => item.commit.message),
    );
    expect(pages.map((page) => (page as unknown[]).length)).toEqual([100, 100, 50]);
    expect(messages[0]).toBe('commit 0');
    expect(messages[249]).toBe('commit 249');
    expect(new Set(messages).size).toBe(250);
    expect(fake.requests.map((request) => request.query.page)).toEqual([undefined, '2', '3']);
    expect(fake.requests.map((request) => request.query.per_page)).toEqual(['100', '100', '100']);
  });

  it('revalidates every page: an unchanged list costs no quota', async () => {
    const { http } = client();
    const first = await http.requestAllPages({
      ...commits,
      query: { per_page: 100 },
      auth: auth(),
    });
    const quota = fake.rateLimit.remaining;
    const second = await http.requestAllPages({
      ...commits,
      query: { per_page: 100 },
      auth: auth(),
    });
    expect(second).toEqual(first);
    expect(fake.requests.slice(3).map((request) => request.status)).toEqual([304, 304, 304]);
    expect(fake.rateLimit.remaining).toBe(quota);
  });

  it.each([true, false])(
    'spends nothing on an unchanged list whether or not a 304 carries Link (%s)',
    async (linkOn304) => {
      fake.etagCoversLink = false;
      fake.linkOn304 = linkOn304;
      const { http } = client();
      const list = { ...commits, query: { per_page: 100 }, auth: auth() };
      const first = await http.requestAllPages(list);
      const quota = fake.rateLimit.remaining;
      expect(await http.requestAllPages(list)).toEqual(first);
      // The last page holds 50 of 100: a new item would have changed it.
      expect(fake.requests.slice(3).map((request) => request.status)).toEqual([304, 304, 304]);
      expect(fake.rateLimit.remaining).toBe(quota);
    },
  );

  describe('a list that grows past a full page whose items did not change', () => {
    const count = (pages: unknown[]): number =>
      pages.reduce<number>((total, page) => total + (page as unknown[]).length, 0);
    const exactlyOnePage = (): { list: GitHubRequest; add: () => void } => {
      const pull = fake.addPullRequest(repository, { head: 'exactly-one-page' });
      for (let index = 0; index < 100; index += 1) fake.addCommit(pull, { message: `c${index}` });
      return {
        list: {
          method: 'GET',
          path: `${REPOSITORY}/pulls/${pull.number}/commits`,
          query: { per_page: 100 },
          auth: auth(),
        },
        add: () => {
          fake.addCommit(pull, { message: 'one more' });
        },
      };
    };

    it('uses the Link header of the 304 to find the new page', async () => {
      // A host whose ETag is a digest of the body: the first page still answers 304.
      fake.etagCoversLink = false;
      const { list, add } = exactlyOnePage();
      const { http } = client();
      expect(count(await http.requestAllPages(list))).toBe(100);
      add();
      fake.requests.length = 0;
      const pages = await http.requestAllPages(list);
      expect(count(pages)).toBe(101);
      expect(fake.requests.map((request) => [request.query.page, request.status])).toEqual([
        [undefined, 304],
        ['2', 200],
      ]);

      // The new link is remembered: the next poll is two free 304s.
      fake.requests.length = 0;
      expect(count(await http.requestAllPages(list))).toBe(101);
      expect(fake.requests.map((request) => request.status)).toEqual([304, 304]);
    });

    it('asks again, unconditionally, when the 304 says nothing about a next page', async () => {
      fake.etagCoversLink = false;
      fake.linkOn304 = false;
      const { list, add } = exactlyOnePage();
      const { http } = client();
      expect(count(await http.requestAllPages(list))).toBe(100);

      // Unchanged and exactly full: one real request settles whether it is still the end.
      fake.requests.length = 0;
      expect(count(await http.requestAllPages(list))).toBe(100);
      expect(fake.requests.map((request) => request.status)).toEqual([304, 200]);
      expect(fake.requests[1]?.headers['if-none-match']).toBeUndefined();

      add();
      fake.requests.length = 0;
      expect(count(await http.requestAllPages(list))).toBe(101);
      expect(fake.requests.map((request) => [request.query.page, request.status])).toEqual([
        [undefined, 304],
        [undefined, 200],
        ['2', 200],
      ]);

      // Now the cached first page knows its next page, and the last page is not full.
      fake.requests.length = 0;
      expect(count(await http.requestAllPages(list))).toBe(101);
      expect(fake.requests.map((request) => request.status)).toEqual([304, 304]);
    });

    it('reads an empty page, harmlessly, when a list shrank behind a stale next link', async () => {
      fake.etagCoversLink = false;
      fake.linkOn304 = false;
      const pull = fake.addPullRequest(repository, { head: 'shrinking' });
      for (let index = 0; index < 150; index += 1) fake.addCommit(pull, { message: `c${index}` });
      const list: GitHubRequest = {
        method: 'GET',
        path: `${REPOSITORY}/pulls/${pull.number}/commits`,
        query: { per_page: 100 },
        auth: auth(),
      };
      const { http } = client();
      expect(count(await http.requestAllPages(list))).toBe(150);
      pull.commits.length = 100;
      const pages = await http.requestAllPages(list);
      expect(count(pages)).toBe(100);
      expect(pages.at(-1)).toEqual([]);
    });
  });

  it('refuses a list longer than the page limit instead of truncating it', async () => {
    const { http } = client({ maxPages: 2 });
    const error = await failure(
      http.requestAllPages({ ...commits, query: { per_page: 100 }, auth: auth() }),
      'server',
    );
    expect(error.message).toContain('more than 2 pages');
    expect(fake.requests).toHaveLength(2);
  });

  it('accepts a list that shrank back to the page limit, behind a stale next link', async () => {
    // A host whose 304 confirms the items of a page and says nothing of the next one.
    fake.etagCoversLink = false;
    fake.linkOn304 = false;
    const pull = repository.pulls[0]!;
    const list = { ...commits, query: { per_page: 100 }, auth: auth() };
    const { http } = client({ maxPages: 2 });
    await failure(http.requestAllPages(list), 'server');

    // 250 commits become 200: exactly two pages, whose items did not change.
    pull.commits.length = 200;
    fake.requests.length = 0;
    const pages = await http.requestAllPages(list);
    expect(pages.map((page) => (page as unknown[]).length)).toEqual([100, 100]);
    // The second page is asked again, for real, before the limit is applied.
    expect(fake.requests.map((request) => [request.query.page, request.status])).toEqual([
      [undefined, 304],
      ['2', 304],
      ['2', 200],
    ]);

    // A list that is still too long is still refused.
    pull.commits.length = 200;
    for (let index = 0; index < 5; index += 1) fake.addCommit(pull, { message: `again ${index}` });
    const error = await failure(http.requestAllPages(list), 'server');
    expect(error.message).toContain('more than 2 pages');
  });

  it('never follows a next page outside the API (the token stays home)', async () => {
    const elsewhere = await FakeGitHub.start();
    try {
      fake.failNext({
        status: 200,
        body: [],
        headers: { link: `<${elsewhere.origin}/repos/acme/widgets?page=2>; rel="next"` },
      });
      const { http } = client();
      const error = await failure(http.requestAllPages({ ...commits, auth: auth() }), 'server');
      expect(error.message).toContain('outside the configured API');
      expect(elsewhere.requests).toHaveLength(0);
    } finally {
      await elsewhere.close();
    }
  });

  it('reads the next page URL from a Link header', () => {
    expect(nextPageUrl(null)).toBeNull();
    expect(nextPageUrl('')).toBeNull();
    expect(nextPageUrl('<https://h/a?page=1>; rel="prev", <https://h/a?page=3>; rel="next"')).toBe(
      'https://h/a?page=3',
    );
    expect(nextPageUrl('<https://h/a?page=2>; rel=next')).toBe('https://h/a?page=2');
    expect(nextPageUrl('<https://h/a?page=2>; title="x"; rel="last next"')).toBe(
      'https://h/a?page=2',
    );
    expect(nextPageUrl('<https://h/a?page=9>; rel="last"')).toBeNull();
    expect(nextPageUrl('<https://h/a?page=9>; rel="nextish"')).toBeNull();
  });
});

describe('GitHubHttp: rate limits', () => {
  const secondary = { message: 'You have exceeded a secondary rate limit. Please wait.' };

  it('waits for the primary limit to reset, then succeeds', async () => {
    fake.rateLimit.remaining = 0;
    fake.rateLimit.resetAt = Math.floor(fake.now() / 1000) + 5;
    const { http, sleeps, lines } = client();
    const response = await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    expect(response.body).toMatchObject({ name: 'widgets' });
    expect(fake.requests.map((request) => request.status)).toEqual([403, 200]);
    expect(sleeps).toHaveLength(1);
    // Until the reset, plus one second because the headers are whole seconds.
    expect(sleeps[0]).toBeGreaterThanOrEqual(5000);
    expect(sleeps[0]).toBeLessThanOrEqual(6000);
    expect(lines.filter((line) => line.level === 'warn')).toHaveLength(1);
  });

  it('measures the reset against the answer date, not a local clock that is ahead', async () => {
    fake.rateLimit.remaining = 0;
    fake.rateLimit.resetAt = Math.floor(fake.now() / 1000) + 5;
    const sleeps: number[] = [];
    const { http } = client({
      now: () => fake.now() + 300_000,
      sleep: (ms) => {
        sleeps.push(ms);
        fake.advance(ms);
        return Promise.resolve();
      },
    });
    await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    expect(sleeps[0]).toBeGreaterThanOrEqual(5000);
    expect(fake.requests.map((request) => request.status)).toEqual([403, 200]);
  });

  it.each([403, 429])('honours retry-after on a secondary limit (%i)', async (status) => {
    fake.failNext({ status, headers: { 'retry-after': '2' }, body: secondary });
    const { http, sleeps } = client();
    const response = await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    expect(response.body).toMatchObject({ name: 'widgets' });
    expect(sleeps).toEqual([2000]);
    expect(fake.requests.map((request) => request.status)).toEqual([status, 200]);
  });

  it('retries a POST after a rate limit: the host did not apply it', async () => {
    fake.addBranch(repository, 'feature');
    fake.failNext({
      method: 'POST',
      status: 403,
      headers: { 'retry-after': '1' },
      body: secondary,
    });
    const { http, sleeps } = client();
    await http.request({
      method: 'POST',
      path: `${REPOSITORY}/pulls`,
      body: { title: 'Once', head: 'feature', base: 'main' },
      auth: auth(),
    });
    expect(sleeps).toEqual([1000]);
    expect(repository.pulls).toHaveLength(1);
  });

  it('gives up after the configured number of retries', async () => {
    fake.failNext({ status: 429, headers: { 'retry-after': '1' }, times: 10 });
    const { http, sleeps } = client({ maxRetries: 3 });
    const error = await failure(
      http.request({ method: 'GET', path: REPOSITORY, auth: auth() }),
      'rate_limited',
    );
    expect(error.status).toBe(429);
    expect(sleeps).toEqual([1000, 1000, 1000]);
    expect(fake.requests).toHaveLength(4);
  });

  it('fails at once with the retry time when the wait is longer than accepted', async () => {
    fake.rateLimit.remaining = 0;
    fake.rateLimit.resetAt = Math.floor(fake.now() / 1000) + 600;
    const { http, sleeps } = client({ maxRetryWaitMs: 20_000 });
    const before = fake.now();
    const error = await failure(
      http.request({ method: 'GET', path: REPOSITORY, auth: auth() }),
      'rate_limited',
    );
    expect(sleeps).toEqual([]);
    expect(error.status).toBe(403);
    expect(error.retryAt?.getTime()).toBeGreaterThanOrEqual(before + 599_000);
    expect(error.retryAt?.getTime()).toBeLessThanOrEqual(fake.now() + 602_000);
    expect(error.message).toContain('rate limited by GitHub until');
  });

  it('stops calling the host until the limit ends, for that limit only', async () => {
    fake.failNext({ status: 403, headers: { 'retry-after': '600' }, body: secondary });
    const { http, sleeps } = client();
    const limited = auth('test', 'installation:7');
    await failure(http.request({ method: 'GET', path: REPOSITORY, auth: limited }), 'rate_limited');
    expect(fake.requests).toHaveLength(1);

    // Same limit: refused locally, with the remaining wait.
    fake.advance(100_000);
    const again = await failure(
      http.request({ method: 'GET', path: REPOSITORY, auth: limited }),
      'rate_limited',
    );
    expect(fake.requests).toHaveLength(1);
    expect(again.status).toBeNull();
    expect(again.retryAt?.getTime()).toBeGreaterThan(fake.now() + 490_000);
    expect(again.retryAt?.getTime()).toBeLessThanOrEqual(fake.now() + 500_000);

    // Another installation is not affected.
    await http.request({ method: 'GET', path: REPOSITORY, auth: auth('test', 'installation:8') });
    expect(fake.requests).toHaveLength(2);

    // Shortly before the end the call waits the rest, then goes through.
    fake.advance(495_000);
    await http.request({ method: 'GET', path: REPOSITORY, auth: limited });
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeLessThanOrEqual(5000);
    expect(fake.requests).toHaveLength(3);
  });

  it('treats a limit without any timing as a long one', async () => {
    fake.failNext({ status: 429, body: { message: 'Too many requests' } });
    fake.failNext({ status: 403, body: secondary });
    const { http, sleeps } = client();
    for (const key of ['installation:1', 'installation:2']) {
      const error = await failure(
        http.request({ method: 'GET', path: REPOSITORY, auth: auth('test', key) }),
        'rate_limited',
      );
      expect((error.retryAt?.getTime() ?? 0) - fake.now()).toBeGreaterThan(55_000);
    }
    expect(sleeps).toEqual([]);
  });

  it('does not mistake a permission error for a rate limit', async () => {
    fake.failNext({ status: 403, body: { message: 'Resource not accessible by integration' } });
    const { http, sleeps } = client();
    const error = await failure(
      http.request({ method: 'GET', path: REPOSITORY, auth: auth() }),
      'forbidden',
    );
    expect(error.retryAt).toBeNull();
    expect(sleeps).toEqual([]);
    expect(fake.requests).toHaveLength(1);
  });
});

describe('GitHubHttp: transient failures', () => {
  it('retries a GET on 5xx with exponential backoff', async () => {
    fake.failNext({ status: 502, times: 2, body: { message: 'Bad Gateway' } });
    const { http, sleeps } = client();
    const response = await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    expect(response.body).toMatchObject({ name: 'widgets' });
    expect(sleeps).toEqual([250, 500]);
    expect(fake.requests.map((request) => request.status)).toEqual([502, 502, 200]);
  });

  it('gives up on a host that keeps failing', async () => {
    fake.failNext({ status: 503, times: 10, body: { message: 'Service Unavailable' } });
    const { http, sleeps } = client({ maxRetries: 2 });
    const error = await failure(
      http.request({ method: 'GET', path: REPOSITORY, auth: auth() }),
      'server',
    );
    expect(error.status).toBe(503);
    expect(sleeps).toEqual([250, 500]);
    expect(fake.requests).toHaveLength(3);
  });

  it('does not repeat a POST that may have been applied, unless told it is harmless', async () => {
    fake.addBranch(repository, 'feature');
    const post = {
      method: 'POST',
      path: `${REPOSITORY}/pulls`,
      body: { title: 'A change', head: 'feature', base: 'main' },
    } as const;
    fake.failNext({ method: 'POST', status: 502 });
    const { http, sleeps } = client();
    await failure(http.request({ ...post, auth: auth() }), 'server');
    expect(fake.requests).toHaveLength(1);
    expect(sleeps).toEqual([]);

    fake.failNext({ method: 'POST', status: 502 });
    await http.request({ ...post, auth: auth(), retryTransient: true });
    expect(fake.requests.map((request) => request.status)).toEqual([502, 502, 201]);
    expect(sleeps).toEqual([250]);
  });

  it('retries a GET whose connection was dropped', async () => {
    fake.failNext({ reset: true });
    const { http, sleeps } = client();
    const response = await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    expect(response.body).toMatchObject({ name: 'widgets' });
    expect(sleeps).toEqual([250]);
  });

  it('reports a host that cannot be reached as a transport error', async () => {
    const closed = await FakeGitHub.start();
    const url = closed.url;
    await closed.close();
    const { http, sleeps } = client({ apiUrl: url, maxRetries: 1 });
    const error = await failure(
      http.request({ method: 'GET', path: REPOSITORY, auth: auth() }),
      'transport',
    );
    expect(error.status).toBeNull();
    expect(error.message).toMatch(/^GitHub GET \/repos\/acme\/widgets: network failure/);
    expect(sleeps).toEqual([250]);
  });
});

describe('GitHubHttp: error mapping', () => {
  const cases: [number, GitHostErrorKind][] = [
    [400, 'validation'],
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [409, 'validation'],
    [410, 'not_found'],
    [422, 'validation'],
    [451, 'validation'],
  ];

  it.each(cases)('maps %i to %s, without retrying', async (status, kind) => {
    fake.failNext({ status, body: { message: `status ${status}` } });
    const { http, sleeps } = client();
    const error = await failure(
      http.request({ method: 'GET', path: REPOSITORY, query: { secret_query: 'q' }, auth: auth() }),
      kind,
    );
    expect(error.status).toBe(status);
    expect(error.retryAt).toBeNull();
    expect(error.name).toBe('GitHostError');
    // Method, path without the query, status and GitHub's message.
    expect(error.message).toBe(`GitHub GET ${REPOSITORY} answered ${status}: status ${status}`);
    expect(sleeps).toEqual([]);
    expect(fake.requests).toHaveLength(1);
  });

  it('maps the real answers of the host: unknown token, other repository, missing object', async () => {
    const { http } = client();
    const bad = { token: 'not-a-token', scope: 'bad', rateLimitKey: 'bad' };
    const unauthorized = await http
      .request({ method: 'GET', path: REPOSITORY, auth: bad })
      .catch((error: unknown) => error);
    expect(unauthorized).toMatchObject({ kind: 'unauthorized', status: 401 });
    expect((unauthorized as Error).message).toContain('Bad credentials');

    fake.addRepository({ owner: 'acme', name: 'secret-plans' });
    await failure(
      http.request({ method: 'GET', path: '/repos/acme/secret-plans', auth: auth() }),
      'not_found',
    );
    await failure(
      http.request({ method: 'GET', path: `${REPOSITORY}/pulls/99`, auth: auth() }),
      'not_found',
    );
  });

  it('includes the validation details GitHub gives', async () => {
    fake.addBranch(repository, 'feature');
    fake.addPullRequest(repository, { head: 'feature' });
    const { http } = client();
    const error = await failure(
      http.request({
        method: 'POST',
        path: `${REPOSITORY}/pulls`,
        body: { title: 'Again', head: 'feature', base: 'main' },
        auth: auth(),
      }),
      'validation',
    );
    expect(error.message).toBe(
      `GitHub POST ${REPOSITORY}/pulls answered 422: Validation Failed; A pull request already exists for acme:feature.`,
    );
    const missing = await failure(
      http.request({
        method: 'POST',
        path: `${REPOSITORY}/pulls`,
        body: { title: 'No branch', head: 'nowhere', base: 'main' },
        auth: auth(),
      }),
      'validation',
    );
    expect(missing.message).toContain('Validation Failed; head invalid');
  });

  it('passes host text through the redactor and bounds its length', async () => {
    fake.failNext({
      status: 422,
      body: { message: `leaked synthetic-secret-value ${'x'.repeat(900)}` },
    });
    const { http } = client({
      redact: (text) => text.replaceAll('synthetic-secret-value', '[redacted]'),
    });
    const error = await failure(
      http.request({ method: 'GET', path: REPOSITORY, auth: auth() }),
      'validation',
    );
    expect(error.message).toContain('leaked [redacted] xxx');
    expect(error.message).not.toContain('synthetic-secret-value');
    expect(error.message.length).toBeLessThan(400);
  });

  it('does not quote a body that is not a GitHub error', async () => {
    fake.failNext({ status: 502, rawBody: '<html>proxy says no, token=abc</html>', times: 10 });
    const { http } = client({ maxRetries: 0 });
    const error = await failure(
      http.request({ method: 'GET', path: REPOSITORY, auth: auth() }),
      'server',
    );
    expect(error.message).toBe(`GitHub GET ${REPOSITORY} answered 502: no detail`);
  });

  it('fails on a success whose body is not JSON, and accepts an empty one', async () => {
    fake.failNext({ status: 200, rawBody: '<html>not json</html>' });
    const { http } = client();
    const error = await failure(
      http.request({ method: 'GET', path: REPOSITORY, auth: auth() }),
      'server',
    );
    expect(error.message).toContain('a body that is not JSON');
    expect(error.message).not.toContain('html');

    fake.failNext({ status: 204 });
    const empty = await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    expect(empty.body).toBeNull();
  });

  it('never logs a token, a header or a body', async () => {
    fake.failNext({ status: 502 });
    const { http, lines } = client();
    await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    await failure(
      http.request({ method: 'GET', path: `${REPOSITORY}/pulls/9`, auth: auth() }),
      'not_found',
    );
    expect(lines.length).toBeGreaterThanOrEqual(4);
    const logged = JSON.stringify(lines);
    expect(logged).not.toContain(token.token);
    expect(logged).not.toContain('Bearer');
    expect(logged).not.toContain('full_name');
    expect(lines.filter((line) => line.message === 'github call')[0]?.fields).toEqual({
      method: 'GET',
      path: REPOSITORY,
      status: 502,
      ms: expect.any(Number) as number,
    });
  });
});

describe('GitHubHttp: timeouts and aborts', () => {
  it('aborts an attempt that gets no answer, and does not retry it', async () => {
    fake.failNext({ hang: true });
    const { http, sleeps } = client({ timeoutMs: 150 });
    const startedAt = Date.now();
    const error = await failure(
      http.request({ method: 'GET', path: REPOSITORY, auth: auth() }),
      'timeout',
    );
    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect(error.message).toBe(`GitHub GET ${REPOSITORY}: no answer within 150 ms`);
    expect(sleeps).toEqual([]);
    expect(fake.requests).toHaveLength(1);
  });

  it('applies the time limit to the body too', async () => {
    fake.failNext({ stallBody: true });
    const { http } = client({ timeoutMs: 150 });
    const startedAt = Date.now();
    await failure(http.request({ method: 'GET', path: REPOSITORY, auth: auth() }), 'timeout');
    expect(Date.now() - startedAt).toBeLessThan(3000);
  });

  it('lets a slow answer through when it arrives in time', async () => {
    fake.failNext({ delayMs: 60 });
    const { http } = client({ timeoutMs: 5000 });
    const response = await http.request({ method: 'GET', path: REPOSITORY, auth: auth() });
    expect(response.body).toMatchObject({ name: 'widgets' });
  });

  it('stops when the caller aborts, before or during the call', async () => {
    const { http } = client({ timeoutMs: 5000 });
    const before = new AbortController();
    before.abort();
    const refused = await failure(
      http.request({ method: 'GET', path: REPOSITORY, auth: auth(), signal: before.signal }),
      'transport',
    );
    expect(refused.message).toContain('aborted by the caller');
    expect(fake.requests).toHaveLength(0);

    fake.failNext({ hang: true });
    const during = new AbortController();
    setTimeout(() => {
      during.abort();
    }, 50);
    const startedAt = Date.now();
    await failure(
      http.request({ method: 'GET', path: REPOSITORY, auth: auth(), signal: during.signal }),
      'transport',
    );
    expect(Date.now() - startedAt).toBeLessThan(3000);
  });

  it('stops waiting for a retry when the caller aborts', async () => {
    fake.failNext({ status: 429, headers: { 'retry-after': '10' }, times: 5 });
    // The real sleep: it must wake up on abort, long before the 10 seconds.
    const http = new GitHubHttp({ apiUrl: fake.url, userAgent: 'orch-test' });
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort();
    }, 50);
    const startedAt = Date.now();
    const error = await failure(
      http.request({ method: 'GET', path: REPOSITORY, auth: auth(), signal: controller.signal }),
      'transport',
    );
    expect(error.message).toContain('aborted by the caller');
    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect(fake.requests).toHaveLength(1);
  });
});

describe('GitHubHttp: redirects', () => {
  const pull = { title: 'A private title', head: 'feature', base: 'main' };

  it('follows a redirect that stays inside the API, with the credential', async () => {
    // What GitHub answers for a renamed repository; absolute and relative targets.
    for (const location of [`${fake.url}${REPOSITORY}`, REPOSITORY]) {
      fake.requests.length = 0;
      fake.failNext({ method: 'GET', path: /old-name$/, status: 301, headers: { location } });
      const { http } = client();
      const response = await http.request({
        method: 'GET',
        path: '/repos/acme/old-name',
        auth: auth(),
      });
      expect(response.body).toMatchObject({ full_name: 'acme/widgets' });
      expect(fake.requests.map((request) => [request.path, request.status])).toEqual([
        ['/repos/acme/old-name', 301],
        [REPOSITORY, 200],
      ]);
      expect(fake.requests[1]?.headers.authorization).toBe(`Bearer ${token.token}`);
    }
  });

  it.each([307, 308])('repeats a POST as it is on a %i inside the API', async (status) => {
    fake.addBranch(repository, 'feature');
    fake.failNext({
      method: 'POST',
      path: /old-name\/pulls$/,
      status,
      headers: { location: `${fake.url}${REPOSITORY}/pulls` },
    });
    const { http } = client();
    const created = await http.request({
      method: 'POST',
      path: '/repos/acme/old-name/pulls',
      body: pull,
      auth: auth(),
    });
    expect(created.body).toMatchObject({ number: 1, title: 'A private title' });
    expect(fake.requests.map((request) => [request.method, request.status])).toEqual([
      ['POST', status],
      ['POST', 201],
    ]);
    expect(fake.requests[1]?.body).toEqual(pull);
    expect(repository.pulls).toHaveLength(1);
  });

  it.each([301, 302, 303])('does not turn a POST into a GET on a %i', async (status) => {
    fake.addBranch(repository, 'feature');
    fake.failNext({
      method: 'POST',
      status,
      headers: { location: `${fake.url}${REPOSITORY}/pulls` },
    });
    const { http, sleeps } = client();
    const error = await failure(
      http.request({ method: 'POST', path: `${REPOSITORY}/pulls`, body: pull, auth: auth() }),
      'server',
    );
    expect(error.status).toBe(status);
    expect(error.message).toContain('redirect');
    expect(fake.requests).toHaveLength(1);
    expect(repository.pulls).toHaveLength(0);
    expect(sleeps).toEqual([]);
  });

  it('does not follow a redirect to another origin: no credential, no request at all', async () => {
    const elsewhere = await FakeGitHub.start();
    try {
      fake.failNext({ status: 302, headers: { location: `${elsewhere.origin}${REPOSITORY}` } });
      const { http, sleeps } = client();
      const error = await failure(
        http.request({ method: 'GET', path: REPOSITORY, auth: auth() }),
        'server',
      );
      expect(error.status).toBe(302);
      expect(error.message).toContain('redirected outside the configured API');
      expect(elsewhere.requests).toHaveLength(0);
      expect(fake.requests).toHaveLength(1);
      expect(sleeps).toEqual([]);
    } finally {
      await elsewhere.close();
    }
  });

  it.each([307, 308])(
    'does not send the body of a POST to another origin on a %i',
    async (status) => {
      const elsewhere = await FakeGitHub.start();
      try {
        fake.addBranch(repository, 'feature');
        fake.failNext({
          method: 'POST',
          status,
          headers: { location: `${elsewhere.origin}${REPOSITORY}/pulls` },
        });
        const { http } = client();
        await failure(
          http.request({ method: 'POST', path: `${REPOSITORY}/pulls`, body: pull, auth: auth() }),
          'server',
        );
        expect(elsewhere.requests).toHaveLength(0);
        expect(repository.pulls).toHaveLength(0);
      } finally {
        await elsewhere.close();
      }
    },
  );

  it('does not follow a redirect that leaves the API base path on the same origin', async () => {
    const enterprise = await FakeGitHub.start({ basePath: '/api/v3' });
    try {
      const account = enterprise.addInstallation({ account: 'acme' });
      const repo = enterprise.addRepository({ owner: 'acme', name: 'widgets' });
      enterprise.addBranch(repo, 'feature');
      const issued = enterprise.issueToken(account, [repo]);
      const http = new GitHubHttp({ apiUrl: enterprise.url, userAgent: 'orch-test' });
      const credential = { token: issued.token, scope: 'test', rateLimitKey: 'test' };

      // Absolute, relative to the origin, and climbing out with dot segments.
      for (const location of [
        `${enterprise.origin}/outside${REPOSITORY}`,
        `/outside${REPOSITORY}`,
        '../../../../outside',
        `${enterprise.origin}/api/v3-other${REPOSITORY}`,
      ]) {
        enterprise.requests.length = 0;
        enterprise.failNext({ method: 'GET', status: 302, headers: { location } });
        const error = await http
          .request({ method: 'GET', path: REPOSITORY, auth: credential })
          .catch((caught: unknown) => caught);
        expect(error, location).toMatchObject({ kind: 'server', status: 302 });
        expect((error as Error).message).toContain('redirected outside the configured API');
        // The credential went to the API once, and nowhere else.
        expect(enterprise.requests.map((request) => request.path)).toEqual([REPOSITORY]);
      }

      enterprise.requests.length = 0;
      enterprise.failNext({
        method: 'POST',
        status: 307,
        headers: { location: `/outside${REPOSITORY}/pulls` },
      });
      await expect(
        http.request({
          method: 'POST',
          path: `${REPOSITORY}/pulls`,
          body: pull,
          auth: credential,
        }),
      ).rejects.toMatchObject({ kind: 'server', status: 307 });
      expect(enterprise.requests).toHaveLength(1);

      // Inside the base path it is still followed.
      enterprise.requests.length = 0;
      enterprise.failNext({
        method: 'GET',
        path: /old-name$/,
        status: 301,
        headers: { location: `/api/v3${REPOSITORY}` },
      });
      const moved = await http.request({
        method: 'GET',
        path: '/repos/acme/old-name',
        auth: credential,
      });
      expect(moved.body).toMatchObject({ full_name: 'acme/widgets' });
    } finally {
      await enterprise.close();
    }
  });

  it('gives up on a redirect loop, without retrying', async () => {
    fake.failNext({ status: 302, headers: { location: `${fake.url}${REPOSITORY}` }, times: 50 });
    const { http, sleeps } = client();
    const error = await failure(
      http.request({ method: 'GET', path: REPOSITORY, auth: auth() }),
      'server',
    );
    expect(error.message).toContain('too many redirects');
    expect(fake.requests).toHaveLength(6);
    expect(sleeps).toEqual([]);
  });

  it('reports a redirect without a usable target as an unusable answer', async () => {
    fake.failNext({ status: 302 });
    fake.failNext({ status: 302, headers: { location: 'http://[not a url' } });
    const { http } = client();
    for (let index = 0; index < 2; index += 1) {
      const error = await failure(
        http.request({ method: 'GET', path: REPOSITORY, auth: auth() }),
        'server',
      );
      expect(error.status).toBe(302);
    }
    expect(fake.requests).toHaveLength(2);
  });
});
