// The one-time import of the GitHub App of the server's environment
// (ORCH_GITHUB_*) into a stored source control connection with sealed
// secrets. The connection keeps its id, its grants and its webhook address,
// with the variables or without them; without an encryption key (or with an
// API address a stored connection cannot use) nothing is imported and the
// variables keep working. No secret is ever logged or stored in clear.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  GITHUB_APP_MANIFEST_PATH,
  GitCredentialErrorSchema,
  GitCredentialResponseSchema,
  GitHubConnectionDetailsSchema,
  MAX_SOURCE_CONTROL_CONNECTIONS,
  type Me,
  type Project,
  runnerGitCredentialPath,
  type SessionDetail,
  SourceControlApiErrorSchema,
  SourceControlConnectionListSchema,
  SourceControlConnectionSchema,
  sourceControlCheckPath,
  sourceControlConnectionPath,
  SOURCE_CONTROL_CONNECTIONS_PATH,
} from '@app/protocol';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createGitHostProvider } from '../src/git-host/create-git-host-provider.js';
import { GitHubSourceControlKit } from '../src/github/github-source-control-kit.js';
import { ENVIRONMENT_GITHUB_APP_AREA } from '../src/source-control/environment-connection.js';
import {
  GITHUB_APP_IMPORT_LOCK_TIMEOUT_MS,
  importEnvironmentGitHubApp,
} from '../src/source-control/environment-github-app.js';
import {
  countActiveConnections,
  SOURCE_CONTROL_CONNECTIONS_LOCK,
} from '../src/source-control/source-control-limits.js';
import { SourceControlRegistry } from '../src/source-control/source-control-registry.js';
import { SourceControlSecrets } from '../src/source-control/source-control-secrets.js';
import { FakeGitHub } from './fake-github.js';
import { createTestDatabase, waitFor, waitForSandboxStart } from './harness.js';
import { databaseHolds, RecordingLogger } from './import-fixtures.js';
import { grantTestRepository } from './repository-grant-fixtures.js';
import {
  createSession,
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

const ID = ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID;
const KEY = randomBytes(32).toString('base64');
// Dummy values: real credentials are never used in tests.
const WEBHOOK_SECRET = `synthetic-webhook-secret-${randomBytes(8).toString('hex')}`;
const OTHER_SECRET = `synthetic-other-secret-${randomBytes(8).toString('hex')}`;
const DOMAIN_WIDGETS_URL = 'https://github.example/acme/widgets.git';

let fake: FakeGitHub;
let host: string;
/** A line of the private key's body: what a leak would show. */
let keyLine: string;

beforeAll(async () => {
  // As a GitHub Enterprise Server: the API under /api/v3 of the host.
  fake = await FakeGitHub.start({ basePath: '/api/v3' });
  fake.addInstallation({ account: 'acme', repositorySelection: 'all' });
  fake.addRepository({ owner: 'acme', name: 'widgets' });
  host = new URL(fake.origin).host;
  keyLine = fake.privateKeyPem.trim().split('\n')[2] ?? '';
  expect(keyLine.length).toBeGreaterThan(20);
});

afterAll(async () => {
  await fake.close();
});

/** The variables of the environment's App. */
const variables = (overrides: Record<string, string> = {}): Record<string, string> => ({
  ORCH_GITHUB_APP_ID: fake.appId,
  ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem.trim().replaceAll('\n', '\\n'),
  ORCH_GITHUB_API_URL: fake.url,
  ORCH_GITHUB_HOST: host,
  ORCH_GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
  ...overrides,
});

type Started = SettingsTestServer & { logger: RecordingLogger };
const servers: SettingsTestServer[] = [];

/** Starts a server; the last one of a test drops the database. */
async function start(
  env: Record<string, string>,
  previous?: SettingsTestServer,
  database: SettingsTestServer['database'] | undefined = previous?.database,
): Promise<Started> {
  const logger = new RecordingLogger('error');
  if (previous !== undefined) {
    servers.splice(servers.indexOf(previous), 1);
    await stopSettingsServer(previous, true);
  }
  const test = await startSettingsServer(env, {
    logger,
    ...(database === undefined ? {} : { database }),
  });
  servers.push(test);
  return Object.assign(test, { logger });
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const test of servers.splice(0)) await stopSettingsServer(test);
});

const listed = async (test: SettingsTestServer) =>
  SourceControlConnectionListSchema.parse(
    await test.api.json('GET', SOURCE_CONTROL_CONNECTIONS_PATH),
  ).find(({ id }) => id === ID);

