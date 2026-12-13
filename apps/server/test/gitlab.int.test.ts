// GitLab connections on real Postgres against the fake GitLab: registering
// an OAuth application, the authorization with PKCE and its single-use
// state, the first check, the refresh under the row lock, and the grant's
// revocation.
import { randomBytes } from 'node:crypto';
import {
  GITLAB_APPLICATIONS_PATH,
  SOURCE_CONTROL_OPTIONS_PATH,
  sourceControlConnectionPath,
  type SourceControlOptions,
  gitLabAuthorizePath,
  type GitLabAuthorizationStart,
  type SourceControlConnection,
} from '@app/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { secrets } from '../src/common/secrets.js';
import { GitLabConnections } from '../src/gitlab/gitlab-connections.service.js';
import { ACCESS, FakeGitLab, type FakeGitLabUser } from './fake-gitlab.js';
import { waitFor } from './harness.js';
import {
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

const KEY = randomBytes(32).toString('base64');

let test: SettingsTestServer;
let fake: FakeGitLab;
let svc: FakeGitLabUser;

beforeAll(async () => {
  test = await startSettingsServer({ ORCH_ENVIRONMENT_KEY: KEY });
});

afterAll(async () => {
  await stopSettingsServer(test);
});

afterEach(async () => {
  await fake.close();
  await test.db.deleteFrom('source_control_states').execute();
  await test.db.deleteFrom('source_control_connections').execute();
});

async function setUp(options: { scopes?: string[] } = {}) {
  fake = await FakeGitLab.start();
  svc = fake.addUser({ username: 'svc', name: 'Service account' });
  const application = fake.addApplication({
    redirectUri: `${test.server.url}/api/source-control/gitlab/callback`,
    scopes: options.scopes ?? ['api', 'admin_mode'],
  });
  return { application };
}

async function register(body: Record<string, unknown>): Promise<SourceControlConnection> {
  return test.api.json<SourceControlConnection>('POST', GITLAB_APPLICATIONS_PATH, body, [201]);
}

/** Follows the authorization: start, GitLab's page, then the callback with the admin's cookie. */
async function authorize(
  connectionId: string,
  user: FakeGitLabUser,
  options: { cookie?: string; deny?: boolean } = {},
): Promise<{ location: URL; callback: string }> {
  const start = await test.api.json<GitLabAuthorizationStart>(
    'POST',
    gitLabAuthorizePath(connectionId),
  );
  const callback = fake.authorize(start.authorizeUrl, user, { deny: options.deny });
  return {
    location: await followCallback(callback, options.cookie ?? test.api.cookieHeader),
    callback,
  };
}

async function followCallback(callback: string, cookie: string): Promise<URL> {
  const response = await fetch(callback, {
    redirect: 'manual',
    headers: cookie === '' ? {} : { cookie },
  });
  expect(response.status).toBe(303);
  return new URL(response.headers.get('location') ?? '');
}

async function connection(id: string) {
  const row = await test.db
    .selectFrom('source_control_connections')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  return row;
}

describe('registering a GitLab application', () => {
  it('is offered by the options, with the redirect URI and scopes to enter on GitLab', async () => {
    fake = await FakeGitLab.start();
    const options = await test.api.json<SourceControlOptions>('GET', SOURCE_CONTROL_OPTIONS_PATH);
    expect(options.providers).toContainEqual(
      expect.objectContaining({
        provider: 'gitlab',
        connectMethod: 'oauth_application',
        defaultBaseUrl: 'https://gitlab.com',
      }),
    );
    expect(options.gitlab).toEqual({
      redirectUri: `${test.server.url}/api/source-control/gitlab/callback`,
      scopes: ['api'],
      externalBotScopes: ['api', 'admin_mode'],
    });
  });

  it('stores the connection waiting for authorization, the secret sealed and never answered', async () => {
    const { application } = await setUp();
    const created = await register({
      baseUrl: fake.url,
      applicationId: application.uid,
      secret: application.secret,
    });
    expect(created).toMatchObject({
      provider: 'gitlab',
      vcs: 'git',
      status: 'action_required',
      statusReason: 'authorization_required',
      baseUrl: fake.url,
      repositoryHost: fake.host,
      apiUrl: `${fake.url}/api/v4`,
      displayName: fake.host,
      details: {
        provider: 'gitlab',
        applicationId: application.uid,
        scopes: [],
        user: null,
        pushThroughExternalBots: false,
        pushConfinement: null,
      },
      limitations: [{ capability: 'repository_push', reason: 'push_not_confined' }],
    });
    expect(created.capabilities).not.toContain('repository_push');
    expect(JSON.stringify(created)).not.toContain(application.secret);
    const sealed = await test.db
      .selectFrom('source_control_secrets')
      .select(['name', 'sealed'])
      .where('connection_id', '=', created.id)
      .execute();
    expect(sealed.map((row) => row.name)).toEqual(['application_secret']);
    expect(sealed[0]?.sealed.toString('latin1')).not.toContain(application.secret);
    expect(secrets.redact(`secret ${application.secret}`)).not.toContain(application.secret);
  });

  it('allows one GitLab connection per base URL, and refuses other accounts', async () => {
    const { application } = await setUp();
    const body = { baseUrl: fake.url, applicationId: application.uid, secret: application.secret };
    await register(body);
    const again = await test.api.request('POST', GITLAB_APPLICATIONS_PATH, body);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: 'already_connected' });
    const other = await test.other.request('POST', GITLAB_APPLICATIONS_PATH, body);
    expect(other.status).toBe(403);
    expect(await other.json()).toMatchObject({ code: 'admin_required' });
  });

  it('validates the request', async () => {
    await setUp();
    const response = await test.api.request('POST', GITLAB_APPLICATIONS_PATH, {
      baseUrl: 'http://gitlab.example.com',
      applicationId: 'x',
      secret: 'short',
    });
    expect(response.status).toBe(400);
  });
});

