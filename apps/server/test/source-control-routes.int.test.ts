// The generic source control routes on the real server, against the fake
// GitHub: who may call them, the options, the environment's App as a
// read-only connection and its check, and the removal of a connection with
// its cleanup once its sandbox tokens can no longer be used.
import { randomBytes, randomUUID } from 'node:crypto';
import {
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  GitHubConnectionDetailsSchema,
  MeSchema,
  SourceControlApiErrorSchema,
  SourceControlConnectionListSchema,
  SourceControlConnectionSchema,
  SourceControlOptionsSchema,
  sourceControlCheckPath,
  sourceControlConnectionPath,
  SOURCE_CONTROL_CONNECTIONS_PATH,
  SOURCE_CONTROL_OPTIONS_PATH,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { DATABASE, type Db } from '../src/db/database.js';
import type { RunningServer } from '../src/server.js';
import { SourceControlSecrets } from '../src/source-control/source-control-secrets.js';
import { SourceControlService } from '../src/source-control/source-control.service.js';
import { FakeGitHub } from './fake-github.js';
import {
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
} from './harness.js';

const WEB = 'https://github.example';
const WEBHOOK_SECRET = 'synthetic-webhook-secret-routes';

let fake: FakeGitHub;
let database: { url: string; drop: () => Promise<void> };
let server: RunningServer;
let api: ApiClient;
let other: ApiClient;
let db: Db;
let overrides: Record<string, string>;

/** Stores a connection row with a secret, as a provider's flow would. */
async function storeConnection(): Promise<string> {
  const id = randomUUID();
  await db
    .insertInto('source_control_connections')
    .values({
      id,
      provider: 'github',
      vcs: 'git',
      base_url: 'https://ghe.example.com',
      display_name: 'Stored App',
      status: 'action_required',
      status_reason: 'install_required',
      details: JSON.stringify({
        appId: '777',
        slug: 'stored-app',
        name: 'Stored App',
        owner: 'acme',
        htmlUrl: 'https://ghe.example.com/apps/stored-app',
        installUrl: 'https://ghe.example.com/apps/stored-app/installations/new',
        installations: [],
      }),
      capabilities: JSON.stringify(['repository_fetch']),
      limitations: JSON.stringify([]),
      reach: JSON.stringify([]),
    })
    .execute();
  await server.app.get(SourceControlSecrets).put(db, id, 'private_key', `key-${randomUUID()}`);
  return id;
}

beforeAll(async () => {
  fake = await FakeGitHub.start({ webOrigin: WEB });
  const acme = fake.addInstallation({ account: 'acme', repositorySelection: 'selected' });
  fake.addRepository({ owner: 'acme', name: 'widgets' });
  fake.addInstallation({ account: 'octocat', accountType: 'User', repositorySelection: 'all' });
  database = await createTestDatabase();
  overrides = {
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
    ORCH_GITHUB_APP_ID: fake.appId,
    ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem.trim().replaceAll('\n', '\\n'),
    ORCH_GITHUB_API_URL: fake.url,
    ORCH_GITHUB_HOST: 'github.example',
    ORCH_GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
  };
  server = await startTestServer(testConfig(database.url, overrides), new StubSandboxProvider());
  db = server.app.get<Db>(DATABASE);
  api = new ApiClient(server.url);
  await api.login();
  await db
    .insertInto('users')
    .values({
      id: randomUUID(),
      email: 'second@example.com',
      password_hash: await hashPassword('test-second-password'),
    })
    .execute();
  other = new ApiClient(server.url);
  expect((await other.login('second@example.com', 'test-second-password')).status).toBe(200);
  expect(acme.repositoryIds.size).toBe(1);
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await fake.close();
});

describe('who manages connections', () => {
  it('says which account is the admin: the first one', async () => {
    expect(MeSchema.parse(await api.json('GET', '/api/auth/me'))).toMatchObject({ admin: true });
    expect(MeSchema.parse(await other.json('GET', '/api/auth/me'))).toMatchObject({
      admin: false,
    });
  });

  it('refuses every route to another account with admin_required', async () => {
    const id = ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID;
    for (const [method, path] of [
      ['GET', SOURCE_CONTROL_OPTIONS_PATH],
      ['GET', SOURCE_CONTROL_CONNECTIONS_PATH],
      ['GET', sourceControlConnectionPath(id)],
      ['POST', sourceControlCheckPath(id)],
      ['DELETE', sourceControlConnectionPath(id)],
    ] as const) {
      const response = await other.request(method, path);
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(SourceControlApiErrorSchema.parse(await response.json())).toMatchObject({
        code: 'admin_required',
      });
    }
    // Without a login at all: the usual 401.
    expect(
      (await new ApiClient(server.url).request('GET', SOURCE_CONTROL_CONNECTIONS_PATH)).status,
    ).toBe(401);
  });
});

describe('options', () => {
  it('describes the server origin, encryption and the providers it can connect', async () => {
    const response = await api.request('GET', SOURCE_CONTROL_OPTIONS_PATH);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const options = SourceControlOptionsSchema.parse(await response.json());
    expect(options).toMatchObject({
      publicOrigin: server.url,
      encryptionAvailable: true,
      // GitHub cannot deliver to plain http.
      github: { webhooks: false },
      gitlab: {
        redirectUri: `${server.url}/api/source-control/gitlab/callback`,
        scopes: ['api'],
        externalBotScopes: ['api', 'admin_mode'],
      },
    });
    expect(options.providers.map((provider) => provider.provider)).toContain('github');
    expect(options.providers.find((provider) => provider.provider === 'github')).toMatchObject({
      connectMethod: 'app_manifest',
      defaultBaseUrl: 'https://github.com',
      vcs: 'git',
    });
  });
});

describe("the environment's App", () => {
  it('is listed read-only, with what it declares', async () => {
    const list = SourceControlConnectionListSchema.parse(
      await api.json('GET', SOURCE_CONTROL_CONNECTIONS_PATH),
    );
    const environment = list.find((item) => item.id === ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID);
    expect(environment).toMatchObject({
      provider: 'github',
      vcs: 'git',
      source: 'environment',
      repositoryHost: 'github.example',
      apiUrl: fake.url,
      status: 'connected',
      statusReason: null,
      limitations: [],
      details: { provider: 'github', appId: fake.appId, installations: [] },
    });
    expect(environment?.capabilities).toContain('webhooks');
    expect(environment?.capabilities).toContain('repository_push');

    const response = await api.request(
      'DELETE',
      sourceControlConnectionPath(ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID),
    );
    expect(response.status).toBe(409);
    expect(SourceControlApiErrorSchema.parse(await response.json())).toMatchObject({
      code: 'environment_managed',
    });
  });

  it('is checked on demand: its installations and the repositories they select', async () => {
    const checked = SourceControlConnectionSchema.parse(
      await api.json('POST', sourceControlCheckPath(ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID)),
    );
    expect(checked).toMatchObject({
      status: 'connected',
      details: {
        provider: 'github',
        slug: `app-${fake.appId}`,
        htmlUrl: `${WEB}/apps/app-${fake.appId}`,
        installUrl: `${WEB}/apps/app-${fake.appId}/installations/new`,
      },
    });
    expect(checked.checkedAt).not.toBeNull();
    const details = GitHubConnectionDetailsSchema.parse(checked.details);
    expect(
      details.installations.map((installation) => [
        installation.account.login,
        installation.account.type,
        installation.repositorySelection,
      ]),
    ).toEqual([
      ['acme', 'organization', 'selected'],
      ['octocat', 'user', 'all'],
    ]);
    // The selected repositories were listed with a token of their own, limited to metadata.
    expect(fake.requestsTo('GET', /^\/installation\/repositories$/)).toHaveLength(1);
    const listing = fake.tokens.at(-1);
    expect(listing?.permissions).toEqual({ metadata: 'read' });
  });

  it('reports a key GitHub refuses as credentials_rejected', async () => {
    const app = fake.app(fake.appId);
    if (app === undefined) throw new Error('no app');
    app.active = false;
    try {
      const checked = SourceControlConnectionSchema.parse(
        await api.json('POST', sourceControlCheckPath(ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID)),
      );
      expect(checked).toMatchObject({ status: 'error', statusReason: 'credentials_rejected' });
      // The last good details stay.
      expect(GitHubConnectionDetailsSchema.parse(checked.details).installations).toHaveLength(2);
    } finally {
      app.active = true;
    }
  });

  it('reads the latest environment App check on a second server', async () => {
    const second = await startTestServer(
      testConfig(database.url, overrides),
      new StubSandboxProvider(),
    );
    try {
      const client = new ApiClient(second.url);
      expect((await client.login()).status).toBe(200);
      const id = ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID;
      const observed = SourceControlConnectionSchema.parse(
        await api.json('POST', sourceControlCheckPath(id)),
      );
      expect(observed.checkedAt).not.toBeNull();
      expect(observed.status).toBe('connected');
      const relayed = await client.json('GET', sourceControlConnectionPath(id));
      expect(relayed).toMatchObject({
        checkedAt: observed.checkedAt,
        status: observed.status,
        details: observed.details,
      });
    } finally {
      await second.close();
    }
  });
});

describe('removing a connection', () => {
  it('answers 404 for a connection that does not exist', async () => {
    for (const id of [randomUUID(), 'not-an-id']) {
      const response = await api.request('DELETE', `${SOURCE_CONTROL_CONNECTIONS_PATH}/${id}`);
      expect(response.status).toBe(404);
      expect(SourceControlApiErrorSchema.parse(await response.json())).toMatchObject({
        code: 'not_found',
      });
      expect((await api.request('GET', `${SOURCE_CONTROL_CONNECTIONS_PATH}/${id}`)).status).toBe(
        404,
      );
    }
  });

  it('takes it out of use at once, and deletes it once its tokens expired', async () => {
    const id = await storeConnection();
    SourceControlConnectionSchema.parse(await api.json('GET', sourceControlConnectionPath(id)));
    // A sandbox token it issued, valid for another half hour.
    const issuance = randomUUID();
    const session = randomUUID();
    await db
      .insertInto('git_credential_issuances')
      .values({
        id: issuance,
        request_id: randomUUID(),
        session_id: session,
        sandbox_id: randomUUID(),
        owner_id: randomUUID(),
        project_id: null,
        git_host: 'github',
        repository: 'acme/widgets',
        operation: 'push',
        access: 'write',
        fresh: false,
        outcome: 'issued',
        error_code: null,
        token_expires_at: sql<Date>`now() + interval '30 minutes'`,
        completed_at: sql<Date>`now()`,
        connection_id: id,
      })
      .execute();

    expect((await api.request('DELETE', sourceControlConnectionPath(id))).status).toBe(204);
    expect((await api.request('GET', sourceControlConnectionPath(id))).status).toBe(404);
    const listed = SourceControlConnectionListSchema.parse(
      await api.json('GET', SOURCE_CONTROL_CONNECTIONS_PATH),
    );
    expect(listed.map((item) => item.id)).not.toContain(id);
    expect((await api.request('DELETE', sourceControlConnectionPath(id))).status).toBe(404);

    // Its key stays while the token may still be used.
    const service = server.app.get(SourceControlService);
    await service.runCleanup({ connectionId: id });
    expect(
      await db
        .selectFrom('source_control_secrets')
        .select('name')
        .where('connection_id', '=', id)
        .execute(),
    ).toEqual([{ name: 'private_key' }]);

    await db
      .updateTable('git_credential_issuances')
      .set({ token_expires_at: sql<Date>`now() - interval '1 second'` })
      .where('id', '=', issuance)
      .execute();
    await service.runCleanup({ stage: 'scan' });
    expect(
      await db.selectFrom('source_control_connections').select('id').where('id', '=', id).execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom('source_control_secrets')
        .select('name')
        .where('connection_id', '=', id)
        .execute(),
    ).toEqual([]);
  });
});
