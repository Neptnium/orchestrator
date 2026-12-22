import { grantTestRepository } from './repository-grant-fixtures.js';
// The one-click GitHub App on the real server, against the fake GitHub:
// the manifest and its form page (its own policy, single use, bound to the
// admin), GitHub's callback with the code, the setup after an
// installation, the connection then serving its repositories (and the next
// connection when GitHub says it is not installed), and its webhooks.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  GITHUB_APP_CALLBACK_PATH,
  GITHUB_APP_MANIFEST_PATH,
  GitHubConnectionDetailsSchema,
  type GitHubManifestStart,
  GitHubManifestStartSchema,
  gitHubAppSetupPath,
  gitHubAppWebhookPath,
  MAX_PENDING_SOURCE_CONTROL_STATES,
  MAX_SOURCE_CONTROL_CONNECTIONS,
  SourceControlApiErrorSchema,
  SourceControlConnectionSchema,
  sourceControlConnectionPath,
  SourceControlRedirectQuerySchema,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { GITHUB_APP_MANIFEST_FORM_PATH } from '../src/github/github-app-flow.service.js';
import type { RunningServer } from '../src/server.js';
import { countActiveConnections } from '../src/source-control/source-control-limits.js';
import { SourceControlRegistry } from '../src/source-control/source-control-registry.js';
import { SourceControlService } from '../src/source-control/source-control.service.js';
import { type FakeApp, FakeGitHub, type FakeRepository } from './fake-github.js';
import {
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
} from './harness.js';

/** The browser-facing origin: https, so a new App gets an active webhook. */
const PUBLIC_ORIGIN = 'https://orch.example';
const SETTINGS = `${PUBLIC_ORIGIN}/settings/source-control`;

let fake: FakeGitHub;
let widgets: FakeRepository;
let gadgets: FakeRepository;
let database: { url: string; drop: () => Promise<void> };
let server: RunningServer;
let api: ApiClient;
let other: ApiClient;
let db: Db;

/** A GET as a browser makes it, without following redirects. */
async function browse(
  path: string,
  client: ApiClient | null = api,
): Promise<{ status: number; location: string | null; headers: Headers; text: string }> {
  const response = await fetch(`${server.url}${path}`, {
    redirect: 'manual',
    headers: client === null || client.cookieHeader === '' ? {} : { cookie: client.cookieHeader },
  });
  return {
    status: response.status,
    location: response.headers.get('location'),
    headers: response.headers,
    text: await response.text(),
  };
}

/** Reads the settings page query of a redirect. */
function settingsQuery(location: string | null): Record<string, string | undefined> {
  expect(location?.startsWith(SETTINGS)).toBe(true);
  const url = new URL(location ?? '');
  const query = SourceControlRedirectQuerySchema.parse(Object.fromEntries(url.searchParams));
  return { ...query };
}

/** Starts a flow as the admin. */
async function start(body: Record<string, unknown> = {}): Promise<GitHubManifestStart> {
  return GitHubManifestStartSchema.parse(
    await api.json('POST', GITHUB_APP_MANIFEST_PATH, { baseUrl: fake.origin, ...body }, [201]),
  );
}

/** What GitHub does once the admin clicked "Create GitHub App": a code for the callback. */
function createOnGitHub(started: GitHubManifestStart, owner = 'acme'): string {
  return fake.createManifestCode(started.manifest, owner);
}

/** Runs a flow to its end; returns the connection id and the App GitHub created. */
async function connectApp(): Promise<{ id: string; app: FakeApp }> {
  const started = await start();
  expect((await browse(`${GITHUB_APP_MANIFEST_FORM_PATH}?state=${started.state}`)).status).toBe(
    200,
  );
  const code = createOnGitHub(started);
  const callback = await browse(`${GITHUB_APP_CALLBACK_PATH}?code=${code}&state=${started.state}`);
  expect(callback.status).toBe(303);
  const app = fake.apps.at(-1);
  if (app === undefined) throw new Error('no App created');
  return { id: started.connectionId, app };
}