describe('authorizing', () => {
  it('connects through PKCE and checks the connection', async () => {
    const { application } = await setUp();
    const created = await register({
      baseUrl: fake.url,
      applicationId: application.uid,
      secret: application.secret,
    });
    const start = await test.api.json<GitLabAuthorizationStart>(
      'POST',
      gitLabAuthorizePath(created.id),
    );
    const url = new URL(start.authorizeUrl);
    expect(url.searchParams.get('scope')).toBe('api');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('redirect_uri')).toBe(
      `${test.server.url}/api/source-control/gitlab/callback`,
    );
    const callback = fake.authorize(start.authorizeUrl, svc);
    const location = await followCallback(callback, test.api.cookieHeader);
    expect(location.pathname).toBe('/settings/source-control');
    expect(Object.fromEntries(location.searchParams)).toEqual({
      connection: created.id,
      outcome: 'authorized',
    });
    const row = await connection(created.id);
    expect(row).toMatchObject({ status: 'connected', status_reason: null });
    expect(row.details).toMatchObject({
      scopes: ['api'],
      user: { id: String(svc.id), username: 'svc', name: 'Service account', webUrl: null },
      version: '17.9.2-ee',
      pushConfinement: null,
    });
    expect(row.checked_at).not.toBeNull();
    const tokens = await test.db
      .selectFrom('source_control_secrets')
      .select('name')
      .where('connection_id', '=', created.id)
      .orderBy('name')
      .execute();
    expect(tokens.map((token) => token.name)).toEqual([
      'access_token',
      'application_secret',
      'oauth_grant',
      'refresh_token',
    ]);
    const issued = fake.oauthTokens.at(-1);
    expect(secrets.redact(`t ${issued?.accessToken}`)).not.toContain(issued?.accessToken);

    // The same callback again: the state was used, the code is not exchanged twice.
    const replay = await followCallback(callback, test.api.cookieHeader);
    expect(replay.searchParams.get('error')).toBe('state_used');
    expect(fake.requestsTo('POST', /^\/oauth\/token$/)).toHaveLength(1);

    // The registration and both callbacks are in the audit log, without a secret.
    const audited = await test.db
      .selectFrom('audit_events')
      .select(['action', 'outcome', 'metadata'])
      .where('target_id', '=', created.id)
      .orderBy('id')
      .execute();
    expect(audited.map((event) => [event.action, event.outcome, event.metadata.result])).toEqual([
      ['source_control.connection_create', 'success', undefined],
      ['source_control.connection_install', 'success', 'authorized'],
      ['source_control.connection_install', 'failure', 'state_used'],
    ]);
    const text = JSON.stringify(audited);
    expect(text).not.toContain(application.secret);
    expect(text).not.toContain(issued?.accessToken ?? 'no token');
  });

  it('answers the callback with a redirect for every failure', async () => {
    const { application } = await setUp();
    const created = await register({
      baseUrl: fake.url,
      applicationId: application.uid,
      secret: application.secret,
    });
    // No login, then another account: the state stays for the admin.
    const start = await test.api.json<GitLabAuthorizationStart>(
      'POST',
      gitLabAuthorizePath(created.id),
    );
    const callback = fake.authorize(start.authorizeUrl, svc);
    expect((await followCallback(callback, '')).searchParams.get('error')).toBe('admin_required');
    expect(
      (await followCallback(callback, test.other.cookieHeader)).searchParams.get('error'),
    ).toBe('admin_required');
    // The refused state stays usable, so anyone can repeat the refusal: it is
    // recorded once a minute per address, connection and result.
    expect((await followCallback(callback, '')).searchParams.get('error')).toBe('admin_required');
    const refusals = await test.db
      .selectFrom('audit_events')
      .select(['outcome', 'metadata'])
      .where('action', '=', 'source_control.connection_install')
      .where('target_id', '=', created.id)
      .execute();
    expect(refusals.map((row) => [row.outcome, row.metadata.result])).toEqual([
      ['denied', 'admin_required'],
    ]);
    expect(
      (await followCallback(callback, test.api.cookieHeader)).searchParams.get('outcome'),
    ).toBe('authorized');
    // Denied on GitLab.
    const denied = await authorize(created.id, svc, { deny: true });
    expect(denied.location.searchParams.get('error')).toBe('denied');
    // A state the server never issued.
    const forged = new URL(callback);
    forged.searchParams.set('state', 'A'.repeat(43));
    expect(
      (await followCallback(forged.toString(), test.api.cookieHeader)).searchParams.get('error'),
    ).toBe('state_invalid');
    // A secret GitLab refuses.
    application.secret = `gloas-${randomBytes(32).toString('hex')}`;
    const refused = await authorize(created.id, svc);
    expect(refused.location.searchParams.get('error')).toBe('token_exchange_failed');
  });

  it('never leaves a grant unrevoked when the connection is removed during the code exchange', async () => {
    const { application } = await setUp();
    const created = await register({
      baseUrl: fake.url,
      applicationId: application.uid,
      secret: application.secret,
    });
    const start = await test.api.json<GitLabAuthorizationStart>(
      'POST',
      gitLabAuthorizePath(created.id),
    );
    const callback = fake.authorize(start.authorizeUrl, svc);
    // GitLab takes a while to answer the code; the admin removes the
    // connection meanwhile.
    fake.failNext({ method: 'POST', path: /^\/oauth\/token$/, delayMs: 1500 });
    const followed = followCallback(callback, test.api.cookieHeader);
    await waitFor(
      () => (fake.requestsTo('POST', /^\/oauth\/token$/).length > 0 ? true : undefined),
      'the code exchange to start',
    );
    const removed = await test.api.request('DELETE', sourceControlConnectionPath(created.id));
    expect(removed.status).toBe(204);
    const location = await followed;
    expect(['authorized', null]).toContain(location.searchParams.get('outcome'));
    // GitLab issued a grant; the removal's cleanup revokes it.
    expect(fake.oauthTokens.length).toBe(1);
    await waitFor(
      () => (fake.liveOAuthTokens().length === 0 ? true : undefined),
      'the grant to be revoked',
    );
  });

  it('declares push through External bots for an administrator with admin_mode only', async () => {
    const { application } = await setUp();
    const created = await register({
      baseUrl: fake.url,
      applicationId: application.uid,
      secret: application.secret,
      pushThroughExternalBots: true,
    });
    const start = await test.api.json<GitLabAuthorizationStart>(
      'POST',
      gitLabAuthorizePath(created.id),
    );
    expect(new URL(start.authorizeUrl).searchParams.get('scope')).toBe('api admin_mode');
    await followCallback(fake.authorize(start.authorizeUrl, svc), test.api.cookieHeader);
    let row = await connection(created.id);
    expect(row.capabilities).not.toContain('repository_push');
    expect(row.limitations).toEqual([
      expect.objectContaining({ capability: 'repository_push', reason: 'admin_required' }),
    ]);

    const root = fake.addUser({ username: 'root', isAdmin: true });
    await authorize(created.id, root);
    row = await connection(created.id);
    expect(row.details).toMatchObject({
      pushConfinement: 'external_bot',
      user: { username: 'root' },
    });
    expect(row.capabilities).toContain('repository_push');
    expect(row.limitations).toEqual([]);
  });
});

