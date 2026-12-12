import { createPrivateKey } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FakeGitHub,
  type FakeInstallation,
  type FakeRepository,
  generateAppKeys,
} from '../../test/fake-github.js';
import { GitHostError, type GitHostErrorKind } from '../git-host/git-host-provider.js';
import { GitHubHttp } from './github-http.js';
import {
  DEFAULT_TOKEN_RENEWAL_MARGIN_MS,
  GitHubInstallationTokens,
  type GitHubInstallationTokensOptions,
} from './github-installation-tokens.js';

let fake: FakeGitHub;
let installation: FakeInstallation;
let widgets: FakeRepository;
let gadgets: FakeRepository;

const WIDGETS = { owner: 'acme', name: 'widgets' };
const GADGETS = { owner: 'acme', name: 'gadgets' };
const MINUTE = 60_000;

beforeEach(async () => {
  fake = await FakeGitHub.start();
  installation = fake.addInstallation({ account: 'acme' });
  widgets = fake.addRepository({ owner: 'acme', name: 'widgets' });
  gadgets = fake.addRepository({ owner: 'acme', name: 'gadgets' });
});

afterEach(async () => {
  await fake.close();
});

interface Registered {
  token: string;
  expiresAt: Date;
}

function issuer(options: Partial<GitHubInstallationTokensOptions> = {}): {
  tokens: GitHubInstallationTokens;
  registered: Registered[];
  logged: unknown[];
} {
  const registered: Registered[] = [];
  const logged: unknown[] = [];
  const log = (message: string, fields?: unknown): void => {
    logged.push({ message, fields });
  };
  const logger = { debug: log, info: log, warn: log };
  const http = new GitHubHttp({
    apiUrl: fake.url,
    userAgent: 'orch-test',
    now: () => fake.now(),
    sleep: (ms) => {
      fake.advance(ms);
      return Promise.resolve();
    },
    logger,
  });
  const tokens = new GitHubInstallationTokens({
    appId: fake.appId,
    privateKey: createPrivateKey(fake.privateKeyPem),
    http,
    logger,
    registerSecret: (token, expiresAt) => {
      registered.push({ token, expiresAt });
    },
    now: () => fake.now(),
    ...options,
  });
  return { tokens, registered, logged };
}

/** Runs a call that must fail; the error must not carry any token the fake issued. */
async function failure(call: Promise<unknown>, kind: GitHostErrorKind): Promise<GitHostError> {
  const error = await call.then(
    () => {
      throw new Error('expected the call to fail');
    },
    (caught: unknown) => caught,
  );
  if (!(error instanceof GitHostError)) throw error;
  expect(error.kind).toBe(kind);
  for (const issued of fake.tokens) {
    expect(`${error.message} ${error.stack ?? ''} ${JSON.stringify(error)}`).not.toContain(
      issued.token,
    );
  }
  return error;
}