beforeAll(async () => {
  fake = await FakeGitHub.start({ basePath: '/api/v3' });
  // The environment's App, installed on every repository of acme.
  fake.addInstallation({ account: 'acme', repositorySelection: 'all' });
  widgets = fake.addRepository({ owner: 'acme', name: 'widgets' });
  gadgets = fake.addRepository({ owner: 'acme', name: 'gadgets' });
  database = await createTestDatabase();
  server = await startTestServer(
    testConfig(database.url, {
      ORCH_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
      ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
      ORCH_GITHUB_APP_ID: fake.appId,
      ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem.trim().replaceAll('\n', '\\n'),
      ORCH_GITHUB_API_URL: fake.url,
    }),
    new StubSandboxProvider(),
  );
  db = server.app.get<Db>(DATABASE);
  api = new ApiClient(server.url);
  await api.login();
  await db
    .insertInto('users')
    .values({
      id: randomUUID(),
      email: 'not-admin@example.com',
      password_hash: await hashPassword('test-not-admin-password'),
    })
    .execute();
  other = new ApiClient(server.url);
  expect((await other.login('not-admin@example.com', 'test-not-admin-password')).status).toBe(200);
});

beforeEach(async () => {
  // Every test starts within the admin's flow limit.
  await db.deleteFrom('source_control_states').execute();
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await fake.close();
});

describe('starting a GitHub App', () => {
  it('answers the manifest, the form address and a state, for the admin only', async () => {
    const started = await start({ organization: 'acme' });
    expect(started.postUrl).toBe(
      `${fake.origin}/organizations/acme/settings/apps/new?state=${started.state}`,
    );
    expect(started.manifest).toMatchObject({
      url: PUBLIC_ORIGIN,
      public: false,
      hook_attributes: {
        url: `${PUBLIC_ORIGIN}${gitHubAppWebhookPath(started.connectionId)}`,
        active: true,
      },
      redirect_url: `${PUBLIC_ORIGIN}${GITHUB_APP_CALLBACK_PATH}`,
      setup_url: `${PUBLIC_ORIGIN}${gitHubAppSetupPath(started.connectionId)}`,
    });
    expect(started.manifest.name).toMatch(/^.+-[a-z0-9]{8}$/);
    expect(Date.parse(started.expiresAt) - Date.now()).toBeGreaterThan(59 * 60_000);
    // Only the hash of the state is stored.
    const stored = await db.selectFrom('source_control_states').selectAll().execute();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.state_hash.toString('base64url')).not.toBe(started.state);
    // No connection until GitHub sends the code back.
    expect(
      (await api.request('GET', sourceControlConnectionPath(started.connectionId))).status,
    ).toBe(404);

    const named = await start({ appName: 'My App', organization: null });
    expect(named.manifest.name).toBe('My App');
    expect(named.postUrl).toBe(`${fake.origin}/settings/apps/new?state=${named.state}`);

    const refused = await other.request('POST', GITHUB_APP_MANIFEST_PATH, {});
    expect(refused.status).toBe(403);
    expect(SourceControlApiErrorSchema.parse(await refused.json())).toMatchObject({
      code: 'admin_required',
    });
    const invalid = await api.request('POST', GITHUB_APP_MANIFEST_PATH, { baseUrl: 'ftp://x' });
    expect(invalid.status).toBe(400);
  });

  it('refuses more flows than the limit', async () => {
    for (let index = 0; index < MAX_PENDING_SOURCE_CONTROL_STATES; index += 1) await start();
    const response = await api.request('POST', GITHUB_APP_MANIFEST_PATH, {});
    expect(response.status).toBe(409);
    expect(SourceControlApiErrorSchema.parse(await response.json())).toMatchObject({
      code: 'limit_reached',
    });
  });

  it('refuses to start without an encryption key: GitHub is never asked', async () => {
    const keyless = await createTestDatabase();
    const bare = await startTestServer(testConfig(keyless.url), new StubSandboxProvider());
    try {
      const client = new ApiClient(bare.url);
      await client.login();
      const response = await client.request('POST', GITHUB_APP_MANIFEST_PATH, {});
      expect(response.status).toBe(409);
      expect(SourceControlApiErrorSchema.parse(await response.json())).toMatchObject({
        code: 'encryption_key_missing',
      });
    } finally {
      await bare.close();
      await keyless.drop();
    }
  });
});