const stored = (test: SettingsTestServer) =>
  test.db
    .selectFrom('source_control_connections')
    .select(['provider', 'base_url', 'created_by', 'removed_at'])
    .where('id', '=', ID)
    .executeTakeFirst();

const imported = async (test: SettingsTestServer) =>
  (
    await sql<{ area: string }>`
      select area from installation_settings_imports where area = ${ENVIRONMENT_GITHUB_APP_AREA}
    `.execute(test.db)
  ).rows.length === 1;

const told = (test: Started, start: string) =>
  test.logger.lines.filter(({ message }) => message.startsWith(start));

/** Asks GitHub about the connection, as the page's button does. */
const check = async (test: SettingsTestServer) =>
  SourceControlConnectionSchema.parse(await test.api.json('POST', sourceControlCheckPath(ID)));

/**
 * Sends a delivery to the address the environment's App was given.
 *
 * @param test - The server.
 * @param secret - What signs the delivery; null sends no signature.
 * @param tamper - Changes the body after it was signed.
 * @returns The answer.
 */
function deliver(
  test: SettingsTestServer,
  secret: string | null,
  tamper = false,
): Promise<Response> {
  const text = JSON.stringify({ zen: 'Keep it logically awesome.' });
  return fetch(`${test.server.url}/api/webhooks/github`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'ping',
      'x-github-delivery': randomBytes(8).toString('hex'),
      ...(secret === null
        ? {}
        : {
            'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(text).digest('hex')}`,
          }),
    },
    body: tamper ? text.replace('awesome', 'tampered') : text,
  });
}

/** Checks that only a delivery signed with the App's secret is accepted. */
async function expectStrictSignatures(test: SettingsTestServer): Promise<void> {
  expect((await deliver(test, WEBHOOK_SECRET)).status).toBe(202);
  // Another secret, no signature, and a body changed after signing.
  expect((await deliver(test, OTHER_SECRET)).status).toBe(401);
  expect((await deliver(test, null)).status).toBe(401);
  expect((await deliver(test, WEBHOOK_SECRET, true)).status).toBe(401);
}