describe('GitHubInstallationTokens: issuing', () => {
  it('authenticates as the App, finds the installation, and asks for one repository and the given permissions', async () => {
    const { tokens } = issuer();
    const token = await tokens.get(WIDGETS, { contents: 'write', pull_requests: 'write' });

    expect(fake.requests.map((request) => [request.method, request.path, request.auth])).toEqual([
      ['GET', '/repos/acme/widgets/installation', 'app'],
      ['POST', `/app/installations/${installation.id}/access_tokens`, 'app'],
    ]);
    // Exactly the scope asked: one repository by name, and the permissions.
    expect(fake.requests[1]?.body).toEqual({
      repositories: ['widgets'],
      permissions: { contents: 'write', pull_requests: 'write' },
    });
    expect(fake.appJwts).toHaveLength(2);
    expect(fake.appJwts[0]?.iss).toBe(fake.appId);

    expect(token.installationId).toBe(installation.id);
    expect(token.repository).toEqual(WIDGETS);
    expect(token.permissions).toEqual({ contents: 'write', pull_requests: 'write' });
    expect(token.auth.token).toBe(token.token);
    expect(token.auth.rateLimitKey).toBe(`installation:${installation.id}`);
    expect(token.auth.scope).not.toContain(token.token);
  });

  it('obtains a token the host limits to that repository and those permissions', async () => {
    const { tokens } = issuer();
    const token = await tokens.get(WIDGETS, { pull_requests: 'read' });
    expect(fake.tokens).toHaveLength(1);
    expect(fake.tokens[0]).toMatchObject({
      token: token.token,
      installationId: installation.id,
      repositoryIds: [widgets.id],
      // GitHub adds metadata: read to every token; nothing else.
      permissions: { pull_requests: 'read', metadata: 'read' },
    });
    expect(fake.tokens[0]?.repositoryIds).not.toContain(gadgets.id);
  });

  it('reports the expiry the host set', async () => {
    const { tokens } = issuer();
    const token = await tokens.get(WIDGETS, { contents: 'read' });
    const expected = fake.tokens[0]?.expiresAt ?? 0;
    // The host answers in whole seconds.
    expect(Math.abs(token.expiresAt.getTime() - expected)).toBeLessThan(1000);
    expect(token.expiresAt.getTime() - fake.now()).toBeGreaterThan(59 * MINUTE);
  });

  it('registers the token for redaction before returning it, and never logs it', async () => {
    const { tokens, registered, logged } = issuer();
    const token = await tokens.get(WIDGETS, { contents: 'read' });
    expect(registered).toEqual([{ token: token.token, expiresAt: token.expiresAt }]);
    expect(JSON.stringify(logged)).not.toContain(token.token);
    expect(logged).toContainEqual({
      message: 'github installation token issued',
      fields: {
        repository: 'acme/widgets',
        installationId: installation.id,
        permissions: 'contents=read',
        expiresAt: token.expiresAt.toISOString(),
        exclusive: false,
      },
    });
    // The line of a token handed to one caller says so, and has no token either.
    const own = await tokens.get(WIDGETS, { contents: 'read' }, { exclusive: true });
    expect(JSON.stringify(logged)).not.toContain(own.token);
    expect(logged).toContainEqual({
      message: 'github installation token issued',
      fields: expect.objectContaining({ permissions: 'contents=read', exclusive: true }) as unknown,
    });
  });

  it('refuses to ask without a permission: the host would grant them all', async () => {
    const { tokens } = issuer();
    await failure(tokens.get(WIDGETS, {}), 'validation');
    await failure(tokens.get(WIDGETS, { contents: undefined, checks: undefined }), 'validation');
    expect(fake.requests).toHaveLength(0);
  });

  it('ignores a permission whose level is not set', async () => {
    const { tokens } = issuer();
    const token = await tokens.get(WIDGETS, { contents: 'read', checks: undefined });
    expect(fake.requests[1]?.body).toEqual({
      repositories: ['widgets'],
      permissions: { contents: 'read' },
    });
    expect(token.permissions).toEqual({ contents: 'read' });
    expect((await tokens.get(WIDGETS, { contents: 'read' })).token).toBe(token.token);
    expect(fake.tokens).toHaveLength(1);
  });

  it('fails with not_found when the App is not installed on the repository', async () => {
    fake.addRepository({ owner: 'someone-else', name: 'private-things' });
    fake.addRepository({ owner: 'acme', name: 'not-selected', installed: false });
    const { tokens } = issuer();
    for (const repository of [
      { owner: 'someone-else', name: 'private-things' },
      { owner: 'acme', name: 'not-selected' },
      { owner: 'acme', name: 'does-not-exist' },
    ]) {
      const error = await failure(tokens.get(repository, { contents: 'read' }), 'not_found');
      expect(error.status).toBe(404);
    }
    expect(fake.tokens).toHaveLength(0);
  });

  it('fails with forbidden when the installation lacks a permission, without asking a token', async () => {
    const { tokens } = issuer();
    // The default installation has checks: read only, and no actions at all.
    for (const [permissions, lacking] of [
      [{ checks: 'write' }, 'checks: write'],
      [{ actions: 'read' }, 'actions: read'],
      [{ contents: 'write', actions: 'read' }, 'actions: read'],
    ] as const) {
      const error = await failure(tokens.get(WIDGETS, permissions), 'forbidden');
      expect(error.message).toContain(`acme/widgets lacks the permission ${lacking}`);
    }
    // What the installation has is granted: write covers read.
    expect((await tokens.get(WIDGETS, { contents: 'read', metadata: 'read' })).token).toBeTruthy();
    expect(fake.requestsTo('POST', /access_tokens$/)).toHaveLength(1);
    expect(fake.tokens).toHaveLength(1);
  });

  it("reports GitHub's own refusal when the installation does not list its permissions", async () => {
    const { tokens } = issuer();
    // A host whose installation answer carries no `permissions`.
    fake.failNext({
      method: 'GET',
      path: /\/installation$/,
      status: 200,
      body: { id: installation.id },
    });
    const error = await failure(tokens.get(WIDGETS, { actions: 'read' }), 'validation');
    expect(error.status).toBe(422);
    expect(error.message).toContain('permissions requested are not granted');
    expect(fake.tokens).toHaveLength(0);
  });

  it('issues an exclusive token to each caller and keeps it out of the cache', async () => {
    const { tokens, registered } = issuer();
    const shared = await tokens.get(WIDGETS, { contents: 'write' });

    // Two sandboxes asking at the same moment: two tokens, neither the cached one.
    const [first, second] = await Promise.all([
      tokens.get(WIDGETS, { contents: 'write' }, { exclusive: true }),
      tokens.get(WIDGETS, { contents: 'write' }, { exclusive: true }),
    ]);
    expect(new Set([shared.token, first.token, second.token]).size).toBe(3);
    for (const token of [first, second]) {
      expect(token.permissions).toEqual({ contents: 'write' });
      expect(token.repositoryId).toBe(widgets.id);
    }
    // Every one of them is registered for redaction the moment it is issued.
    expect(registered.map((entry) => entry.token)).toEqual(
      expect.arrayContaining([shared.token, first.token, second.token]),
    );

    // The cache still holds the shared token, and no exclusive one.
    expect((await tokens.get(WIDGETS, { contents: 'write' })).token).toBe(shared.token);
    expect(fake.tokens).toHaveLength(3);

    // `fresh` adds nothing to an exclusive request, and evicts nothing shared.
    const third = await tokens.get(
      WIDGETS,
      { contents: 'write' },
      { exclusive: true, fresh: true },
    );
    expect(third.token).not.toBe(shared.token);
    expect((await tokens.get(WIDGETS, { contents: 'write' })).token).toBe(shared.token);
    expect(fake.tokens).toHaveLength(4);

    // Revoking one sandbox's token leaves the others usable.
    fake.revokeToken(first.token);
    const use = (token: string): Promise<number> =>
      fetch(`${fake.url}/repos/acme/widgets`, {
        headers: { authorization: `Bearer ${token}` },
      }).then((response) => response.status);
    expect(await use(first.token)).toBe(401);
    expect(await use(second.token)).toBe(200);
    expect(await use(shared.token)).toBe(200);
  });

  it('fails with unauthorized when the key is not the one of the App', async () => {
    const { tokens } = issuer({ privateKey: createPrivateKey(generateAppKeys().privateKeyPem) });
    const error = await failure(tokens.get(WIDGETS, { contents: 'read' }), 'unauthorized');
    expect(error.message).toContain('A JSON web token could not be decoded');
    const wrongApp = issuer({ appId: '1' }).tokens;
    await failure(wrongApp.get(WIDGETS, { contents: 'read' }), 'unauthorized');
    expect(fake.tokens).toHaveLength(0);
  });

  it('signs a new JWT that the host accepts even after a long pause', async () => {
    const { tokens } = issuer();
    await tokens.get(WIDGETS, { contents: 'read' });
    fake.advance(3 * 60 * MINUTE);
    await tokens.get(WIDGETS, { contents: 'read' });
    expect(fake.tokens).toHaveLength(2);
    const [first, , third] = fake.appJwts;
    expect((third?.iat ?? 0) - (first?.iat ?? 0)).toBeGreaterThanOrEqual(3 * 60 * 60);
  });
});