describe('the form page that posts the manifest', () => {
  it('posts the manifest to that GitHub only, under its own policy, once', async () => {
    const started = await start();
    const page = await browse(`${GITHUB_APP_MANIFEST_FORM_PATH}?state=${started.state}`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toMatch(/^text\/html/);
    expect(page.headers.get('cache-control')).toBe('no-store');
    const policy = page.headers.get('content-security-policy') ?? '';
    const nonce = /script-src 'nonce-([A-Za-z0-9+/=]+)'/.exec(policy)?.[1];
    expect(nonce).toBeDefined();
    expect(policy).toBe(
      `default-src 'none'; script-src 'nonce-${nonce ?? ''}'; form-action ${fake.origin}; base-uri 'none'; frame-ancestors 'none'`,
    );
    expect(page.text).toContain(`<script nonce="${nonce ?? ''}">`);
    expect(page.text).toContain(
      `<form id="manifest" method="post" action="${started.postUrl.replaceAll('&', '&amp;')}">`,
    );
    const value = /name="manifest" value="([^"]*)"/.exec(page.text)?.[1] ?? '';
    const manifest: unknown = JSON.parse(
      value
        .replaceAll('&quot;', '"')
        .replaceAll('&#39;', "'")
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&amp;', '&'),
    );
    expect(manifest).toEqual(started.manifest);
    // A new nonce for every answer: the second one is refused anyway.
    const again = await browse(`${GITHUB_APP_MANIFEST_FORM_PATH}?state=${started.state}`);
    expect(again.status).toBe(303);
    expect(settingsQuery(again.location)).toEqual({
      connection: started.connectionId,
      error: 'state_used',
    });
    // The rest of the app keeps its strict policy.
    const options = await fetch(`${server.url}/api/health`);
    expect(options.headers.get('content-security-policy')).toContain("form-action 'self'");
  });

  it('answers only the admin who started the flow, before the state expires', async () => {
    const started = await start();
    const path = `${GITHUB_APP_MANIFEST_FORM_PATH}?state=${started.state}`;
    expect(settingsQuery((await browse(path, null)).location)).toEqual({
      connection: started.connectionId,
      error: 'admin_required',
    });
    expect(settingsQuery((await browse(path, other)).location)).toEqual({
      connection: started.connectionId,
      error: 'admin_required',
    });
    expect(
      settingsQuery(
        (await browse(`${GITHUB_APP_MANIFEST_FORM_PATH}?state=${'x'.repeat(43)}`)).location,
      ),
    ).toEqual({ error: 'state_invalid' });
    expect(settingsQuery((await browse(GITHUB_APP_MANIFEST_FORM_PATH)).location)).toEqual({
      error: 'state_invalid',
    });
    await sql`update source_control_states set expires_at = now() - interval '1 second'`.execute(
      db,
    );
    expect(settingsQuery((await browse(path)).location)).toEqual({
      connection: started.connectionId,
      error: 'state_expired',
    });
  });
});