/** Asks for a git credential as the runner of a session's sandbox does. */
async function credential(test: SettingsTestServer, session: SessionDetail) {
  const response = await fetch(`${test.server.url}${runnerGitCredentialPath(session.id)}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${test.provider.tokenOf(session.sandboxId ?? '')}`,
    },
    body: JSON.stringify({
      requestId: randomUUID(),
      operation: 'push',
      repoUrl: DOMAIN_WIDGETS_URL,
    }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** The repository the App reaches, read through the connection that serves it. */
async function widgetsThrough(test: SettingsTestServer) {
  const organization = (await test.api.json<Me>('GET', '/api/auth/me')).currentOrganization?.id;
  const registry = test.server.app.get(SourceControlRegistry);
  return registry.useRepository(`https://${host}/acme/widgets`, organization ?? null, (serving) =>
    Promise.resolve({ connection: serving.provider.connectionId, name: serving.canonical.name }),
  );
}

describe('with an encryption key', () => {
  const env = () => ({ ...variables(), ORCH_ENVIRONMENT_KEY: KEY });

  it('imports the App once as a stored connection with sealed secrets', async () => {
    const test = await start(env());
    expect(await stored(test)).toEqual({
      provider: 'github',
      base_url: `http://${host}`,
      created_by: null,
      removed_at: null,
    });
    expect(await imported(test)).toBe(true);
    const secrets = await test.db
      .selectFrom('source_control_secrets')
      .select('name')
      .where('connection_id', '=', ID)
      .orderBy('name')
      .execute();
    expect(secrets.map(({ name }) => name)).toEqual(['private_key', 'webhook_secret']);
    // Sealed: neither secret is anywhere in the database in clear.
    expect(await databaseHolds(test.db, WEBHOOK_SECRET)).toBe(false);
    expect(await databaseHolds(test.db, keyLine)).toBe(false);

    // A connection like any other from then on, with what the variables said.
    const connection = await listed(test);
    expect(connection).toMatchObject({
      provider: 'github',
      source: 'settings',
      repositoryHost: host,
      apiUrl: fake.url,
      details: { provider: 'github', appId: fake.appId },
    });
    expect(connection?.capabilities).toContain('webhooks');

    // Said once, without a secret.
    const lines = told(test, 'the GitHub App of the environment was imported');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.level).toBe('warn');
    expect(lines[0]?.message).toContain('ORCH_GITHUB_*');
    // The selector must go with them: alone, it stops the server at start.
    expect(lines[0]?.message).toContain('ORCH_GIT_HOST=github');
    const everything = JSON.stringify(test.logger.lines);
    expect(everything).not.toContain(WEBHOOK_SECRET);
    expect(everything).not.toContain(keyLine);
    const audits = await test.db
      .selectFrom('audit_events')
      .select(['actor_kind', 'target_id', 'metadata'])
      .where('action', '=', 'source_control.connection_create')
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_kind: 'system', target_id: ID });
    expect(JSON.stringify(audits)).not.toContain(WEBHOOK_SECRET);
  });

  it('keeps its grants, its checks and its webhook address once the variables are removed', async () => {
    // Before the upgrade: the variables alone, and a grant on their connection.
    let test = await start(variables());
    await grantTestRepository(test.api, ID, 'acme/widgets');
    expect(await widgetsThrough(test)).toEqual({ connection: ID, name: 'widgets' });

    // The upgrade imports it; then the operator removes the variables.
    test = await start(env(), test);
    expect(await imported(test)).toBe(true);
    test = await start({ ORCH_ENVIRONMENT_KEY: KEY }, test);
    expect(told(test, 'the GitHub App of the environment')).toEqual([]);

    expect(await listed(test)).toMatchObject({ source: 'settings', repositoryHost: host });
    // The grant made on the variables' connection still covers the repository.
    expect(await widgetsThrough(test)).toEqual({ connection: ID, name: 'widgets' });
    const checked = await check(test);
    expect(checked).toMatchObject({ status: 'connected', statusReason: null });
    expect(
      GitHubConnectionDetailsSchema.parse(checked.details).installations.map(
        ({ account }) => account.login,
      ),
    ).toEqual(['acme']);
    // GitHub still delivers to the address the App was created with.
    expect((await deliver(test, WEBHOOK_SECRET)).status).toBe(202);
    expect((await deliver(test, OTHER_SECRET)).status).toBe(401);
  });

  it('verifies deliveries as strictly before the import, after it, and once the variables are gone', async () => {
    // Before: the secret of the variables (no encryption key yet, so no import).
    let test = await start(variables());
    expect(await imported(test)).toBe(false);
    await expectStrictSignatures(test);
    // After the import: the stored secret, with the variables still set.
    test = await start(env(), test);
    expect(await imported(test)).toBe(true);
    await expectStrictSignatures(test);
    // And with the variables removed.
    test = await start({ ORCH_ENVIRONMENT_KEY: KEY }, test);
    await expectStrictSignatures(test);
  });

  it('hands no token of the imported connection once it is removed, even with the variables set', async () => {
    // A project's repository URL names a domain, and the fake GitHub listens
    // on a loopback address: the variables name the domain, and the client
    // of the connection is the same client aimed at the fake (as
    // git-credentials.int.test.ts does). Its periodic check would ask the
    // domain itself, so it is left out here.
    const domain = {
      ...variables({
        ORCH_GITHUB_HOST: 'github.example',
        ORCH_GITHUB_API_URL: 'https://github.example/api/v3',
      }),
      ORCH_ENVIRONMENT_KEY: KEY,
    };
    const client = createGitHostProvider(
      {
        provider: 'github',
        github: {
          appId: fake.appId,
          privateKey: fake.privateKeyPem,
          apiUrl: fake.url,
          host: 'github.example',
          webhookSecret: null,
        },
      },
      new RecordingLogger('error'),
    );
    vi.spyOn(GitHubSourceControlKit.prototype, 'check').mockResolvedValue();
    const build = vi
      .spyOn(GitHubSourceControlKit.prototype, 'build')
      .mockImplementation(() => Promise.resolve(client));

    let test = await start(domain);
    expect(await stored(test)).toMatchObject({ base_url: 'https://github.example' });
    await grantTestRepository(test.api, ID, 'acme/widgets');
    const project = await test.api.json<Project>('POST', '/api/projects', {
      name: 'Widgets',
      repoUrl: DOMAIN_WIDGETS_URL,
      defaultBranch: 'main',
    });
    const worker = async (name: string) => {
      const session = await createSession(test.api, { name, projectId: project.id });
      await waitForSandboxStart(test.api, session.id);
      return session;
    };
    const first = await worker('before the removal');
    const issued = await credential(test, first);
    expect(issued.status).toBe(200);
    const token = GitCredentialResponseSchema.parse(issued.body).token;
    // Served by the imported connection, not by the variables' client.
    expect(build).toHaveBeenCalled();
    expect(build.mock.calls.every(([record]) => record.source === 'settings')).toBe(true);

    // A token is being issued while the administrator removes the connection.
    const asked = fake.requestsTo('POST', /\/access_tokens$/).length;
    fake.failNext({ method: 'POST', path: /\/access_tokens$/, delayMs: 800 });
    const pending = credential(test, first);
    await waitFor(
      () => (fake.requestsTo('POST', /\/access_tokens$/).length > asked ? true : undefined),
      'the token request',
    );
    expect((await test.api.request('DELETE', sourceControlConnectionPath(ID))).status).toBe(204);
    const late = await pending;
    expect(late.status).toBe(501);
    expect(GitCredentialErrorSchema.parse(late.body).code).toBe('not_configured');
    expect(late.body).not.toHaveProperty('token');
    // The token handed out before is revoked with the connection.
    await waitFor(async () => {
      const response = await fetch(`${fake.url}/repos/acme/widgets`, {
        headers: { authorization: `Bearer ${token}` },
      });
      await response.arrayBuffer();
      return response.status === 401 ? true : undefined;
    }, 'the revocation of the token issued before the removal');

    // Later requests get nothing, on this server and on one started again
    // with the variables still in its environment.
    expect((await credential(test, first)).status).toBe(501);
    test = await start(domain, test);
    const second = await worker('after the restart');
    const refused = await credential(test, second);
    expect(refused.status).toBe(501);
    expect(GitCredentialErrorSchema.parse(refused.body).code).toBe('not_configured');
  });

  it('does not count the imported App in the limit of connections, as before the import', async () => {
    const test = await start(env());
    expect(await imported(test)).toBe(true);
    expect(await countActiveConnections(test.db)).toBe(0);
    const add = (count: number) =>
      test.db
        .insertInto('source_control_connections')
        .values(
          Array.from({ length: count }, (_, index) => ({
            id: randomUUID(),
            provider: 'github',
            vcs: 'git',
            base_url: `https://ghe-${index.toString()}-${randomBytes(3).toString('hex')}.example.com`,
            display_name: `Stored ${index.toString()}`,
            status: 'connected' as const,
            details: JSON.stringify({ appId: String(1000 + index) }),
            capabilities: JSON.stringify(['repository_fetch']),
            limitations: JSON.stringify([]),
            reach: JSON.stringify([]),
          })),
        )
        .execute();
    const startApp = () =>
      test.api.request('POST', GITHUB_APP_MANIFEST_PATH, { baseUrl: 'https://ghe.example.com' });
    // One below the limit, beside the imported App: one more can be connected.
    await add(MAX_SOURCE_CONTROL_CONNECTIONS - 1);
    expect(await countActiveConnections(test.db)).toBe(MAX_SOURCE_CONTROL_CONNECTIONS - 1);
    expect((await startApp()).status).toBe(201);
    // At the limit: refused, as for any installation.
    await add(1);
    const refused = await startApp();
    expect(refused.status).toBe(409);
    expect(SourceControlApiErrorSchema.parse(await refused.json()).code).toBe('limit_reached');
  });

  it('starts on the variables when the import cannot take its lock, and imports at the next start', async () => {
    // Another session keeps the lock every registration of a connection takes.
    const database = await createTestDatabase();
    const holder = new pg.Client({ connectionString: database.url });
    await holder.connect();
    let test: Started | undefined;
    try {
      await holder.query('begin');
      await holder.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
        SOURCE_CONTROL_CONNECTIONS_LOCK,
      ]);
      const before = Date.now();
      test = await start(env(), undefined, database);
      // The start did not wait for the lock beyond the import's own timeout.
      expect(Date.now() - before).toBeLessThan(GITHUB_APP_IMPORT_LOCK_TIMEOUT_MS + 20_000);
      expect(await imported(test)).toBe(false);
      expect(told(test, 'the GitHub App of the environment could not be imported')).toHaveLength(1);
      expect(await listed(test)).toMatchObject({ source: 'environment', repositoryHost: host });
      await expectStrictSignatures(test);
    } finally {
      await holder.query('rollback').catch(() => undefined);
      await holder.end();
    }
    test = await start(env(), test);
    expect(await imported(test)).toBe(true);
    expect(await listed(test)).toMatchObject({ source: 'settings', repositoryHost: host });
  }, 60_000);

  it('gives up in time when the table of import markers is locked, and imports once it is free', async () => {
    // Before the upgrade: the variables alone, nothing imported.
    let test = await start(variables());
    const holder = new pg.Client({ connectionString: test.database.url });
    await holder.connect();
    try {
      // As a maintenance transaction would: no read of the markers gets through.
      await holder.query('begin');
      await holder.query('lock table installation_settings_imports in access exclusive mode');
      const before = Date.now();
      // Every statement of the import, its first read of the marker included,
      // runs under its own timeouts: it fails instead of waiting.
      await expect(
        importEnvironmentGitHubApp({
          db: test.db,
          config: test.config,
          logger: test.logger,
          secrets: test.server.app.get(SourceControlSecrets),
          environmentRecord: () => Promise.resolve(null),
          lockTimeoutMs: 300,
          statementTimeoutMs: 2000,
        }),
      ).rejects.toThrow(/lock timeout|statement timeout/);
      expect(Date.now() - before).toBeLessThan(5000);
    } finally {
      await holder.query('rollback').catch(() => undefined);
      await holder.end();
    }
    // Nothing was written, and the variables keep serving the connection.
    expect(await imported(test)).toBe(false);
    expect(await stored(test)).toBeUndefined();
    expect(await listed(test)).toMatchObject({ source: 'environment', repositoryHost: host });
    await expectStrictSignatures(test);
    test = await start(env(), test);
    expect(await imported(test)).toBe(true);
    expect(await listed(test)).toMatchObject({ source: 'settings', repositoryHost: host });
  }, 60_000);

  it('ignores variables that change after the import, and says so', async () => {
    let test = await start(env());
    test = await start(
      {
        ...variables({ ORCH_GITHUB_APP_ID: '999999', ORCH_GITHUB_WEBHOOK_SECRET: OTHER_SECRET }),
        ORCH_ENVIRONMENT_KEY: KEY,
      },
      test,
    );
    const lines = told(test, 'the GitHub App of the environment is ignored');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.level).toBe('warn');
    expect(JSON.stringify(test.logger.lines)).not.toContain(OTHER_SECRET);

    expect((await listed(test))?.details).toMatchObject({ appId: fake.appId });
    expect((await check(test)).status).toBe('connected');
    expect((await deliver(test, WEBHOOK_SECRET)).status).toBe(202);
    expect((await deliver(test, OTHER_SECRET)).status).toBe(401);
    expect(await databaseHolds(test.db, OTHER_SECRET)).toBe(false);
  });

  it('does not bring the App back after an administrator removed its connection', async () => {
    let test = await start(env());
    await grantTestRepository(test.api, ID, 'acme/widgets');
    const removed = await test.api.request('DELETE', sourceControlConnectionPath(ID));
    expect(removed.status).toBe(204);
    expect(await listed(test)).toBeUndefined();
    expect(await widgetsThrough(test).catch(() => null)).toBeNull();

    // The variables are still in the secrets file: they must not count any more.
    test = await start(env(), test);
    expect(await listed(test)).toBeUndefined();
    expect(await test.server.app.get(SourceControlRegistry).hasConnections()).toBe(false);
    expect((await deliver(test, WEBHOOK_SECRET)).status).toBe(501);
    expect(await widgetsThrough(test).catch(() => null)).toBeNull();
  });
});