describe('GitHubInstallationTokens: refusing a token broader than asked', () => {
  const answer = (overrides: Record<string, unknown>): Record<string, unknown> => ({
    token: `synthetic-broad-token-${Math.random().toString(36).slice(2)}`,
    expires_at: new Date(fake.now() + 60 * MINUTE).toISOString(),
    permissions: { contents: 'read', metadata: 'read' },
    repository_selection: 'selected',
    repositories: [{ id: 1, name: 'widgets', full_name: 'acme/widgets' }],
    ...overrides,
  });

  const broader: [string, Record<string, unknown>][] = [
    [
      'a second repository',
      {
        repositories: [
          { id: 1, name: 'widgets', full_name: 'acme/widgets' },
          { id: 2, name: 'gadgets', full_name: 'acme/gadgets' },
        ],
      },
    ],
    [
      'another repository',
      { repositories: [{ id: 2, name: 'gadgets', full_name: 'acme/gadgets' }] },
    ],
    [
      'the same name under another owner',
      { repositories: [{ id: 3, name: 'widgets', full_name: 'evil/widgets' }] },
    ],
    [
      'every repository of the installation',
      { repositories: undefined, repository_selection: 'all' },
    ],
    ['no repository', { repositories: [] }],
    ['a higher level', { permissions: { contents: 'write', metadata: 'read' } }],
    [
      'an extra permission',
      { permissions: { contents: 'read', metadata: 'read', pull_requests: 'write' } },
    ],
    ['write on metadata', { permissions: { contents: 'read', metadata: 'write' } }],
    ['less than asked', { permissions: { metadata: 'read' } }],
    ['no permission list (all of them)', { permissions: undefined }],
  ];

  it.each(broader)('refuses a token for %s', async (_what, overrides) => {
    const body = answer(overrides);
    fake.failNext({ method: 'POST', path: /access_tokens$/, status: 201, body });
    const { tokens, registered } = issuer();
    const error = await failure(tokens.get(WIDGETS, { contents: 'read' }), 'server');
    expect(error.message).toMatch(/not limited to repository acme\/widgets|permissions differ/);
    expect(error.message).not.toContain(String(body.token));
    // Still redacted, even though it is never handed out.
    expect(registered.map((entry) => entry.token)).toEqual([body.token]);

    // Nothing was cached: the next request asks the host again.
    const good = await tokens.get(WIDGETS, { contents: 'read' });
    expect(good.token).toBe(fake.tokens[0]?.token);
  });

  it('refuses an answer without a usable expiry, or already expired', async () => {
    const { tokens } = issuer();
    for (const expires_at of ['not a date', new Date(fake.now() - 1000).toISOString()]) {
      fake.failNext({
        method: 'POST',
        path: /access_tokens$/,
        status: 201,
        body: answer({ expires_at }),
      });
      const error = await failure(tokens.get(WIDGETS, { contents: 'read' }), 'server');
      expect(error.message).toContain('already expired token');
    }
  });

  it('refuses an answer of another shape, naming fields only', async () => {
    fake.failNext({
      method: 'POST',
      path: /access_tokens$/,
      status: 201,
      body: { token: 12345, expires_at: null, note: 'synthetic-sensitive-value' },
    });
    const { tokens } = issuer();
    const error = await failure(tokens.get(WIDGETS, { contents: 'read' }), 'server');
    expect(error.message).toBe(
      'GitHub answered an unexpected installation access token (fields: token, expires_at)',
    );
  });
});

