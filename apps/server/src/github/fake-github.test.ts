// The fake GitHub server is what the client is tested against, so its own
// rules are tested here with plain HTTP: App JWT verification, tokens bound to
// their repositories and permissions, expiry, ETag, pagination, rate limit.
import { createPrivateKey, type KeyObject, sign } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FakeGitHub,
  type FakeInstallation,
  type FakeRepository,
  generateAppKeys,
} from '../../test/fake-github.js';
import { createAppJwt } from './github-app-jwt.js';

let fake: FakeGitHub;
let installation: FakeInstallation;
let widgets: FakeRepository;
let gadgets: FakeRepository;
let key: KeyObject;

beforeEach(async () => {
  fake = await FakeGitHub.start();
  installation = fake.addInstallation({ account: 'acme' });
  widgets = fake.addRepository({ owner: 'acme', name: 'widgets' });
  gadgets = fake.addRepository({ owner: 'acme', name: 'gadgets' });
  key = createPrivateKey(fake.privateKeyPem);
});

afterEach(async () => {
  await fake.close();
});

interface Answer {
  status: number;
  body: Record<string, unknown>;
  headers: Headers;
}

async function call(
  credential: string | null,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const response = await fetch(`${fake.url}${path}`, {
    method,
    headers: {
      ...(credential === null ? {} : { authorization: `Bearer ${credential}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>,
    headers: response.headers,
  };
}

/** A JWT with arbitrary claims and header, signed with the given key. */
function jwt(claims: Record<string, unknown>, signingKey: KeyObject, alg = 'RS256'): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const signed = `${encode({ alg, typ: 'JWT' })}.${encode(claims)}`;
  return `${signed}.${sign('sha256', Buffer.from(signed), signingKey).toString('base64url')}`;
}

function seconds(): number {
  return Math.floor(fake.now() / 1000);
}

describe('fake GitHub: App JWT', () => {
  const INSTALLATION = '/repos/acme/widgets/installation';

  it('accepts the JWT the server creates, verified with the App public key', async () => {
    const answer = await call(createAppJwt(fake.appId, key, fake.now()), 'GET', INSTALLATION);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ id: installation.id, account: { login: 'acme' } });
    expect(fake.appJwts).toHaveLength(1);
  });

  it('refuses a JWT signed with another key, or not signed with RS256', async () => {
    const claims = { iat: seconds() - 60, exp: seconds() + 300, iss: fake.appId };
    const otherKey = createPrivateKey(generateAppKeys().privateKeyPem);
    for (const token of [
      jwt(claims, otherKey),
      jwt(claims, key, 'none'),
      jwt(claims, key, 'HS256'),
      `${jwt(claims, key).slice(0, -6)}AAAAAA`,
      'a.b.c',
    ]) {
      const answer = await call(token, 'GET', INSTALLATION);
      expect(answer.status).toBe(401);
      expect(answer.body.message).toBe('A JSON web token could not be decoded');
    }
    expect(fake.appJwts).toHaveLength(0);
  });

  it('refuses claims GitHub refuses: expiry too far or past, issue time ahead, other App', async () => {
    const now = seconds();
    const refused: [Record<string, unknown>, RegExp][] = [
      // Well past the 10 minutes, so a clock tick during the test changes nothing.
      [{ iat: now - 60, exp: now + 700, iss: fake.appId }, /too far in the future/],
      [{ iat: now - 700, exp: now - 1, iss: fake.appId }, /'exp'/],
      [{ iat: now + 30, exp: now + 300, iss: fake.appId }, /'iat'/],
      [{ exp: now + 300, iss: fake.appId }, /'iat'/],
      [{ iat: now - 60, exp: now + 300, iss: '999' }, /Integration not found/],
      [{ iat: now - 60, exp: now + 300 }, /Integration not found/],
    ];
    for (const [claims, message] of refused) {
      const answer = await call(jwt(claims, key), 'GET', INSTALLATION);
      expect(answer.status).toBe(401);
      expect(String(answer.body.message)).toMatch(message);
    }
    const accepted = await call(
      jwt({ iat: now - 60, exp: now + 600, iss: Number(fake.appId) }, key),
      'GET',
      INSTALLATION,
    );
    expect(accepted.status).toBe(200);
  });

  it('opens App endpoints to a JWT only, and repository endpoints to a token only', async () => {
    const token = fake.issueToken(installation, [widgets]).token;
    const appJwt = createAppJwt(fake.appId, key, fake.now());
    expect((await call(token, 'GET', INSTALLATION)).status).toBe(401);
    expect((await call(null, 'GET', INSTALLATION)).status).toBe(401);
    expect((await call(appJwt, 'GET', '/repos/acme/widgets')).status).toBe(401);
    expect((await call(null, 'GET', '/repos/acme/widgets')).status).toBe(401);
    expect((await call('made-up-token', 'GET', '/repos/acme/widgets')).status).toBe(401);
    expect((await call(token, 'GET', '/repos/acme/widgets')).status).toBe(200);
  });
});

describe('fake GitHub: installation access tokens', () => {
  const create = (body?: unknown, id = installation.id): Promise<Answer> =>
    call(
      createAppJwt(fake.appId, key, fake.now()),
      'POST',
      `/app/installations/${id}/access_tokens`,
      body,
    );

  it('issues a token for the repositories and permissions asked, one hour long', async () => {
    const answer = await create({ repositories: ['widgets'], permissions: { contents: 'read' } });
    expect(answer.status).toBe(201);
    expect(answer.body).toMatchObject({
      permissions: { contents: 'read', metadata: 'read' },
      repository_selection: 'selected',
      repositories: [{ id: widgets.id, name: 'widgets', full_name: 'acme/widgets' }],
    });
    expect(String(answer.body.token)).toMatch(/^ghs_[A-Za-z0-9_-]{36}$/);
    const expiresAt = Date.parse(String(answer.body.expires_at));
    expect(expiresAt - fake.now()).toBeGreaterThan(59 * 60_000);
    expect(expiresAt - fake.now()).toBeLessThanOrEqual(60 * 60_000);
  });

  it('refuses repositories outside the installation and permissions it was not granted', async () => {
    fake.addRepository({ owner: 'other', name: 'things' });
    fake.addRepository({ owner: 'acme', name: 'not-selected', installed: false });
    const refused = [
      { repositories: ['things'], permissions: { contents: 'read' } },
      { repositories: ['not-selected'], permissions: { contents: 'read' } },
      { repositories: ['widgets', 'missing'], permissions: { contents: 'read' } },
      { repositories: [], permissions: { contents: 'read' } },
      { repository_ids: [999_999], permissions: { contents: 'read' } },
      { repositories: ['widgets'], permissions: { checks: 'write' } },
      { repositories: ['widgets'], permissions: { administration: 'read' } },
      { repositories: ['widgets'], permissions: { contents: 'admin' } },
    ];
    for (const body of refused) expect((await create(body)).status).toBe(422);
    expect((await create({ permissions: { contents: 'read' } }, 1)).status).toBe(404);
    expect(fake.tokens).toHaveLength(0);
  });

  it('grants everything when nothing is asked, which is why the server always asks', async () => {
    const answer = await create();
    expect(answer.status).toBe(201);
    expect(answer.body.repository_selection).toBe('all');
    expect(answer.body.repositories).toBeUndefined();
    expect(answer.body.permissions).toEqual(installation.permissions);
    const token = String(answer.body.token);
    expect((await call(token, 'GET', '/repos/acme/widgets')).status).toBe(200);
    expect((await call(token, 'GET', '/repos/acme/gadgets')).status).toBe(200);
  });
});

describe('fake GitHub: what a token may do', () => {
  beforeEach(() => {
    for (const repository of [widgets, gadgets]) {
      fake.addBranch(repository, 'feature');
      fake.addPullRequest(repository, { head: 'feature' });
      fake.addBranch(repository, 'next');
    }
  });

  const newPull = { title: 'Next', head: 'next', base: 'main' };

  it('refuses a token on a repository it was not issued for, as if it did not exist', async () => {
    const token = fake.issueToken(installation, [widgets]).token;
    expect((await call(token, 'GET', '/repos/acme/widgets')).status).toBe(200);
    expect((await call(token, 'GET', '/repos/acme/widgets/pulls/1')).status).toBe(200);

    for (const [method, path, body] of [
      ['GET', '/repos/acme/gadgets', undefined],
      ['GET', '/repos/acme/gadgets/pulls', undefined],
      ['GET', '/repos/acme/gadgets/pulls/1', undefined],
      ['GET', '/repos/acme/gadgets/pulls/1/commits', undefined],
      ['GET', '/repos/acme/gadgets/pulls/1/reviews', undefined],
      ['GET', '/repos/acme/gadgets/pulls/1/comments', undefined],
      ['GET', '/repos/acme/gadgets/commits/main/check-runs', undefined],
      ['GET', '/repos/acme/gadgets/commits/main/status', undefined],
      ['POST', '/repos/acme/gadgets/pulls', newPull],
      ['GET', '/repos/acme/no-such-repository', undefined],
    ] as const) {
      const answer = await call(token, method, path, body);
      expect(answer.status, `${method} ${path}`).toBe(404);
      expect(answer.body).toEqual({ message: 'Not Found' });
    }
    expect(gadgets.pulls).toHaveLength(1);
  });

  it('refuses a token beyond its permissions', async () => {
    const forbidden = { message: 'Resource not accessible by integration' };
    const contentsOnly = fake.issueToken(installation, [widgets], { contents: 'write' }).token;
    for (const path of [
      '/repos/acme/widgets/pulls',
      '/repos/acme/widgets/pulls/1',
      '/repos/acme/widgets/pulls/1/commits',
      '/repos/acme/widgets/pulls/1/reviews',
      '/repos/acme/widgets/pulls/1/comments',
      '/repos/acme/widgets/commits/main/check-runs',
      '/repos/acme/widgets/commits/main/status',
    ]) {
      const answer = await call(contentsOnly, 'GET', path);
      expect(answer.status, path).toBe(403);
      expect(answer.body).toEqual(forbidden);
    }
    // Metadata is readable with any token of the repository.
    expect((await call(contentsOnly, 'GET', '/repos/acme/widgets')).status).toBe(200);

    // Read does not include write.
    const readPulls = fake.issueToken(installation, [widgets], { pull_requests: 'read' }).token;
    expect((await call(readPulls, 'GET', '/repos/acme/widgets/pulls')).status).toBe(200);
    const refused = await call(readPulls, 'POST', '/repos/acme/widgets/pulls', newPull);
    expect(refused.status).toBe(403);
    expect(refused.body).toEqual(forbidden);
    expect(widgets.pulls).toHaveLength(1);

    // Write includes read; one permission does not open another.
    const writePulls = fake.issueToken(installation, [widgets], { pull_requests: 'write' }).token;
    expect((await call(writePulls, 'GET', '/repos/acme/widgets/pulls/1')).status).toBe(200);
    expect((await call(writePulls, 'POST', '/repos/acme/widgets/pulls', newPull)).status).toBe(201);
    expect((await call(writePulls, 'GET', '/repos/acme/widgets/commits/main/status')).status).toBe(
      403,
    );
    const checks = fake.issueToken(installation, [widgets], { checks: 'read' }).token;
    expect((await call(checks, 'GET', '/repos/acme/widgets/commits/main/check-runs')).status).toBe(
      200,
    );
    expect((await call(checks, 'GET', '/repos/acme/widgets/commits/main/status')).status).toBe(403);
  });

  it('refuses an expired or revoked token', async () => {
    const token = fake.issueToken(installation, [widgets]).token;
    fake.advance(59 * 60_000);
    expect((await call(token, 'GET', '/repos/acme/widgets')).status).toBe(200);
    fake.advance(2 * 60_000);
    const expired = await call(token, 'GET', '/repos/acme/widgets');
    expect(expired.status).toBe(401);
    expect(expired.body).toEqual({ message: 'Bad credentials' });

    const second = fake.issueToken(installation, [widgets]).token;
    fake.revokeToken(second);
    expect((await call(second, 'GET', '/repos/acme/widgets')).status).toBe(401);
  });
});

describe('fake GitHub: ETag, pagination and rate limit', () => {
  it('answers 304 to a matching If-None-Match, without spending quota', async () => {
    const token = fake.issueToken(installation, [widgets]).token;
    const first = await call(token, 'GET', '/repos/acme/widgets');
    const etag = first.headers.get('etag') ?? '';
    expect(etag).toMatch(/^W\/"[0-9a-f]{32}"$/);
    const quota = fake.rateLimit.remaining;

    const same = await call(token, 'GET', '/repos/acme/widgets', undefined, {
      'if-none-match': etag,
    });
    expect(same.status).toBe(304);
    expect(same.body).toEqual({});
    expect(fake.rateLimit.remaining).toBe(quota);

    widgets.archived = true;
    const changed = await call(token, 'GET', '/repos/acme/widgets', undefined, {
      'if-none-match': etag,
    });
    expect(changed.status).toBe(200);
    expect(changed.headers.get('etag')).not.toBe(etag);
    expect(fake.rateLimit.remaining).toBe(quota - 1);
  });

  it('pages lists with a Link header', async () => {
    const pull = fake.addPullRequest(widgets, { head: 'feature' });
    for (let index = 0; index < 7; index += 1) fake.addCommit(pull, { message: `c${index}` });
    const token = fake.issueToken(installation, [widgets]).token;
    const path = '/repos/acme/widgets/pulls/1/commits';

    const first = await call(token, 'GET', `${path}?per_page=3`);
    expect(first.body).toHaveLength(3);
    expect(first.headers.get('link')).toBe(
      `<${fake.url}${path}?per_page=3&page=2>; rel="next", <${fake.url}${path}?per_page=3&page=3>; rel="last"`,
    );
    const last = await call(token, 'GET', `${path}?per_page=3&page=3`);
    expect(last.body).toHaveLength(1);
    expect(last.headers.get('link')).toContain('rel="prev"');
    expect(last.headers.get('link')).not.toContain('rel="next"');
    expect((await call(token, 'GET', path)).headers.get('link')).toBeNull();
    // At most 100 per page, as GitHub.
    expect((await call(token, 'GET', `${path}?per_page=500`)).body).toHaveLength(7);
  });

  it('counts requests against the limit and refuses them until the reset', async () => {
    const token = fake.issueToken(installation, [widgets]).token;
    fake.rateLimit = { limit: 2, remaining: 2, resetAt: seconds() + 60 };
    const first = await call(token, 'GET', '/repos/acme/widgets');
    expect(first.headers.get('x-ratelimit-remaining')).toBe('1');
    expect((await call(token, 'GET', '/repos/acme/widgets/pulls')).status).toBe(200);

    const limited = await call(token, 'GET', '/repos/acme/widgets/pulls');
    expect(limited.status).toBe(403);
    expect(String(limited.body.message)).toContain('rate limit exceeded');
    expect(limited.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(Number(limited.headers.get('x-ratelimit-reset'))).toBe(fake.rateLimit.resetAt);

    fake.advance(61_000);
    expect((await call(token, 'GET', '/repos/acme/widgets/pulls')).status).toBe(200);
    expect(fake.rateLimit.remaining).toBe(1);
  });

  it('records what it received', async () => {
    const token = fake.issueToken(installation, [widgets]).token;
    await call(token, 'GET', '/repos/acme/widgets/pulls?state=all');
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]).toMatchObject({
      method: 'GET',
      path: '/repos/acme/widgets/pulls',
      query: { state: 'all' },
      auth: 'installation',
      token,
      status: 200,
    });
    expect(fake.requestsTo('GET', /\/pulls$/)).toHaveLength(1);
    expect(fake.requestsTo('POST', /\/pulls$/)).toHaveLength(0);
  });
});