describe('tokens', () => {
  async function connected() {
    const { application } = await setUp();
    const created = await register({
      baseUrl: fake.url,
      applicationId: application.uid,
      secret: application.secret,
    });
    const project = fake.addProject({
      path: 'acme/widgets',
      members: [[svc, ACCESS.maintainer]],
    });
    await authorize(created.id, svc);
    const gitlab = test.server.app.get(GitLabConnections);
    const provider = await gitlab.providerById(created.id);
    if (provider === null) throw new Error('no provider');
    return { created, gitlab, provider, project };
  }

  it('refreshes an expired token once for concurrent calls, under the row lock', async () => {
    const { provider } = await connected();
    const before = fake.oauthTokens.length;
    fake.advance(3 * 60 * 60 * 1000);
    const repo = { owner: 'acme', name: 'widgets' };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => provider.getRepository(repo)),
    );
    expect(results.every((result) => result.name === 'widgets')).toBe(true);
    const refreshes = fake
      .requestsTo('POST', /^\/oauth\/token$/)
      .filter((request) => request.body?.grant_type === 'refresh_token');
    expect(refreshes).toHaveLength(1);
    expect(fake.oauthTokens.length).toBe(before + 1);
    expect(fake.liveOAuthTokens()).toHaveLength(1);
  });

  it('stores authorization_revoked when GitLab refuses the refresh token', async () => {
    const { created, provider } = await connected();
    for (const token of fake.oauthTokens) token.refreshed = true;
    fake.advance(3 * 60 * 60 * 1000);
    await expect(provider.getRepository({ owner: 'acme', name: 'widgets' })).rejects.toMatchObject({
      kind: 'unauthorized',
    });
    const row = await connection(created.id);
    expect(row).toMatchObject({ status: 'error', status_reason: 'authorization_revoked' });
  });

  it('stores credentials_rejected when GitLab refuses the application', async () => {
    const { created, gitlab } = await connected();
    fake.applications[0]!.secret = `gloas-${randomBytes(32).toString('hex')}`;
    fake.advance(3 * 60 * 60 * 1000);
    await gitlab.check(created.id);
    const row = await connection(created.id);
    expect(row).toMatchObject({ status: 'error', status_reason: 'credentials_rejected' });
  });

  it('stores host_unavailable when GitLab fails at a check, and clears it at the next', async () => {
    const { created, gitlab } = await connected();
    fake.failNext({ path: /^\/api\/v4\/user$/, status: 503, times: 10 });
    await gitlab.check(created.id);
    expect(await connection(created.id)).toMatchObject({
      status: 'error',
      status_reason: 'host_unavailable',
    });
    fake.clearFaults();
    await gitlab.check(created.id);
    expect(await connection(created.id)).toMatchObject({
      status: 'connected',
      status_reason: null,
    });
  });

  it('revokes the current grant even while a refresh replaces it', async () => {
    const { created, gitlab, provider } = await connected();
    fake.advance(3 * 60 * 60 * 1000);
    // GitLab applies the refresh at once, but its answer is late.
    fake.failNext({ method: 'POST', path: /^\/oauth\/token$/, delayResponseMs: 1500 });
    const reading = provider.getRepository({ owner: 'acme', name: 'widgets' }).catch(() => null);
    await waitFor(
      () =>
        fake
          .requestsTo('POST', /^\/oauth\/token$/)
          .some((request) => request.body?.grant_type === 'refresh_token')
          ? true
          : undefined,
      'the refresh to reach GitLab',
    );
    await gitlab.revokeGrant(created.id);
    await reading;
    expect(fake.liveOAuthTokens()).toHaveLength(0);
    const stored = await test.db
      .selectFrom('source_control_secrets')
      .select('name')
      .where('connection_id', '=', created.id)
      .execute();
    expect(stored.map((row) => row.name)).toEqual(['application_secret']);
  });

  it('revokes the grant on GitLab', async () => {
    const { created, gitlab } = await connected();
    const live = fake.liveOAuthTokens()[0];
    await gitlab.revokeGrant(created.id);
    expect(fake.revocations.map((revocation) => revocation.token)).toEqual([
      live?.accessToken,
      live?.refreshToken,
    ]);
    expect(fake.liveOAuthTokens()).toHaveLength(0);
  });
});

describe('without an encryption key', () => {
  it('refuses to register: nothing can be stored', async () => {
    fake = await FakeGitLab.start();
    const keyless = await startSettingsServer({});
    try {
      const response = await keyless.api.request('POST', GITLAB_APPLICATIONS_PATH, {
        baseUrl: fake.url,
        applicationId: 'abc',
        secret: `gloas-${randomBytes(16).toString('hex')}`,
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'encryption_key_missing' });
    } finally {
      await stopSettingsServer(keyless);
    }
  });
});