describe('when the App cannot be imported', () => {
  it('without an encryption key: keeps the variables working and says what is missing', async () => {
    const test = await start(variables());
    expect(await stored(test)).toBeUndefined();
    expect(await imported(test)).toBe(false);
    expect(await listed(test)).toMatchObject({ source: 'environment', repositoryHost: host });
    expect((await check(test)).status).toBe('connected');
    await expectStrictSignatures(test);
    const refused = await test.api.request('DELETE', sourceControlConnectionPath(ID));
    expect(refused.status).toBe(409);
    expect(SourceControlApiErrorSchema.parse(await refused.json()).code).toBe(
      'environment_managed',
    );
    const lines = told(test, 'the GitHub App of the environment was not imported');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.fields).toContain('ORCH_ENVIRONMENT_KEY');
  });

  it('with an API address no stored connection uses: keeps the variables working and says so', async () => {
    // The API is not the one of that host: a stored connection could not reach it.
    const test = await start({
      ...variables({ ORCH_GITHUB_HOST: 'github.example' }),
      ORCH_ENVIRONMENT_KEY: KEY,
    });
    expect(await stored(test)).toBeUndefined();
    expect(await imported(test)).toBe(false);
    expect(await listed(test)).toMatchObject({
      source: 'environment',
      repositoryHost: 'github.example',
      apiUrl: fake.url,
    });
    expect((await check(test)).status).toBe('connected');
    const lines = told(test, 'the GitHub App of the environment was not imported');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.message).toContain('ORCH_GITHUB_API_URL');
  });

  it('without the variables: imports nothing and says nothing', async () => {
    const test = await start({ ORCH_ENVIRONMENT_KEY: KEY });
    expect(await stored(test)).toBeUndefined();
    expect(await imported(test)).toBe(false);
    expect(told(test, 'the GitHub App of the environment')).toEqual([]);
  });
});