describe('creating and installing the App', () => {
  it('stores the App sealed, sends the browser to its installation, and connects it', async () => {
    const started = await start();
    expect((await browse(`${GITHUB_APP_MANIFEST_FORM_PATH}?state=${started.state}`)).status).toBe(
      200,
    );
    const code = createOnGitHub(started);
    const callback = await browse(
      `${GITHUB_APP_CALLBACK_PATH}?code=${code}&state=${started.state}`,
    );
    expect(callback.status).toBe(303);
    const app = fake.apps.at(-1);
    if (app === undefined) throw new Error('no App created');
    expect(app.manifest).toEqual(started.manifest);
    expect(callback.location).toBe(`${fake.origin}/apps/${app.slug}/installations/new`);

    const connection = SourceControlConnectionSchema.parse(
      await api.json('GET', sourceControlConnectionPath(started.connectionId)),
    );
    expect(connection).toMatchObject({
      id: started.connectionId,
      provider: 'github',
      vcs: 'git',
      source: 'settings',
      displayName: app.name,
      baseUrl: fake.origin,
      apiUrl: fake.url,
      status: 'action_required',
      statusReason: 'install_required',
      limitations: [],
      details: { provider: 'github', appId: app.id, slug: app.slug, installations: [] },
    });
    expect(connection.capabilities).toContain('webhooks');
    // The secrets are sealed: none of them is in Postgres in clear.
    const sealed = await db
      .selectFrom('source_control_secrets')
      .select(['name', 'sealed'])
      .where('connection_id', '=', started.connectionId)
      .orderBy('name')
      .execute();
    expect(sealed.map((row) => row.name)).toEqual([
      'client_secret',
      'private_key',
      'webhook_secret',
    ]);
    const keyLine = app.privateKeyPem.split('\n')[1] ?? '';
    for (const row of sealed) {
      expect(row.sealed.includes(Buffer.from(keyLine))).toBe(false);
      expect(row.sealed.includes(Buffer.from(app.clientSecret))).toBe(false);
    }
    // A reload or a replay of the callback: the code is never exchanged twice.
    const replay = await browse(`${GITHUB_APP_CALLBACK_PATH}?code=${code}&state=${started.state}`);
    expect(settingsQuery(replay.location)).toEqual({
      connection: started.connectionId,
      error: 'state_used',
    });
    expect(fake.requestsTo('POST', /^\/app-manifests\//)).toHaveLength(1);

    // The admin installs it on one repository; GitHub calls the setup URL.
    fake.addInstallation({ appId: app.id, account: 'acme', repositories: [widgets] });
    const setup = await browse(
      `${gitHubAppSetupPath(started.connectionId)}?installation_id=1&setup_action=install`,
    );
    expect(settingsQuery(setup.location)).toEqual({
      connection: started.connectionId,
      outcome: 'installed',
    });
    const installed = SourceControlConnectionSchema.parse(
      await api.json('GET', sourceControlConnectionPath(started.connectionId)),
    );
    expect(installed).toMatchObject({ status: 'connected', statusReason: null });
    // Both steps are in the audit log, without a secret of the App.
    const audited = await db
      .selectFrom('audit_events')
      .select(['action', 'outcome', 'actor_kind', 'metadata'])
      .where('target_id', '=', started.connectionId)
      .orderBy('id')
      .execute();
    expect(audited).toMatchObject([
      {
        action: 'source_control.connection_create',
        outcome: 'success',
        actor_kind: 'user',
        metadata: { provider: 'github', result: 'created', app: app.name, appId: app.id },
      },
      {
        action: 'source_control.connection_create',
        outcome: 'failure',
        metadata: { result: 'state_used' },
      },
      {
        action: 'source_control.connection_install',
        outcome: 'success',
        metadata: { provider: 'github', result: 'installed' },
      },
    ]);
    expect(JSON.stringify(audited)).not.toContain(app.clientSecret);
    expect(JSON.stringify(audited)).not.toContain(keyLine);
    expect(GitHubConnectionDetailsSchema.parse(installed.details).installations).toMatchObject([
      { account: { login: 'acme', type: 'organization' }, repositorySelection: 'selected' },
    ]);

    // It serves its repository.
    const registry = server.app.get(SourceControlRegistry);
    const url = `https://${new URL(fake.origin).host}/acme/widgets`;
    const grant = await grantTestRepository(api, started.connectionId, 'acme/widgets');
    const ranking = async () =>
      (await registry.forRepository(url, grant.organizationId)).map((serving) => [
        serving.provider.connectionId,
        serving.coverage,
      ]);
    expect(await ranking()).toEqual([[started.connectionId, 'repository']]);
    const read = await registry.useRepository(url, grant.organizationId, (serving) =>
      Promise.resolve(serving.canonical),
    );
    expect(read).toMatchObject({ owner: 'acme', name: 'widgets', id: String(widgets.id) });
    const installation = fake.installations.find((candidate) => candidate.appId === app.id);
    expect(fake.tokens.at(-1)?.installationId).toBe(installation?.id);

    // The App of the environment was imported when the server started: a
    // stored connection like this one, and the older of the two, so it
    // comes first once it is granted the same repository.
    await grantTestRepository(api, ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID, 'acme/widgets');
    expect(await ranking()).toEqual([
      [ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID, 'repository'],
      [started.connectionId, 'repository'],
    ]);
  });

  it('falls back to the next connection when GitHub says the App is not installed', async () => {
    const { id, app } = await connectApp();
    fake.addInstallation({
      appId: app.id,
      account: 'acme',
      repositorySelection: 'all',
      repositories: [widgets, gadgets],
    });
    await server.app.get(SourceControlService).check(id);
    // The App imported from the environment is the older connection: it is
    // asked first. Its selection changed on GitHub since its last check.
    const older = fake.installations.find(
      (candidate) => candidate.appId === fake.appId && candidate.account === 'acme',
    );
    if (older === undefined) throw new Error('no installation of the first App');
    older.repositoryIds.delete(gadgets.id);
    try {
      const registry = server.app.get(SourceControlRegistry);
      const url = `https://${new URL(fake.origin).host}/acme/gadgets`;
      const grant = await grantTestRepository(api, id, 'acme/gadgets');
      await grantTestRepository(api, ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID, 'acme/gadgets');
      expect(
        (await registry.forRepository(url, grant.organizationId))[0]?.provider.connectionId,
      ).toBe(ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID);
      const lookups = fake.requestsTo('GET', /^\/repos\/acme\/gadgets\/installation$/).length;
      const read = await registry.useRepository(url, grant.organizationId, (serving) =>
        Promise.resolve({
          connection: serving.provider.connectionId,
          repository: serving.canonical,
        }),
      );
      expect(read).toMatchObject({ connection: id, repository: { name: 'gadgets' } });
      // The older App was asked first, and refused.
      expect(fake.requestsTo('GET', /^\/repos\/acme\/gadgets\/installation$/).length).toBe(
        lookups + 2,
      );
    } finally {
      older.repositoryIds.add(gadgets.id);
    }
  });

  it('answers the failures of the callback with the settings page', async () => {
    // A code GitHub refuses (expired or used): the state is used up.
    const refused = await start();
    const first = await browse(`${GITHUB_APP_CALLBACK_PATH}?code=nope&state=${refused.state}`);
    expect(settingsQuery(first.location)).toEqual({
      connection: refused.connectionId,
      error: 'conversion_failed',
    });

    // GitHub fails.
    const failing = await start();
    const code = createOnGitHub(failing);
    fake.failNext({ path: /^\/app-manifests\//, status: 502 });
    const failed = await browse(`${GITHUB_APP_CALLBACK_PATH}?code=${code}&state=${failing.state}`);
    expect(settingsQuery(failed.location)).toEqual({
      connection: failing.connectionId,
      error: 'host_unavailable',
    });

    // Another login, or none: the state stays for the admin.
    const pending = await start();
    const pendingCode = createOnGitHub(pending);
    const path = `${GITHUB_APP_CALLBACK_PATH}?code=${pendingCode}&state=${pending.state}`;
    expect(settingsQuery((await browse(path, null)).location)).toEqual({
      connection: pending.connectionId,
      error: 'admin_required',
    });
    expect(settingsQuery((await browse(path, other)).location)).toMatchObject({
      error: 'admin_required',
    });
    expect((await browse(path)).location).toMatch(/\/installations\/new$/);

    expect(settingsQuery((await browse(`${GITHUB_APP_CALLBACK_PATH}?code=x`)).location)).toEqual({
      error: 'state_invalid',
    });

    // Each refusal of a known flow is in the audit log; a state naming none is not.
    const audited = await db
      .selectFrom('audit_events')
      .select(['target_id', 'outcome', 'actor_kind', 'metadata'])
      .where('action', '=', 'source_control.connection_create')
      .where('target_id', 'in', [refused.connectionId, failing.connectionId, pending.connectionId])
      .orderBy('id')
      .execute();
    expect(
      audited.map((row) => [row.target_id, row.outcome, row.actor_kind, row.metadata.result]),
    ).toEqual([
      [refused.connectionId, 'failure', 'user', 'conversion_failed'],
      [failing.connectionId, 'failure', 'user', 'host_unavailable'],
      // The second refusal (another account, same address) is coalesced: the
      // state stays usable, so anyone could repeat it.
      [pending.connectionId, 'denied', 'anonymous', 'admin_required'],
      [pending.connectionId, 'success', 'user', 'created'],
    ]);
  });

  it('keeps the connection limit when callbacks complete flows started below it', async () => {
    const started = await start();
    const code = createOnGitHub(started);
    // Meanwhile the server reached its limit (another flow, another provider).
    // Counted as the server counts: the App imported from the environment
    // is not in the limit.
    const active = await countActiveConnections(db);
    const fillers = Array.from({ length: MAX_SOURCE_CONTROL_CONNECTIONS - active }, () =>
      randomUUID(),
    );
    for (const id of fillers) {
      await db
        .insertInto('source_control_connections')
        .values({
          id,
          provider: 'github',
          vcs: 'git',
          base_url: 'https://filler.example.com',
          display_name: 'filler',
          status: 'action_required',
          status_reason: 'install_required',
          details: JSON.stringify({}),
          capabilities: JSON.stringify([]),
          limitations: JSON.stringify([]),
          reach: JSON.stringify([]),
        })
        .execute();
    }
    try {
      const callback = await browse(
        `${GITHUB_APP_CALLBACK_PATH}?code=${code}&state=${started.state}`,
      );
      expect(settingsQuery(callback.location)).toEqual({
        connection: started.connectionId,
        error: 'internal',
      });
      expect(
        await db
          .selectFrom('source_control_connections')
          .select('id')
          .where('id', '=', started.connectionId)
          .execute(),
      ).toEqual([]);
    } finally {
      await db.deleteFrom('source_control_connections').where('id', 'in', fillers).execute();
    }
  });

  it('records a pending installation request, and reads nothing without a login', async () => {
    const { id } = await connectApp();
    const requested = await browse(`${gitHubAppSetupPath(id)}?setup_action=request`);
    expect(settingsQuery(requested.location)).toEqual({
      connection: id,
      outcome: 'install_requested',
    });
    expect(
      SourceControlConnectionSchema.parse(await api.json('GET', sourceControlConnectionPath(id))),
    ).toMatchObject({ status: 'action_required', statusReason: 'install_requested' });

    // A setup callback after which GitHub reports no installation, then one
    // whose check fails: neither is recorded as installed.
    await browse(`${gitHubAppSetupPath(id)}?installation_id=1&setup_action=install`);
    fake.failNext({ path: /^\/app\/installations$/, status: 502 });
    await browse(`${gitHubAppSetupPath(id)}?installation_id=1&setup_action=install`);
    const installs = await db
      .selectFrom('audit_events')
      .select(['outcome', 'metadata'])
      .where('action', '=', 'source_control.connection_install')
      .where('target_id', '=', id)
      .orderBy('id')
      .execute();
    // The reason recorded is the one the check stored on the connection; the
    // second failure, with the same reason from the same address, is
    // coalesced with the first (a refusal anyone can repeat).
    const stored = SourceControlConnectionSchema.parse(
      await api.json('GET', sourceControlConnectionPath(id)),
    );
    expect(stored).toMatchObject({ status: 'action_required', statusReason: 'install_requested' });
    expect(installs.map((row) => [row.outcome, row.metadata.result])).toEqual([
      ['success', 'install_requested'],
      ['failure', 'install_requested'],
    ]);

    // A request whose check fails at GitHub is not a pending request.
    fake.failNext({ path: /^\/app\/installations$/, status: 502, times: 5 });
    await browse(`${gitHubAppSetupPath(id)}?setup_action=request`);
    fake.clearFaults();
    const failed = await db
      .selectFrom('audit_events')
      .select(['outcome', 'metadata'])
      .where('action', '=', 'source_control.connection_install')
      .where('target_id', '=', id)
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();
    expect([failed.outcome, failed.metadata.result]).toEqual(['failure', 'host_unavailable']);

    const reads = fake.requestsTo('GET', /^\/app\/installations$/).length;
    const anonymous = await browse(`${gitHubAppSetupPath(id)}?installation_id=42`, null);
    expect(settingsQuery(anonymous.location)).toEqual({ connection: id, error: 'admin_required' });
    // The setup URL is public and the connection id is known to project
    // owners: a repeated refusal is recorded once a minute per address.
    await browse(`${gitHubAppSetupPath(id)}?installation_id=43`, null);
    // The same connection spelled in capitals is the same connection.
    await browse(`${gitHubAppSetupPath(id.toUpperCase())}?installation_id=44`, null);
    const denied = await db
      .selectFrom('audit_events')
      .select('target_id')
      .where('action', '=', 'source_control.connection_install')
      .where('outcome', '=', 'denied')
      .where(sql<boolean>`lower(target_id) = ${id}`)
      .execute();
    expect(denied).toEqual([{ target_id: id }]);
    expect(fake.requestsTo('GET', /^\/app\/installations$/)).toHaveLength(reads);
    // An unknown connection: the settings page, nothing more.
    expect(settingsQuery((await browse(gitHubAppSetupPath(randomUUID()))).location)).toEqual({});
  });
});

describe("webhooks of a connection's App", () => {
  async function deliver(
    id: string,
    secret: string,
    event: string,
    body: unknown,
  ): Promise<Response> {
    const text = JSON.stringify(body);
    // A malformed id is sent as it is: the path helper would refuse it.
    const path = id === 'not-an-id' ? '/api/webhooks/github/not-an-id' : gitHubAppWebhookPath(id);
    return fetch(`${server.url}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': event,
        'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(text).digest('hex')}`,
      },
      body: text,
    });
  }

  it('accepts deliveries signed with its own secret, and checks it on installation events', async () => {
    const { id, app } = await connectApp();
    const secret = app.webhookSecret ?? '';
    expect(secret).not.toBe('');
    const accepted = await deliver(id, secret, 'pull_request', {
      number: 1,
      repository: { name: 'widgets', owner: { login: 'acme' } },
    });
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ accepted: true, sessions: 0 });

    expect((await deliver(id, 'another-secret-of-length', 'push', {})).status).toBe(401);
    expect((await deliver(randomUUID(), secret, 'push', {})).status).toBe(404);
    expect((await deliver('not-an-id', secret, 'push', {})).status).toBe(404);

    const installation = await deliver(id, secret, 'installation', { action: 'created' });
    expect(installation.status).toBe(202);
    const jobs = await sql<{ data: { connectionId?: string } }>`
      select data from pgboss.job where name = 'source_control.check'
    `.execute(db);
    expect(jobs.rows.map((row) => row.data.connectionId)).toContain(id);
  });

  it('answers 501 for a connection without a webhook secret', async () => {
    const { id } = await connectApp();
    await db
      .deleteFrom('source_control_secrets')
      .where('connection_id', '=', id)
      .where('name', '=', 'webhook_secret')
      .execute();
    expect((await deliver(id, 'whatever-secret-value', 'push', {})).status).toBe(501);
  });
});