describe('GitHubInstallationTokens: cache and renewal', () => {
  it('reuses a token for the same repository and permissions', async () => {
    const { tokens } = issuer();
    const first = await tokens.get(WIDGETS, { contents: 'write', pull_requests: 'write' });
    const requests = fake.requests.length;
    const second = await tokens.get(WIDGETS, { pull_requests: 'write', contents: 'write' });
    const third = await tokens.get(
      { owner: 'ACME', name: 'Widgets' },
      { contents: 'write', pull_requests: 'write' },
    );
    expect(second.token).toBe(first.token);
    expect(third.token).toBe(first.token);
    expect(fake.requests).toHaveLength(requests);
    expect(fake.tokens).toHaveLength(1);
  });

  it('never shares a token between repositories or permission sets', async () => {
    const { tokens } = issuer();
    const issued = [
      await tokens.get(WIDGETS, { contents: 'read' }),
      await tokens.get(WIDGETS, { contents: 'write' }),
      await tokens.get(WIDGETS, { contents: 'read', pull_requests: 'read' }),
      await tokens.get(GADGETS, { contents: 'read' }),
    ];
    expect(new Set(issued.map((token) => token.token)).size).toBe(4);
    expect(new Set(issued.map((token) => token.auth.scope)).size).toBe(4);
    expect(fake.tokens.map((token) => token.repositoryIds)).toEqual([
      [widgets.id],
      [widgets.id],
      [widgets.id],
      [gadgets.id],
    ]);
  });

  it('keeps a token until shortly before its expiry, then renews it', async () => {
    const { tokens } = issuer();
    const first = await tokens.get(WIDGETS, { contents: 'read' });
    const margin = DEFAULT_TOKEN_RENEWAL_MARGIN_MS;
    expect(margin).toBe(5 * MINUTE);

    // 54 minutes in: more than the margin left, same token.
    fake.advance(54 * MINUTE);
    expect((await tokens.get(WIDGETS, { contents: 'read' })).token).toBe(first.token);
    expect(fake.tokens).toHaveLength(1);

    // 56 minutes in: less than the margin left. The old token still works on
    // the host, but whoever receives one must have time to use it.
    fake.advance(2 * MINUTE);
    const renewed = await tokens.get(WIDGETS, { contents: 'read' });
    expect(renewed.token).not.toBe(first.token);
    expect(renewed.expiresAt.getTime()).toBeGreaterThan(first.expiresAt.getTime());
    expect(fake.tokens).toHaveLength(2);
    expect((await tokens.get(WIDGETS, { contents: 'read' })).token).toBe(renewed.token);
  });

  it('honours a custom renewal margin', async () => {
    const { tokens } = issuer({ renewalMarginMs: 30 * MINUTE });
    const first = await tokens.get(WIDGETS, { contents: 'read' });
    fake.advance(29 * MINUTE);
    expect((await tokens.get(WIDGETS, { contents: 'read' })).token).toBe(first.token);
    fake.advance(2 * MINUTE);
    expect((await tokens.get(WIDGETS, { contents: 'read' })).token).not.toBe(first.token);
  });

  it('issues one token for concurrent requests', async () => {
    const { tokens } = issuer();
    const issued = await Promise.all(
      Array.from({ length: 8 }, () => tokens.get(WIDGETS, { contents: 'read' })),
    );
    expect(new Set(issued.map((token) => token.token)).size).toBe(1);
    expect(fake.tokens).toHaveLength(1);
    expect(fake.requests).toHaveLength(2);
  });

  it('does not cache a failure', async () => {
    fake.failNext({
      method: 'POST',
      path: /access_tokens$/,
      status: 422,
      body: { message: 'synthetic refusal' },
    });
    const { tokens } = issuer();
    await failure(tokens.get(WIDGETS, { contents: 'read' }), 'validation');
    const token = await tokens.get(WIDGETS, { contents: 'read' });
    expect(fake.tokens).toHaveLength(1);
    expect(token.token).toBe(fake.tokens[0]?.token);
  });

  it('issues a new token on request, and after one was rejected', async () => {
    const { tokens } = issuer();
    const first = await tokens.get(WIDGETS, { contents: 'read' });
    const fresh = await tokens.get(WIDGETS, { contents: 'read' }, { fresh: true });
    expect(fresh.token).not.toBe(first.token);
    expect((await tokens.get(WIDGETS, { contents: 'read' })).token).toBe(fresh.token);

    tokens.invalidate(first.token);
    expect((await tokens.get(WIDGETS, { contents: 'read' })).token).toBe(fresh.token);
    tokens.invalidate(fresh.token);
    const third = await tokens.get(WIDGETS, { contents: 'read' });
    expect(third.token).not.toBe(fresh.token);
    expect(fake.tokens).toHaveLength(3);
  });

  it('lets a caller stop waiting without cancelling the request for the others', async () => {
    fake.failNext({ method: 'POST', path: /access_tokens$/, delayMs: 150 });
    const { tokens } = issuer();
    const controller = new AbortController();
    const impatient = tokens.get(WIDGETS, { contents: 'read' }, { signal: controller.signal });
    const patient = tokens.get(WIDGETS, { contents: 'read' });
    setTimeout(() => {
      controller.abort();
    }, 20);
    const error = await failure(impatient, 'transport');
    expect(error.message).toContain('aborted by the caller');
    const token = await patient;
    expect(fake.tokens).toHaveLength(1);
    expect((await tokens.get(WIDGETS, { contents: 'read' })).token).toBe(token.token);

    const aborted = new AbortController();
    aborted.abort();
    await failure(
      tokens.get(GADGETS, { contents: 'read' }, { signal: aborted.signal }),
      'transport',
    );
  });
});
