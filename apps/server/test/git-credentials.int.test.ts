import { grantTestRepository } from './repository-grant-fixtures.js';
// Git credentials for sandboxes: `POST /api/runner/sessions/:id/git-credential`
// in the real server, against the fake GitHub. What is checked here is what
// keeps a credential where it belongs: who may ask, for which repository,
// with which access, how often, and that the token exists nowhere but in the
// answer.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  type CreatedInvitation,
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  type EventBody,
  EventsPageSchema,
  GIT_CREDENTIAL_FRESH_INTERVAL_MS,
  GitCredentialErrorSchema,
  GitCredentialResponseSchema,
  type GitCredentialResponse,
  type Me,
  type Project,
  type ProjectRepository,
  runnerGitCredentialPath,
  type SessionDetail,
  WorkspaceFileSchema,
} from '@app/protocol';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  GIT_CREDENTIAL_RATE_LIMIT,
  GIT_CREDENTIAL_RATE_WINDOW_MS,
} from '../src/git-credentials/git-credentials.service.js';
import { secrets } from '../src/common/secrets.js';
import { readEnvironmentKeys } from '../src/environment/environment-cipher.js';
import { GIT_HOST_PROVIDER, type GitHostProvider } from '../src/git-host/git-host-provider.js';
import { GitHubSourceControlKit } from '../src/github/github-source-control-kit.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import type { RunningServer } from '../src/server.js';
import { SourceControlService } from '../src/source-control/source-control.service.js';
import { SourceControlSecrets } from '../src/source-control/source-control-secrets.js';
import { FakeGitHub, type FakeRepository } from './fake-github.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
} from './harness.js';
import { READY } from './settings-harness.js';

const WIDGETS_URL = 'https://github.example/acme/widgets.git';
const GADGETS_URL = 'https://github.example/acme/gadgets.git';

/**
 * Waits for a session's sandbox to start, like the harness's
 * `waitForSandboxStart`, with three times its patience: this file starts
 * some twenty sandboxes on one server, and on a loaded machine the last of
 * them have taken longer than ten seconds.
 */
async function sandboxStarted(api: ApiClient, sessionId: string): Promise<void> {
  await waitFor(
    async () => {
      const session = await api.json<SessionDetail>('GET', `/api/sessions/${sessionId}`);
      const status = session.sandbox?.status;
      return status === 'starting' || status === 'running' ? true : undefined;
    },
    'committed sandbox start',
    30_000,
  );
}

/** What the route answered. */
interface Answer {
  status: number;
  cacheControl: string | null;
  body: Record<string, unknown>;
}

/** A session with what a runner of its sandbox presents. */
interface Attached {
  session: SessionDetail;
  sandboxId: string;
  /** The runner token of the session's sandbox. */
  runnerToken: string;
}

/** Calls the route as a runner would. */
async function ask(
  serverUrl: string,
  runnerToken: string | null,
  sessionId: string,
  request: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const response = await fetch(`${serverUrl}${runnerGitCredentialPath(sessionId)}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(runnerToken === null ? {} : { authorization: `Bearer ${runnerToken}` }),
      ...headers,
    },
    body: JSON.stringify({ requestId: randomUUID(), ...request }),
  });
  const text = await response.text();
  return {
    status: response.status,
    cacheControl: response.headers.get('cache-control'),
    body: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>,
  };
}

/** Every row of every table, as text: what Postgres holds. */
async function databaseText(url: string): Promise<string> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const tables = await client.query<{ schema: string; name: string }>(
      `select table_schema as schema, table_name as name
       from information_schema.tables
       where table_type = 'BASE TABLE'
         and table_schema not in ('pg_catalog', 'information_schema')`,
    );
    const parts: string[] = [];
    for (const { schema, name } of tables.rows) {
      const rows = await client.query<{ row: string }>(
        `select row_to_json(t)::text as row from "${schema}"."${name}" t`,
      );
      parts.push(...rows.rows.map((entry) => entry.row));
    }
    return parts.join('\n');
  } finally {
    await client.end();
  }
}

/** Runs one statement on the test database. */
async function query<R extends pg.QueryResultRow>(
  url: string,
  text: string,
  values: unknown[] = [],
): Promise<R[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<R>(text, values)).rows;
  } finally {
    await client.end();
  }
}

describe('git credentials on a server without a git host', () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: RunningServer;
  let sandboxes: StubSandboxProvider;
  let config: ReturnType<typeof testConfig>;
  let api: ApiClient;

  beforeAll(async () => {
    database = await createTestDatabase();
    config = testConfig(database.url);
    sandboxes = new StubSandboxProvider();
    server = await startTestServer(config, sandboxes);
    api = new ApiClient(server.url);
    await api.login();
  });

  afterAll(async () => {
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
  });

  it('answers "not configured", and the session works as before', async () => {
    const session = await api.json<SessionDetail>('POST', '/api/sessions', {
      name: 'public repository',
      repoUrl: WIDGETS_URL,
    });
    const sandboxId = session.sandboxId ?? '';
    await sandboxStarted(api, session.id);
    const runnerToken = sandboxes.tokenOf(sandboxId);

    const requestId = randomUUID();
    const answer = await ask(server.url, runnerToken, session.id, {
      requestId,
      operation: 'fetch',
      repoUrl: WIDGETS_URL,
    });
    expect(answer.status).toBe(501);
    expect(answer.cacheControl).toBe('no-store');
    expect(GitCredentialErrorSchema.parse(answer.body)).toMatchObject({
      statusCode: 501,
      code: 'not_configured',
      requestId,
      retryAt: null,
    });
    // Nothing was asked of any host, so nothing is recorded.
    expect(await query(database.url, 'select id from git_credential_issuances')).toEqual([]);

    // A project-less session cannot use any connection.
    const other = await ask(server.url, runnerToken, session.id, {
      operation: 'fetch',
      repoUrl: GADGETS_URL,
    });
    expect(other.body).toMatchObject({ statusCode: 501, code: 'not_configured' });
    expect((await ask(server.url, 'not-a-runner-token', session.id, {})).status).toBe(401);

    // The runner attaches and clones its public repository without a credential, as today.
    const runner = new FakeRunner(server.url, sandboxId, runnerToken);
    await runner.connect();
    const attach = await runner.nextCommand('session.attach');
    expect(attach).toMatchObject({ sessionId: session.id, repoUrl: WIDGETS_URL });
    await runner.emit(session.id, 2, [
      {
        type: 'session.ready',
        payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
      },
    ]);
    await runner.close();
    expect((await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`)).status).toBe(
      'ready',
    );
  });
});

describe('git credentials on a server with a GitHub App', () => {
  let fake: FakeGitHub;
  let widgets: FakeRepository;
  let gadgets: FakeRepository;
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: RunningServer;
  let sandboxes: StubSandboxProvider;
  let config: ReturnType<typeof testConfig>;
  let api: ApiClient;
  let project: Project;
  const written: string[] = [];

  /** Creates a session and waits until its runner token is committed. */
  async function attached(body: Record<string, unknown>, owner = api): Promise<Attached> {
    const session = await owner.json<SessionDetail>('POST', '/api/sessions', body);
    const sandboxId = session.sandboxId ?? '';
    await sandboxStarted(owner, session.id);
    return { session, sandboxId, runnerToken: sandboxes.tokenOf(sandboxId) };
  }

  /** A worker of the project: it has a branch, so it may push. */
  function worker(name: string): Promise<Attached> {
    return attached({ name, projectId: project.id });
  }

  function credential(
    from: Attached,
    request: Record<string, unknown> = {},
    runnerToken: string | null = from.runnerToken,
  ): Promise<Answer> {
    return ask(server.url, runnerToken, from.session.id, {
      operation: 'push',
      repoUrl: WIDGETS_URL,
      ...request,
    });
  }

  /** Uses a token against the host, as git in a sandbox would. */
  async function use(
    token: unknown,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<number> {
    const response = await fetch(`${fake.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${String(token)}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    await response.arrayBuffer();
    return response.status;
  }

  function issuances(sessionId: string): Promise<Record<string, unknown>[]> {
    return query(
      database.url,
      'select * from git_credential_issuances where session_id = $1 order by created_at, id',
      [sessionId],
    );
  }

  async function expectRevoked(issued: GitCredentialResponse, reason: string): Promise<void> {
    const row = await waitFor(async () => {
      const [entry] = await query<{
        id: string;
        revocation_reason: string;
        revocation_settled_at: Date | null;
      }>(
        database.url,
        'select id, revocation_reason, revocation_settled_at from git_credential_issuances where request_id = $1',
        [issued.requestId],
      );
      return entry?.revocation_settled_at == null ? undefined : entry;
    }, 'GitHub token revocation');
    expect(row.revocation_reason).toBe(reason);
    expect(
      fake
        .requestsTo('DELETE', /\/installation\/token$/)
        .some((call) => call.token === issued.token && call.status === 204),
    ).toBe(true);
    expect(await use(issued.token, 'GET', '/repos/acme/widgets')).toBe(401);
    expect(
      await query(
        database.url,
        'select issuance_id from git_credential_revocation_secrets where issuance_id = $1',
        [row.id],
      ),
    ).toEqual([]);
  }

  async function addMember(): Promise<{ member: Me; client: ApiClient }> {
    const invitation = await api.json<CreatedInvitation>(
      'POST',
      `/api/organizations/${project.organizationId ?? ''}/invitations`,
      { email: `${randomUUID()}@example.test`, role: 'member' },
    );
    const client = new ApiClient(server.url);
    const password = 'github-lifecycle-fixture-password';
    const member = await client.json<Me>('POST', '/api/invitations/register', {
      token: invitation.token,
      password,
    });
    expect((await client.login(invitation.email, password)).status).toBe(200);
    return { member, client };
  }

  beforeAll(async () => {
    fake = await FakeGitHub.start({ webOrigin: 'https://github.example' });
    fake.addInstallation({ account: 'acme' });
    widgets = fake.addRepository({ owner: 'acme', name: 'widgets' });
    gadgets = fake.addRepository({ owner: 'acme', name: 'gadgets' });
    // A repository of the host the App is not installed on.
    fake.addRepository({ owner: 'elsewhere', name: 'things' });

    // Everything the server logs from its start, at the most verbose level.
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    database = await createTestDatabase();
    config = testConfig(database.url, {
      ORCH_LOG_LEVEL: 'debug',
      ORCH_GITHUB_APP_ID: fake.appId,
      ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem.trim().replaceAll('\n', '\\n'),
      ORCH_GITHUB_API_URL: fake.url,
      ORCH_GITHUB_HOST: 'github.example',
      ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
      ORCH_SANDBOX_IDLE_STOP_MINUTES: '1',
    });
    sandboxes = new StubSandboxProvider();
    server = await startTestServer(config, sandboxes);
    api = new ApiClient(server.url);
    await api.login();
    await grantTestRepository(api);
    project = await api.json<Project>('POST', '/api/projects', {
      name: 'Widgets',
      repoUrl: WIDGETS_URL,
      defaultBranch: 'main',
    });
  });

  afterAll(async () => {
    await server.close();
    vi.restoreAllMocks();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
    await fake.close();
  });

  it('binds secondary Git and CLI credentials to the snapshot id and connection', async () => {
    const connectionId = randomUUID();
    await query(
      database.url,
      `insert into source_control_connections
         (id, provider, vcs, base_url, display_name, status, details, capabilities, limitations, reach)
       values ($1, 'github', 'git', 'https://github.example', 'Pinned checkout', 'connected', $2,
         '["repository_fetch", "repository_push"]', '[]', '[{"account": "acme", "repositories": ["gadgets"]}]')`,
      [connectionId, JSON.stringify({ appId: fake.appId })],
    );
    const environment = server.app.get<GitHostProvider>(GIT_HOST_PROVIDER);
    const build = vi
      .spyOn(server.app.get(GitHubSourceControlKit), 'build')
      .mockResolvedValue(environment);
    try {
      await grantTestRepository(api, connectionId, 'acme/gadgets');
      const selected = await api.json<Project>('POST', '/api/projects', {
        name: 'Two credential scopes',
        repositories: [
          {
            repoUrl: WIDGETS_URL,
            primary: true,
            connectionId: ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
          },
          { repoUrl: GADGETS_URL, primary: false, connectionId },
        ],
      });
      const plain = await api.json<ProjectRepository>(
        'POST',
        `/api/projects/${selected.id}/repositories`,
        {
          repoUrl: GADGETS_URL,
          defaultBranch: 'main',
          folderName: 'plain',
        },
      );
      const repositories = await api.json<ProjectRepository[]>(
        'GET',
        `/api/projects/${selected.id}/repositories`,
      );
      const from = await attached({ name: 'Both repositories', projectId: selected.id });
      const runner = new FakeRunner(server.url, from.sandboxId, from.runnerToken);
      await runner.connect([], ['git.repositories', 'git.branches']);
      try {
        expect((await runner.nextCommand('session.attach')).repositories).toEqual(repositories);
        const [primary, secondary] = repositories;
        const first = await credential(from, { repositoryId: primary!.id });
        const second = await credential(from, {
          repoUrl: GADGETS_URL,
          repositoryId: secondary!.id,
        });
        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(fake.tokens.find(({ token }) => token === first.body.token)?.repositoryIds).toEqual([
          widgets.id,
        ]);
        expect(fake.tokens.find(({ token }) => token === second.body.token)?.repositoryIds).toEqual(
          [gadgets.id],
        );
        expect((await issuances(from.session.id)).map((row) => row.connection_id)).toEqual([
          ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
          connectionId,
        ]);
        expect(
          (await credential(from, { repoUrl: GADGETS_URL, repositoryId: primary!.id })).body,
        ).toMatchObject({ code: 'repository_mismatch' });
        expect((await credential(from, { repoUrl: GADGETS_URL })).body).toMatchObject({
          code: 'repository_mismatch',
        });
        expect(
          (await credential(from, { repoUrl: GADGETS_URL, repositoryId: plain.id })).body,
        ).toMatchObject({
          code: 'not_configured',
          reason: 'connection_missing',
        });
        const cli = await credential(from, {
          repoUrl: GADGETS_URL,
          repositoryId: secondary!.id,
          operation: 'fetch',
          cli: 'github',
        });
        expect(cli.status).toBe(200);
        expect(fake.tokens.find(({ token }) => token === cli.body.token)).toMatchObject({
          repositoryIds: [gadgets.id],
          permissions: { contents: 'read', pull_requests: 'read' },
        });
        expect(
          (await api.request('DELETE', `/api/source-control/connections/${connectionId}`)).status,
        ).toBe(204);
        expect(
          (await credential(from, { repoUrl: GADGETS_URL, repositoryId: secondary!.id })).body,
        ).toMatchObject({ code: 'not_configured' });
      } finally {
        await runner.close();
      }
    } finally {
      build.mockRestore();
    }
  });

  it('issues a worker a write credential for its repository, and for nothing else', async () => {
    const from = await worker('push the fix');
    const branch = `${project.branchPrefix}/push-the-fix/root`;
    expect(from.session.branch).toBe(branch);
    const requestId = randomUUID();
    const before = Date.now();
    const answer = await credential(from, { requestId });
    expect(answer.status).toBe(200);
    expect(answer.cacheControl).toBe('no-store');
    const issued = GitCredentialResponseSchema.parse(answer.body);
    expect(Object.keys(answer.body).sort()).toEqual([
      'expiresAt',
      'requestId',
      'token',
      'username',
    ]);
    expect(issued).toMatchObject({ requestId, username: 'x-access-token' });

    // Scope and permission, as the host recorded them: this repository, its
    // content, and nothing on pull requests, workflows or settings.
    const onHost = fake.tokens.find((token) => token.token === issued.token);
    expect(onHost).toMatchObject({
      repositoryIds: [widgets.id],
      permissions: { contents: 'write', metadata: 'read' },
    });
    expect(Object.keys(onHost?.permissions ?? {}).sort()).toEqual(['contents', 'metadata']);

    // The expiry is the host's, passed along: about an hour.
    expect(Date.parse(issued.expiresAt)).toBe(Math.floor((onHost?.expiresAt ?? 0) / 1000) * 1000);
    expect(Date.parse(issued.expiresAt) - before).toBeGreaterThan(59 * 60_000);
    expect(Date.parse(issued.expiresAt) - before).toBeLessThanOrEqual(60 * 60_000 + 1000);
    expect(
      await query(
        database.url,
        'select token_sha256 from git_credential_issuances where request_id = $1',
        [requestId],
      ),
    ).toEqual([{ token_sha256: createHash('sha256').update(issued.token).digest('hex') }]);

    // What a sandbox can do with it.
    fake.addBranch(widgets, branch);
    expect(await use(issued.token, 'GET', '/repos/acme/widgets/git/ref/heads/main')).toBe(200);
    expect(await use(issued.token, 'GET', '/repos/acme/gadgets')).toBe(404);
    expect(await use(issued.token, 'GET', '/repos/acme/gadgets/git/ref/heads/main')).toBe(404);
    const pull = { title: 'A change', head: branch, base: 'main' };
    expect(await use(issued.token, 'POST', '/repos/acme/widgets/pulls', pull)).toBe(403);
    expect(await use(issued.token, 'GET', '/repos/acme/widgets/pulls')).toBe(403);
    expect(widgets.pulls).toHaveLength(0);
    expect(gadgets.pulls).toHaveLength(0);
  });

  it('refuses to mint a GitHub token when revocation encryption is unavailable', async () => {
    const from = await worker('missing encryption key');
    const requests = fake.requestsTo('POST', /\/access_tokens$/).length;
    const storage = vi
      .spyOn(server.app.get(SourceControlSecrets), 'available', 'get')
      .mockReturnValue(false);
    try {
      const answer = await credential(from);
      expect(answer.status).toBe(501);
      expect(answer.body).toMatchObject({ code: 'not_configured' });
      expect(fake.requestsTo('POST', /\/access_tokens$/)).toHaveLength(requests);
    } finally {
      storage.mockRestore();
    }
  });

  it('issues read access to fetch, and write access only to a worker with a branch', async () => {
    const from = await worker('read and write');
    const fetched = await credential(from, { operation: 'fetch' });
    expect(fetched.status).toBe(200);
    expect(fake.tokens.find((token) => token.token === fetched.body.token)).toMatchObject({
      repositoryIds: [widgets.id],
      permissions: { contents: 'read', metadata: 'read' },
    });

    // A reviewer and an orchestrator read; they never write.
    for (const role of ['reviewer', 'orchestrator']) {
      const other = await attached({ name: `a ${role}`, projectId: project.id, role });
      expect(other.session.branch).toBeNull();
      const read = await credential(other, { operation: 'fetch' });
      expect(read.status).toBe(200);
      expect(
        fake.tokens.find((token) => token.token === read.body.token)?.permissions,
      ).toMatchObject({ contents: 'read' });
      const issuedBefore = fake.tokens.length;
      const write = await credential(other, { operation: 'push' });
      expect(GitCredentialErrorSchema.parse(write.body)).toMatchObject({
        statusCode: 403,
        code: 'forbidden',
      });
      expect(write.body).not.toHaveProperty('token');
      expect(fake.tokens).toHaveLength(issuedBefore);
    }

    // A worker without a project has no branch and cannot use instance credentials.
    const loose = await attached({ name: 'no project', repoUrl: WIDGETS_URL });
    expect((await credential(loose, { operation: 'fetch' })).body).toMatchObject({
      code: 'not_configured',
    });
    expect((await credential(loose, { operation: 'push' })).body).toMatchObject({
      code: 'not_configured',
    });
  });

  it('uses the existing session repository after the project promotes a new primary', async () => {
    const multiRepositoryProject = await api.json<Project>('POST', '/api/projects', {
      name: 'Promotion credential scope',
      repositories: [
        { repoUrl: WIDGETS_URL, primary: true, defaultBranch: 'main' },
        { repoUrl: GADGETS_URL, primary: false, defaultBranch: 'main' },
      ],
    });
    const from = await attached({ name: 'Before promotion', projectId: multiRepositoryProject.id });
    const path = `/api/projects/${multiRepositoryProject.id}/repositories`;
    const repositories = await api.json<ProjectRepository[]>('GET', path);
    const secondary = repositories.find((repository) => repository.repoUrl === GADGETS_URL);
    if (secondary === undefined) throw new Error('Expected the secondary checkout');
    await api.json('PATCH', `${path}/${secondary.id}`, { primary: true });
    expect(
      await api.json<Project>('GET', `/api/projects/${multiRepositoryProject.id}`),
    ).toMatchObject({
      repoUrl: GADGETS_URL,
    });

    for (const operation of ['fetch', 'push']) {
      const original = await credential(from, { operation, repoUrl: WIDGETS_URL });
      expect(original.status).toBe(200);
      const issued = GitCredentialResponseSchema.parse(original.body);
      expect(fake.tokens.find((token) => token.token === issued.token)).toMatchObject({
        repositoryIds: [widgets.id],
      });
      const promoted = await credential(from, { operation, repoUrl: GADGETS_URL });
      expect(GitCredentialErrorSchema.parse(promoted.body)).toMatchObject({
        statusCode: 403,
        code: 'repository_mismatch',
      });
    }
  });

  it('refuses a credential for another repository, whatever names it', async () => {
    const from = await worker('other repositories');
    const issuedBefore = fake.tokens.length;
    const mismatches = [
      // Another repository of the same installation.
      GADGETS_URL,
      // The same owner and name on another host: git would send the token there.
      'https://evil.example/acme/widgets.git',
      'https://github.example.evil.example/acme/widgets.git',
      'https://github.example:8443/acme/widgets.git',
      // Not a repository URL the protocol accepts at all.
      'http://github.example/acme/widgets.git',
      'https://x-access-token:secret@github.example/acme/widgets.git',
      'https://127.0.0.1/acme/widgets.git',
      'ssh://git@github.example/acme/widgets.git',
      '',
    ];
    for (const repoUrl of mismatches) {
      for (const operation of ['fetch', 'push']) {
        const answer = await credential(from, { operation, repoUrl });
        expect(GitCredentialErrorSchema.parse(answer.body), repoUrl).toMatchObject({
          statusCode: 403,
          code: 'repository_mismatch',
        });
        expect(answer.cacheControl).toBe('no-store');
        expect(answer.body).not.toHaveProperty('token');
      }
    }
    // Nothing was asked of the host, and nothing is recorded as issued.
    expect(fake.tokens).toHaveLength(issuedBefore);
    expect(await issuances(from.session.id)).toEqual([]);
    expect(
      await query(
        database.url,
        "select outcome, metadata->>'code' as code from audit_events where action = 'git_credential.issue' and target_id = $1",
        [from.session.id],
      ),
    ).toEqual(
      Array.from({ length: mismatches.length * 2 }, () => ({
        outcome: 'denied',
        code: 'repository_mismatch',
      })),
    );

    // The same repository under another spelling is the session's own.
    const same = await credential(from, { repoUrl: 'https://GitHub.Example/Acme/Widgets' });
    expect(same.status).toBe(200);
    expect(fake.tokens.at(-1)).toMatchObject({ repositoryIds: [widgets.id] });
  });

  it('issues nothing for a session whose repository is not on the git host', async () => {
    // A session on another host, asking about its own repository.
    const elsewhere = await attached({
      name: 'another host',
      repoUrl: 'https://gitlab.example/acme/widgets.git',
    });
    const issuer = vi.spyOn(
      server.app.get<GitHostProvider>(GIT_HOST_PROVIDER),
      'issueRepositoryCredential',
    );
    const answer = await credential(elsewhere, {
      operation: 'fetch',
      repoUrl: 'https://gitlab.example/acme/widgets.git',
    });
    expect(GitCredentialErrorSchema.parse(answer.body)).toMatchObject({
      statusCode: 501,
      code: 'not_configured',
    });
    expect(issuer).not.toHaveBeenCalled();
    expect(await issuances(elsewhere.session.id)).toEqual([]);

    // A repository of the host the App is not installed on.
    const things = 'https://github.example/elsewhere/things.git';
    const unavailable = await api.json<Project>('POST', '/api/projects', {
      name: 'Unavailable',
      repoUrl: things,
    });
    const uninstalled = await attached({ name: 'not installed', projectId: unavailable.id });
    const refused = await credential(uninstalled, { operation: 'fetch', repoUrl: things });
    expect(GitCredentialErrorSchema.parse(refused.body)).toMatchObject({
      statusCode: 422,
      code: 'repository_unavailable',
    });
    expect(await issuances(uninstalled.session.id)).toMatchObject([
      { outcome: 'failed', error_code: 'repository_unavailable', token_expires_at: null },
    ]);
    issuer.mockRestore();
  });

  it('opens only to the runner token of the sandbox the session is attached to', async () => {
    const mine = await worker('my session');
    const theirs = await worker('their session');
    // Background repository work may mint its own App token. Spy on the
    // sandbox credential entry point to detect issuance for these requests.
    const issuer = vi.spyOn(
      server.app.get<GitHostProvider>(GIT_HOST_PROVIDER),
      'issueRepositoryCredential',
    );

    // Another sandbox's runner, an unknown session, a malformed id: one answer.
    for (const [runnerToken, sessionId] of [
      [theirs.runnerToken, mine.session.id],
      [mine.runnerToken, theirs.session.id],
      [mine.runnerToken, randomUUID()],
      [mine.runnerToken, 'not-a-session-id'],
    ] as const) {
      const answer = await fetch(`${server.url}/api/runner/sessions/${sessionId}/git-credential`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${runnerToken}`,
        },
        body: JSON.stringify({
          requestId: randomUUID(),
          operation: 'push',
          repoUrl: WIDGETS_URL,
        }),
      });
      expect(answer.status).toBe(404);
      expect(answer.headers.get('cache-control')).toBe('no-store');
      const body = GitCredentialErrorSchema.parse(await answer.json());
      expect(body).toMatchObject({
        code: 'not_found',
        message: 'No such session for this runner',
      });
    }

    // No runner token, a wrong one, or a browser's login cookie: nothing.
    const cookie = { cookie: api.cookieHeader };
    for (const answer of [
      await credential(mine, {}, null),
      await credential(mine, {}, 'not-a-runner-token'),
      await credential(mine, {}, ''),
      await ask(
        server.url,
        null,
        mine.session.id,
        { operation: 'push', repoUrl: WIDGETS_URL },
        cookie,
      ),
    ]) {
      expect(GitCredentialErrorSchema.parse(answer.body)).toMatchObject({
        statusCode: 401,
        code: 'unauthorized',
      });
      expect(answer.cacheControl).toBe('no-store');
    }
    expect(issuer).not.toHaveBeenCalled();
    expect(await issuances(mine.session.id)).toEqual([]);
    expect(await issuances(theirs.session.id)).toEqual([]);

    // A cross-site page cannot reach it either, even with a stolen runner token.
    const crossSite = await ask(
      server.url,
      mine.runnerToken,
      mine.session.id,
      { operation: 'push', repoUrl: WIDGETS_URL },
      { origin: 'https://evil.example' },
    );
    expect(crossSite.status).toBe(403);

    // A request that is not one is refused without a code: no credential.
    for (const request of [{ operation: 'merge' }, { requestId: 'nope' }, { fresh: 'yes' }]) {
      const answer = await credential(mine, request);
      expect(answer.status).toBe(400);
      expect(answer.body).not.toHaveProperty('code');
      expect(answer.cacheControl).toBe('no-store');
    }
    expect(issuer).not.toHaveBeenCalled();
    issuer.mockRestore();
  });

  it('gives every request a token of its own, never one shared between sandboxes', async () => {
    const first = await worker('first sandbox');
    const second = await worker('second sandbox');
    // Two sandboxes of the same repository, the same access, the same moment.
    const [a, b] = await Promise.all([credential(first), credential(second)]);
    const again = await credential(first);
    expect([a.status, b.status, again.status]).toEqual([200, 200, 200]);
    const tokens = [a.body.token, b.body.token, again.body.token];
    expect(new Set(tokens).size).toBe(3);
    for (const token of tokens) expect(await use(token, 'GET', '/repos/acme/widgets')).toBe(200);

    // GitHub might already have revoked one. Stopping the first sandbox
    // also revokes its other token, and clears both revocation envelopes.
    fake.revokeToken(String(a.body.token));
    await api.json('POST', `/api/sessions/${first.session.id}/stop`, undefined, [202]);
    await waitFor(async () => {
      const rows = await issuances(first.session.id);
      return rows.every((row) => row.revocation_settled_at != null) ? true : undefined;
    }, 'GitHub token revocation on stop');
    expect(await use(again.body.token, 'GET', '/repos/acme/widgets')).toBe(401);
    expect(await use(b.body.token, 'GET', '/repos/acme/widgets')).toBe(200);
    expect(
      await query(
        database.url,
        'select issuance_id from git_credential_revocation_secrets join git_credential_issuances on id = issuance_id where session_id = $1',
        [first.session.id],
      ),
    ).toEqual([]);
  });

  it('revokes a remaining GitHub credential when its session is deleted', async () => {
    const from = await worker('delete GitHub credentials');
    const issued = GitCredentialResponseSchema.parse(
      (await credential(from, { operation: 'fetch' })).body,
    );
    // Leave the token outstanding on a terminal row to exercise deletion
    // independently of the revocation that ordinarily accompanies stopping.
    await query(
      database.url,
      "update sessions set status = 'stopped', ended_at = now() where id = $1",
      [from.session.id],
    );
    await api.json('DELETE', `/api/sessions/${from.session.id}`, undefined, [204]);
    await expectRevoked(issued, 'session_deleted');
  });

  it('revokes a GitHub credential when its sandbox sleeps', async () => {
    const from = await worker('sleep GitHub credentials');
    const runner = new FakeRunner(server.url, from.sandboxId, from.runnerToken);
    try {
      await runner.connect([], ['sandbox.sleep']);
      const attach = await runner.nextCommand('session.attach');
      await runner.emit(from.session.id, attach.nextSeq, READY);
      const issued = GitCredentialResponseSchema.parse(
        (await credential(from, { operation: 'fetch' })).body,
      );
      await query(
        database.url,
        "update sessions set updated_at = now() - interval '2 minutes' where id = $1",
        [from.session.id],
      );
      await query(
        database.url,
        "update runner_commands set created_at = now() - interval '2 minutes' where sandbox_id = $1",
        [from.sandboxId],
      );
      await query(
        database.url,
        "update sandboxes set idle_activity_at = now() - interval '2 minutes' where id = $1",
        [from.sandboxId],
      );
      const monitor = server.app.get(SandboxesService);
      await monitor.monitorTick();
      const sleep = await runner.nextCommand('sandbox.sleep');
      await runner.emit(from.session.id, attach.nextSeq + READY.length, [
        { type: 'session.sleeping', payload: { commandId: sleep.commandId } },
      ]);
      await monitor.monitorTick();
      await expectRevoked(issued, 'sandbox_sleeping');
      expect((await credential(from, { operation: 'fetch' })).status).toBe(401);
    } finally {
      await runner.close();
    }
  });

  it('revokes the GitHub credential at request time and fences the old connection after acceptance', async () => {
    const { member, client } = await addMember();
    const from = await worker('handoff GitHub credentials');
    const runner = new FakeRunner(server.url, from.sandboxId, from.runnerToken);
    try {
      await runner.connect([], ['session.handoff', 'git.branches']);
      const attach = await runner.nextCommand('session.attach');
      await runner.emit(from.session.id, attach.nextSeq, READY);
      const issued = GitCredentialResponseSchema.parse((await credential(from)).body);
      const path = `/api/sessions/${from.session.id}/handoff`;
      const { handoffId } = await api.json<{ handoffId: string }>('POST', `${path}/transfer`, {
        receiverId: member.id,
      });
      await expectRevoked(issued, 'session_transferred');
      expect((await credential(from, { operation: 'fetch' })).body).toMatchObject({
        code: 'forbidden',
      });
      const pause = await runner.nextCommand('session.handoff');
      await runner.emit(from.session.id, attach.nextSeq + READY.length, [
        { type: 'session.handoff', payload: { ...pause.transition, commandId: pause.commandId } },
      ]);
      await client.json('POST', `${path}/accept`, { handoffId });
      const accept = await runner.nextCommand('session.handoff');
      await runner.emit(from.session.id, attach.nextSeq + READY.length + 1, [
        { type: 'session.handoff', payload: { ...accept.transition, commandId: accept.commandId } },
      ]);
      expect((await credential(from, { operation: 'fetch' })).body).toMatchObject({
        code: 'not_configured',
      });
    } finally {
      await runner.close();
    }
  });

  it('retries GitHub revocation on two replicas after the owner loses project access', async () => {
    const { client } = await addMember();
    const restricted = await api.json<Project>('POST', '/api/projects', {
      name: 'GitHub access until private',
      repoUrl: WIDGETS_URL,
      defaultBranch: 'main',
    });
    const from = await attached({ name: 'lose GitHub access', projectId: restricted.id }, client);
    const issued = GitCredentialResponseSchema.parse(
      (await credential(from, { operation: 'fetch' })).body,
    );
    const replica = await startTestServer(config, sandboxes);
    try {
      const deleteEndpoint = /\/installation\/token$/;
      fake.failNext({ method: 'DELETE', path: deleteEndpoint, status: 503 });
      await api.json('PATCH', `/api/projects/${restricted.id}/access`, { visibility: 'private' });
      expect((await credential(from, { operation: 'fetch' })).body).toMatchObject({
        code: 'not_found',
      });
      const retry = await waitFor(async () => {
        const [job] = await query<{ id: string }>(
          database.url,
          `select j.id from pgboss.job j join git_credential_issuances i on j.data->>'issuanceId' = i.id::text
           where j.name = 'sandbox_token.revoke' and j.state = 'retry' and i.request_id = $1`,
          [issued.requestId],
        );
        return job;
      }, 'a retry on the shared queue');
      expect(await use(issued.token, 'GET', '/repos/acme/widgets')).toBe(200);
      await query(database.url, 'update pgboss.job set start_after = now() where id = $1', [
        retry.id,
      ]);
      await expectRevoked(issued, 'project_access_lost');
      expect(
        fake
          .requestsTo('DELETE', deleteEndpoint)
          .filter((call) => call.token === issued.token)
          .map((call) => call.status),
      ).toEqual([503, 204]);
    } finally {
      await replica.close();
    }
  });

  it.each([
    { aheadMs: 8_000, operation: 'fetch' },
    { aheadMs: 4 * 60_000, operation: 'push' },
  ])(
    'caps the advertised expiry with GitHub’s clock $aheadMs ms ahead',
    async ({ aheadMs, operation }) => {
      const from = await worker(`GitHub clock skew during ${operation}`);
      const hour = 60 * 60_000;
      const before = Date.now();
      fake.advance(aheadMs);
      try {
        const answer = await credential(from, { operation });
        expect(answer.status).toBe(200);
        const issued = GitCredentialResponseSchema.parse(answer.body);
        const advertisedExpiry = new Date(issued.expiresAt);
        const hostToken = fake.tokens.find((token) => token.token === issued.token);
        const providerExpiry = new Date(Math.floor((hostToken?.expiresAt ?? 0) / 1000) * 1000);
        expect(advertisedExpiry.getTime()).toBeGreaterThanOrEqual(before + hour);
        expect(advertisedExpiry.getTime()).toBeLessThanOrEqual(Date.now() + hour);
        expect(providerExpiry.getTime()).toBeGreaterThan(advertisedExpiry.getTime());
        const [row] = await issuances(from.session.id);
        expect(row).toMatchObject({
          token_expires_at: advertisedExpiry,
          provider_expires_at: providerExpiry,
          revocation_settled_at: null,
        });
        expect(
          await query(
            database.url,
            "select start_after from pgboss.job where name = 'sandbox_token.revoke' and data->>'issuanceId' = $1",
            [row?.id],
          ),
        ).toEqual([{ start_after: providerExpiry }]);
      } finally {
        fake.advance(-aheadMs);
      }
    },
  );

  it('passes the expiry along, and issues a new credential once the old one is dead', async () => {
    const from = await worker('an hour later');
    const first = GitCredentialResponseSchema.parse((await credential(from)).body);
    expect(await use(first.token, 'GET', '/repos/acme/widgets')).toBe(200);

    // An hour passes on the host: the token is no longer accepted.
    const onHost = fake.tokens.find((token) => token.token === first.token);
    if (onHost === undefined) throw new Error('the fake did not issue this token');
    onHost.expiresAt = fake.now() - 1000;
    expect(await use(first.token, 'GET', '/repos/acme/widgets')).toBe(401);
    const issuanceId = (await issuances(from.session.id))[0]?.id;
    await query(
      database.url,
      "update git_credential_issuances set provider_expires_at = now() - interval '1 second' where id = $1",
      [issuanceId],
    );
    await query(
      database.url,
      "update pgboss.job set start_after = now() where name = 'sandbox_token.revoke' and data->>'issuanceId' = $1",
      [issuanceId],
    );
    await waitFor(async () => {
      const rows = await query(
        database.url,
        'select issuance_id from git_credential_revocation_secrets where issuance_id = $1',
        [issuanceId],
      );
      return rows.length === 0 ? true : undefined;
    }, 'the expiry job to discard the sealed credential');
    expect(
      fake
        .requestsTo('DELETE', /\/installation\/token$/)
        .some((call) => call.token === first.token),
    ).toBe(false);

    // The runner asks again: a new token, with its own expiry.
    const second = GitCredentialResponseSchema.parse((await credential(from)).body);
    expect(second.token).not.toBe(first.token);
    expect(Date.parse(second.expiresAt)).toBeGreaterThanOrEqual(Date.parse(first.expiresAt));
    expect(await use(second.token, 'GET', '/repos/acme/widgets')).toBe(200);
    expect(await use(first.token, 'GET', '/repos/acme/widgets')).toBe(401);

    // Git rejected the credential before its expiry (revoked): the runner
    // asks a fresh one, and gets a new token again.
    fake.revokeToken(second.token);
    const fresh = GitCredentialResponseSchema.parse((await credential(from, { fresh: true })).body);
    expect(fresh.token).not.toBe(second.token);
    expect(await use(fresh.token, 'GET', '/repos/acme/widgets')).toBe(200);

    // A credential that would expire within the minute is not handed out:
    // the runner would drop it at once and ask again.
    const ttl = fake.tokenTtlMs;
    fake.tokenTtlMs = 45_000;
    try {
      const short = await credential(from);
      expect(GitCredentialErrorSchema.parse(short.body)).toMatchObject({
        statusCode: 502,
        code: 'host_unavailable',
      });
      expect(short.body).not.toHaveProperty('token');
    } finally {
      fake.tokenTtlMs = ttl;
    }
    expect((await issuances(from.session.id)).map((row) => row.outcome)).toEqual([
      'issued',
      'issued',
      'issued',
      'failed',
    ]);
  });

  it('limits how many credentials a session can make the server ask', async () => {
    const greedy = await worker('greedy');
    const quiet = await worker('quiet');
    // A burst far above the limit, all at once: exactly the limit is served.
    const burst = await Promise.all(
      Array.from({ length: GIT_CREDENTIAL_RATE_LIMIT + 5 }, (_, index) =>
        credential(greedy, { operation: index % 2 === 0 ? 'push' : 'fetch' }),
      ),
    );
    const served = burst.filter((answer) => answer.status === 200);
    const limited = burst.filter((answer) => answer.status === 429);
    expect(served).toHaveLength(GIT_CREDENTIAL_RATE_LIMIT);
    expect(limited).toHaveLength(5);
    const rows = await issuances(greedy.session.id);
    expect(rows).toHaveLength(GIT_CREDENTIAL_RATE_LIMIT);
    const oldest = Math.min(...rows.map((row) => (row.created_at as Date).getTime()));
    for (const answer of limited) {
      const error = GitCredentialErrorSchema.parse(answer.body);
      expect(error).toMatchObject({ statusCode: 429, code: 'rate_limited' });
      expect(answer.body).not.toHaveProperty('token');
      // When the oldest request leaves the window.
      expect(Date.parse(error.retryAt ?? '')).toBe(oldest + GIT_CREDENTIAL_RATE_WINDOW_MS);
    }

    // A refused request costs the host nothing.
    const issuedBefore = fake.tokens.length;
    const requestsBefore = fake.requests.length;
    expect((await credential(greedy)).status).toBe(429);
    expect(fake.tokens).toHaveLength(issuedBefore);
    expect(fake.requests).toHaveLength(requestsBefore);

    // The limit is per session: another sandbox is not held back.
    expect((await credential(quiet)).status).toBe(200);

    // Once the window has passed (the rows are ten minutes older), it is served again.
    await query(
      database.url,
      `update git_credential_issuances
       set created_at = created_at - make_interval(secs => $2)
       where session_id = $1`,
      [greedy.session.id, GIT_CREDENTIAL_RATE_WINDOW_MS / 1000 + 1],
    );
    expect((await credential(greedy)).status).toBe(200);
  });

  it('issues one fresh credential per session and operation per minute', async () => {
    const from = await worker('rejected credential');
    const first = await credential(from, { fresh: true });
    expect(first.status).toBe(200);
    const [row] = await issuances(from.session.id);
    expect(row).toMatchObject({ fresh: true, operation: 'push', outcome: 'issued' });

    const issuedBefore = fake.tokens.length;
    const again = await credential(from, { fresh: true });
    const error = GitCredentialErrorSchema.parse(again.body);
    expect(error).toMatchObject({ statusCode: 429, code: 'rate_limited' });
    expect(Date.parse(error.retryAt ?? '')).toBe(
      (row?.created_at as Date).getTime() + GIT_CREDENTIAL_FRESH_INTERVAL_MS,
    );
    expect(fake.tokens).toHaveLength(issuedBefore);

    // The other operation, and a request that is not fresh, are not held back.
    expect((await credential(from, { fresh: true, operation: 'fetch' })).status).toBe(200);
    expect((await credential(from, { fresh: false })).status).toBe(200);
    expect((await credential(from, { fresh: true })).status).toBe(429);

    // A minute later it is served again.
    await query(
      database.url,
      `update git_credential_issuances
       set created_at = created_at - make_interval(secs => $2)
       where session_id = $1`,
      [from.session.id, GIT_CREDENTIAL_FRESH_INTERVAL_MS / 1000 + 1],
    );
    expect((await credential(from, { fresh: true })).status).toBe(200);
  });

  it('refuses a session that ended, and a runner whose sandbox is gone', async () => {
    const ended = await worker('ended');
    expect((await credential(ended)).status).toBe(200);
    // The session ended while its sandbox still runs (the runner is detaching it).
    await query(database.url, `update sessions set status = 'stopped' where id = $1`, [
      ended.session.id,
    ]);
    const issuedBefore = fake.tokens.length;
    for (const operation of ['fetch', 'push']) {
      const answer = await credential(ended, { operation });
      expect(GitCredentialErrorSchema.parse(answer.body)).toMatchObject({
        statusCode: 410,
        code: 'session_closed',
      });
    }
    expect(fake.tokens).toHaveLength(issuedBefore);

    // A stopped session: its sandbox is removed and moved to a new generation,
    // and its runner token opens nothing (S8).
    const stopped = await worker('stopped');
    const held = GitCredentialResponseSchema.parse((await credential(stopped)).body);
    await api.json('POST', `/api/sessions/${stopped.session.id}/stop`);
    await waitFor(async () => {
      const session = await api.json<SessionDetail>('GET', `/api/sessions/${stopped.session.id}`);
      return session.status === 'stopped' ? true : undefined;
    }, 'the session to stop');
    expect(GitCredentialErrorSchema.parse((await credential(stopped)).body)).toMatchObject({
      statusCode: 401,
      code: 'token_superseded',
    });
    expect(fake.tokens).toHaveLength(issuedBefore + 1);
    // Session end queues revocation of the GitHub token it already holds.
    await expectRevoked(held, 'session_ended');
  });

  it('records every issuance, and never the token', async () => {
    const from = await worker('audited');
    const requestId = randomUUID();
    const before = Date.now();
    const issued = GitCredentialResponseSchema.parse(
      (await credential(from, { requestId, operation: 'fetch' })).body,
    );
    await credential(from, { operation: 'push', fresh: true });
    const rows = await issuances(from.session.id);
    expect(rows).toHaveLength(2);
    // Who, when, which repository, which operation.
    expect(rows[0]).toMatchObject({
      request_id: requestId,
      session_id: from.session.id,
      sandbox_id: from.sandboxId,
      project_id: project.id,
      organization_id: project.organizationId,
      canonical_repository: 'acme/widgets',
      git_host: 'github',
      repository: 'acme/widgets',
      operation: 'fetch',
      access: 'read',
      fresh: false,
      outcome: 'issued',
      error_code: null,
    });
    const [owner] = await query<{ id: string }>(database.url, 'select id from users');
    expect(rows[0]?.owner_id).toBe(owner?.id);
    expect((rows[0]?.created_at as Date).getTime()).toBeGreaterThan(before - 5000);
    expect((rows[0]?.completed_at as Date).getTime()).toBeGreaterThan(before - 5000);
    expect((rows[0]?.token_expires_at as Date).toISOString()).toBe(issued.expiresAt);
    expect(rows[1]).toMatchObject({ operation: 'push', access: 'write', fresh: true });
    // The record has no place for a token: the provider_* columns hold the
    // provider's own id, kind, project and expiry of a token it can revoke.
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual([
      'access',
      'canonical_repository',
      'completed_at',
      'connection_id',
      'created_at',
      'deletion_requested_at',
      'error_code',
      'fresh',
      'git_host',
      'id',
      'operation',
      'organization_id',
      'outcome',
      'owner_id',
      'project_id',
      'provider_expires_at',
      'provider_project_id',
      'provider_token_id',
      'provider_token_kind',
      'repository',
      'request_id',
      'revocation_reason',
      'revocation_settled_at',
      'sandbox_id',
      'session_id',
      'token_expires_at',
      'token_sha256',
    ]);
    // Issued by the environment's App.
    expect(rows[0]?.connection_id).toBe(ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID);
    expect(rows[0]?.provider_token_id).toBeNull();
    expect(
      await query(
        database.url,
        'select api_url, key_id, octet_length(sealed) > 0 as encrypted from git_credential_revocation_secrets where issuance_id = $1',
        [rows[0]?.id],
      ),
    ).toEqual([{ api_url: fake.url, key_id: config.environmentKeys.current?.id, encrypted: true }]);
  });

  it('redacts an issued token from the events its sandbox sends', async () => {
    const from = await worker('prints its remote');
    const issued = GitCredentialResponseSchema.parse((await credential(from)).body);
    const runner = new FakeRunner(server.url, from.sandboxId, from.runnerToken);
    await runner.connect();
    await runner.nextCommand('session.attach');
    // An agent that prints the credential git was given.
    const remote = `https://x-access-token:${issued.token}@github.example/acme/widgets.git`;
    await runner.emit(from.session.id, 2, [
      { type: 'turn.started', payload: { turnId: 't1' } },
      {
        type: 'tool.call',
        payload: {
          turnId: 't1',
          toolCallId: 'call-1',
          name: 'Bash',
          title: 'git credential fill',
          kind: 'execute',
          input: { command: `git push ${remote}` },
        },
      },
      {
        type: 'tool.result',
        payload: {
          turnId: 't1',
          toolCallId: 'call-1',
          status: 'completed',
          output: `password=${issued.token}\norigin\t${remote} (push)`,
          truncated: false,
          blobKey: null,
        },
      },
    ]);
    await runner.close();
    const page = EventsPageSchema.parse(
      await api.json('GET', `/api/sessions/${from.session.id}/events`),
    );
    expect(page.events.find((event) => event.type === 'tool.result')?.payload).toMatchObject({
      output:
        'password=[redacted]\norigin\thttps://x-access-token:[redacted]@github.example/acme/widgets.git (push)',
    });
    expect(JSON.stringify(page)).not.toContain(issued.token);
  });

  it('redacts a live token it does not remember, as after a restart', async () => {
    // What a restarted server faces: tokens of the host that are still valid
    // and that this process never saw issued. In both formats GitHub issues.
    const installation = fake.installations[0];
    if (installation === undefined) throw new Error('missing installation');
    const legacy = fake.issueToken(installation, [widgets], { contents: 'write' }).token;
    fake.tokenFormat = 'stateless';
    const stateless = fake.issueToken(installation, [widgets], { contents: 'write' }).token;
    fake.tokenFormat = 'legacy';
    expect(legacy).toMatch(/^ghs_[A-Za-z0-9]{36}$/);
    expect(stateless).toMatch(/^ghs_\d+_[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(stateless.length).toBeGreaterThan(450);
    for (const token of [legacy, stateless]) {
      expect(await use(token, 'GET', '/repos/acme/widgets/git/ref/heads/main')).toBe(200);
    }

    // Its sandbox reconnects and delivers the output its runner had buffered.
    const from = await worker('reconnects after a restart');
    const runner = new FakeRunner(server.url, from.sandboxId, from.runnerToken);
    await runner.connect([], ['workspace.rpc']);
    await runner.nextCommand('session.attach');
    const remote = `https://x-access-token:${stateless}@github.example/acme/widgets.git`;
    const sent = await runner.emit(from.session.id, 2, [
      { type: 'turn.started', payload: { turnId: 't1' } },
      {
        type: 'tool.call',
        payload: {
          turnId: 't1',
          toolCallId: 'call-1',
          name: 'Bash',
          title: `git push with ${legacy}`,
          kind: 'execute',
          input: { command: `git push ${remote}`, env: { [`TOKEN_${legacy}`]: legacy } },
        },
      },
      {
        type: 'tool.result',
        payload: {
          turnId: 't1',
          toolCallId: 'call-1',
          status: 'completed',
          output: `password=${legacy}\norigin\t${remote} (push)`,
          truncated: false,
          blobKey: null,
        },
      },
    ]);
    const stored = async (): Promise<string> =>
      JSON.stringify(
        EventsPageSchema.parse(await api.json('GET', `/api/sessions/${from.session.id}/events`)),
      );
    const page = EventsPageSchema.parse(JSON.parse(await stored()));
    expect(page.events.find((event) => event.type === 'tool.result')?.payload).toMatchObject({
      output:
        'password=[redacted]\norigin\thttps://x-access-token:[redacted]@github.example/acme/widgets.git (push)',
    });
    expect(page.events.find((event) => event.type === 'tool.call')?.payload).toMatchObject({
      title: 'git push with [redacted]',
      input: {
        command: 'git push https://x-access-token:[redacted]@github.example/acme/widgets.git',
        env: { 'TOKEN_[redacted]': '[redacted]' },
      },
    });
    for (const token of [legacy, stateless]) expect(await stored()).not.toContain(token);

    // The runner resends what was not acked when the server went away: the
    // same events are still the same events, not a conflict.
    runner.send({ type: 'events', sessionId: from.session.id, events: sent });
    await runner.emit(from.session.id, 5, [{ type: 'turn.started', payload: { turnId: 't2' } }]);
    expect(runner.received.filter((message) => message.type === 'error')).toEqual([]);

    // An output too large to stay in the event: what goes to the blob store is redacted too.
    const large = `${'log line\n'.repeat(400)}password=${stateless}\n${'more\n'.repeat(100)}`;
    const [, outputSeq] = await runner.emit(from.session.id, 6, [
      {
        type: 'tool.call',
        payload: {
          turnId: 't2',
          toolCallId: 'call-2',
          name: 'Bash',
          title: 'cat build.log',
          kind: 'execute',
          input: { command: 'cat build.log' },
        },
      },
      {
        type: 'tool.result',
        payload: {
          turnId: 't2',
          toolCallId: 'call-2',
          status: 'completed',
          output: large,
          truncated: false,
          blobKey: null,
        },
      },
    ]);
    const inline = EventsPageSchema.parse(
      await api.json('GET', `/api/sessions/${from.session.id}/events?after=6`),
    ).events.find((event) => event.type === 'tool.result');
    expect(inline?.payload).toMatchObject({ truncated: true });
    const full = await api.request(
      'GET',
      `/api/sessions/${from.session.id}/events/${String(outputSeq?.seq)}/output`,
    );
    expect(full.status).toBe(200);
    const blob = await full.text();
    expect(blob).toContain('password=[redacted]\n');
    expect(blob.length).toBeGreaterThan(4000);
    expect(blob).not.toContain(stateless);

    // A file preview, which is not stored but reaches the browser: a whole
    // token, and one the preview cut in the middle.
    const preview = async (content: string, truncated: boolean): Promise<string | null> => {
      const answer = api.request(
        'GET',
        `/api/sessions/${from.session.id}/workspace/file?path=notes/remote.txt`,
      );
      const asked = await waitFor(() => {
        const index = runner.received.findIndex((message) => message.type === 'workspace.request');
        if (index === -1) return undefined;
        const [message] = runner.received.splice(index, 1);
        return message?.type === 'workspace.request' ? message : undefined;
      }, 'the workspace request');
      runner.send({
        type: 'workspace.response',
        requestId: asked.requestId,
        sessionId: asked.sessionId,
        result: {
          status: 'ok',
          response: {
            op: 'read',
            path: 'notes/remote.txt',
            size: content.length,
            kind: 'text',
            content,
            truncated,
            git: 'new',
          },
        },
      });
      const response = await answer;
      expect(response.status).toBe(200);
      return WorkspaceFileSchema.parse(await response.json()).content;
    };
    expect(await preview(`https://x-access-token:${legacy}@github.example\n`, false)).toBe(
      'https://x-access-token:[redacted]@github.example\n',
    );
    expect(await preview(`token=${stateless.slice(0, 11)}`, true)).toBe('token=[redacted]');

    // A command its runner refuses, with the token in the reason.
    const { commandId } = await api.json<{ commandId: string }>(
      'POST',
      `/api/sessions/${from.session.id}/prompts`,
      { text: 'go on' },
    );
    await waitFor(
      () =>
        runner.received.find(
          (message) => message.type === 'command' && message.command.commandId === commandId,
        ) ?? undefined,
      'the prompt command',
    );
    runner.send({
      type: 'command.reject',
      commandId,
      message: `cannot run with ${stateless}`,
    });
    const rejected = await waitFor(async () => {
      const [row] = await query<{ status: string; error: string | null }>(
        database.url,
        'select status, error from runner_commands where id = $1',
        [commandId],
      );
      return row?.status === 'rejected' ? row : undefined;
    }, 'the rejection to be stored');
    expect(rejected.error).toBe('cannot run with [redacted]');
    await runner.close();
    // The last test of this file also looks for these two in every table and log line.
  });

  it('issues the long tokens the host issues today, like the short ones', async () => {
    const from = await worker('stateless token');
    fake.tokenFormat = 'stateless';
    try {
      const answer = await credential(from);
      expect(answer.status).toBe(200);
      const issued = GitCredentialResponseSchema.parse(answer.body);
      // `ghs_<app id>_<JWT>`, about 520 characters instead of 40.
      expect(issued.token.startsWith(`ghs_${fake.appId}_`)).toBe(true);
      expect(issued.token.length).toBeGreaterThan(450);
      expect(fake.tokens.find((token) => token.token === issued.token)).toMatchObject({
        repositoryIds: [widgets.id],
        permissions: { contents: 'write', metadata: 'read' },
      });
      expect(await use(issued.token, 'GET', '/repos/acme/widgets/git/ref/heads/main')).toBe(200);
      expect(await use(issued.token, 'GET', '/repos/acme/gadgets')).toBe(404);
    } finally {
      fake.tokenFormat = 'legacy';
    }
  });

  // After every test that needs a credential: a rate limit of the host holds
  // back every later request of the App until it ends, as the client intends.
  it('answers a refused push with read access, remembers the refusal and shows it', async () => {
    // An installation that may read the content of its repositories, not write it.
    fake.addInstallation({
      account: 'readers',
      permissions: { metadata: 'read', contents: 'read', pull_requests: 'write' },
    });
    const tool = fake.addRepository({ owner: 'readers', name: 'tool' });
    const toolUrl = 'https://github.example/readers/tool';
    const readers = await api.json<Project>('POST', '/api/projects', {
      name: 'Tool',
      repoUrl: toolUrl,
      defaultBranch: 'main',
    });
    expect(readers.sourceControl).toMatchObject({
      connectionId: ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
      provider: 'github',
      vcs: 'git',
    });
    expect(readers.sourceControl?.capabilities).toContain('repository_push');
    const from = await attached({ name: 'push to a reader', projectId: readers.id });

    const first = await credential(from, { repoUrl: toolUrl });
    expect(first.status).toBe(200);
    expect(fake.tokens.find((token) => token.token === first.body.token)).toMatchObject({
      repositoryIds: [tool.id],
      permissions: { contents: 'read', metadata: 'read' },
    });
    const refusals = await query(
      database.url,
      'select connection_id, repository, reason from source_control_push_refusals',
      [],
    );
    expect(refusals).toEqual([
      {
        connection_id: ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
        repository: 'readers/tool',
        reason: 'forbidden',
      },
    ]);

    // While the refusal holds, a push request gets read access without
    // asking GitHub for write access first.
    const lookups = fake.requestsTo('GET', /^\/repos\/readers\/tool\/installation$/).length;
    const second = await credential(from, { repoUrl: toolUrl });
    expect(second.status).toBe(200);
    expect(fake.tokens.find((token) => token.token === second.body.token)?.permissions).toEqual({
      contents: 'read',
      metadata: 'read',
    });
    expect(fake.requestsTo('GET', /^\/repos\/readers\/tool\/installation$/)).toHaveLength(
      lookups + 1,
    );
    const rows = await issuances(from.session.id);
    expect(rows.map((row) => [row.operation, row.access, row.outcome])).toEqual([
      ['push', 'read', 'issued'],
      ['push', 'read', 'issued'],
    ]);

    // The project says its workers cannot push, and why.
    const shown = await api.json<Project>('GET', `/api/projects/${readers.id}`);
    expect(shown.sourceControl?.capabilities).not.toContain('repository_push');
    expect(shown.sourceControl?.limitations).toContainEqual(
      expect.objectContaining({ capability: 'repository_push', reason: 'push_refused' }),
    );
  });

  it('hands out no credential of a connection removed while its token was being issued', async () => {
    // A connection from the settings on the same host, served (in this test)
    // by the fake App's client: it ranks before the environment's App.
    const connectionId = randomUUID();
    await query(
      database.url,
      `insert into source_control_connections
         (id, provider, vcs, base_url, display_name, status, details, capabilities, limitations, reach)
       values ($1, 'github', 'git', 'https://github.example', 'Stored', 'connected', $2,
         '["repository_fetch", "repository_push"]', '[]', '[{"account": "acme", "repositories": ["widgets"]}]')`,
      [connectionId, JSON.stringify({ appId: fake.appId })],
    );
    const environment = server.app.get<GitHostProvider>(GIT_HOST_PROVIDER);
    const build = vi
      .spyOn(server.app.get(GitHubSourceControlKit), 'build')
      .mockImplementation(() => Promise.resolve(environment));
    try {
      await grantTestRepository(api, connectionId, 'acme/widgets');
      // Cache the metadata credential so the delayed request is the sandbox token.
      await environment.getRepository({ owner: 'acme', name: 'widgets' });
      const from = await worker('removed meanwhile');
      const existing = GitCredentialResponseSchema.parse((await credential(from)).body);
      // The token request takes a while; the admin removes the connection meanwhile.
      const asked = fake.requestsTo('POST', /\/access_tokens$/).length;
      fake.failNext({ method: 'POST', path: /\/access_tokens$/, delayMs: 800 });
      const pending = credential(from);
      await waitFor(
        () => (fake.requestsTo('POST', /\/access_tokens$/).length > asked ? true : undefined),
        'the token request',
      );
      expect(
        (await api.request('DELETE', `/api/source-control/connections/${connectionId}`)).status,
      ).toBe(204);
      const answer = await pending;
      expect(answer.status).toBe(501);
      expect(GitCredentialErrorSchema.parse(answer.body)).toMatchObject({ code: 'not_configured' });
      await waitFor(async () => {
        const rows = await issuances(from.session.id);
        return rows.length === 2 &&
          rows.every(
            (row) => row.connection_id === connectionId && row.revocation_settled_at != null,
          )
          ? true
          : undefined;
      }, 'GitHub revocation of both the outstanding and late tokens');
      expect(await use(existing.token, 'GET', '/repos/acme/widgets')).toBe(401);
      await server.app.get(SourceControlService).runCleanup({ connectionId });
      expect(
        await query(database.url, 'select id from source_control_connections where id = $1', [
          connectionId,
        ]),
      ).toHaveLength(0);
    } finally {
      build.mockRestore();
      await query(database.url, 'delete from source_control_connections where id = $1', [
        connectionId,
      ]);
    }
  });

  it('answers the failures of the git host with their codes, and records them', async () => {
    const from = await worker('host failures');
    const cases: [Parameters<FakeGitHub['failNext']>[0], number, string][] = [
      [{ method: 'POST', path: /access_tokens$/, status: 500, times: 10 }, 502, 'host_unavailable'],
      [{ method: 'GET', path: /\/installation$/, status: 401, times: 10 }, 502, 'host_unavailable'],
      [
        {
          method: 'POST',
          path: /access_tokens$/,
          status: 403,
          headers: { 'retry-after': '3600' },
          body: { message: 'You have exceeded a secondary rate limit.' },
        },
        429,
        'rate_limited',
      ],
    ];
    for (const [fault, status, code] of cases) {
      fake.failNext(fault);
      const answer = await credential(from, { operation: 'fetch' });
      fake.clearFaults();
      const error = GitCredentialErrorSchema.parse(answer.body);
      expect(error, code).toMatchObject({ statusCode: status, code });
      expect(answer.body).not.toHaveProperty('token');
      // What the host said stays in the server: the sandbox gets one fixed sentence.
      expect(error.message).not.toMatch(/installations|access_tokens|answered/);
      if (code === 'rate_limited') {
        expect(Date.parse(error.retryAt ?? '')).toBeGreaterThan(Date.now() + 50 * 60_000);
      }
    }
    const rows = await issuances(from.session.id);
    expect(rows.map((row) => [row.outcome, row.error_code])).toEqual([
      ['failed', 'host_unavailable'],
      ['failed', 'host_unavailable'],
      ['failed', 'rate_limited'],
    ]);
  });

  // Last: it looks at everything the tests above left behind.
  it('never stored or logged a token it issued', async () => {
    const issued = fake.tokens.map((token) => token.token);
    expect(issued.length).toBeGreaterThan(20);

    const stored = await databaseText(database.url);
    // The dump really covers the tables a token could have reached.
    expect(stored).toContain('"repository":"acme/widgets"');
    expect(stored).toContain('session.attach');
    expect(stored).toContain('[redacted]');
    for (const token of issued) expect(stored).not.toContain(token);

    const logs = written.join('');
    // The lines that would carry one exist, at debug level.
    expect(logs).toContain('"msg":"git credential issued"');
    expect(logs).toContain('"msg":"git credential refused"');
    expect(logs).toContain('"msg":"git credential not issued"');
    expect(logs).toContain('github installation token issued');
    for (const token of issued) expect(logs).not.toContain(token);
    expect(logs).not.toContain('Bearer ');
    // An issuance is logged with who asked and what for.
    const line = logs.split('\n').find((entry) => entry.includes('"msg":"git credential issued"'));
    expect(JSON.parse(line ?? '{}')).toMatchObject({
      repository: 'acme/widgets',
      operation: 'push',
      access: 'write',
    });
  });
});

// Last in this file: it replaces the server's modules to start a second
// server as a new process would, with a registry that knows no value yet.
describe('git credentials across a server restart', () => {
  it.each(['github', 'none'] as const)('redacts after restart with %s', async (provider) => {
    const fake = await FakeGitHub.start({ webOrigin: 'https://github.example' });
    fake.addInstallation({ account: 'acme' });
    fake.addRepository({ owner: 'acme', name: 'widgets' });
    const database = await createTestDatabase();
    const encryptionKey = randomBytes(32).toString('base64');
    const config = testConfig(database.url, {
      ORCH_GITHUB_APP_ID: fake.appId,
      ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem.trim().replaceAll('\n', '\\n'),
      ORCH_GITHUB_API_URL: fake.url,
      ORCH_GITHUB_HOST: 'github.example',
      ORCH_ENVIRONMENT_KEY: encryptionKey,
    });
    const sandboxes = new StubSandboxProvider();
    const before = await startTestServer(config, sandboxes);
    let after: RunningServer | undefined;
    const runners: FakeRunner[] = [];
    const output = (text: string): EventBody => ({
      type: 'tool.result',
      payload: {
        turnId: 't1',
        toolCallId: 'call-1',
        status: 'completed',
        output: text,
        truncated: false,
        blobKey: null,
      },
    });
    const outputs = async (api: ApiClient, sessionId: string): Promise<unknown[]> =>
      EventsPageSchema.parse(await api.json('GET', `/api/sessions/${sessionId}/events`))
        .events.filter((event) => event.type === 'tool.result')
        .map((event) => (event.payload as { output: string }).output);
    try {
      const api = new ApiClient(before.url);
      await api.login();
      await grantTestRepository(api);
      const project = await api.json<Project>('POST', '/api/projects', {
        name: 'Widgets',
        repoUrl: WIDGETS_URL,
        defaultBranch: 'main',
      });
      const session = await api.json<SessionDetail>('POST', '/api/sessions', {
        name: 'survives a restart',
        projectId: project.id,
      });
      const sandboxId = session.sandboxId ?? '';
      await sandboxStarted(api, session.id);
      const runnerToken = sandboxes.tokenOf(sandboxId);
      const issued = GitCredentialResponseSchema.parse(
        (
          await ask(before.url, runnerToken, session.id, {
            operation: 'push',
            repoUrl: WIDGETS_URL,
          })
        ).body,
      );
      // A value the registry holds and no format describes: what a restart loses.
      const marker = `synthetic-value-only-${randomUUID()}`;
      secrets.addExpiring(marker, new Date(Date.now() + 60 * 60_000));

      const runner = new FakeRunner(before.url, sandboxId, runnerToken);
      runners.push(runner);
      await runner.connect();
      await runner.nextCommand('session.attach');
      const sent = await runner.emit(session.id, 2, [
        { type: 'turn.started', payload: { turnId: 't1' } },
        output(`remote ${issued.token}`),
        output(`value ${marker}`),
      ]);
      // While the server that issued it lives, both are known by their value.
      expect(await outputs(api, session.id)).toEqual(['remote [redacted]', 'value [redacted]']);
      await runner.close();

      // The server restarts: a new process state, a registry that holds no token.
      await before.close();
      vi.resetModules();
      const fresh = await import('../src/server.js');
      const { JsonLogger } = await import('../src/common/logger.js');
      const registry = (await import('../src/common/secrets.js')).secrets;
      expect(registry).not.toBe(secrets);
      const restarted = {
        ...config,
        gitHost: provider === 'none' ? ({ provider } as const) : config.gitHost,
        environmentKeys: readEnvironmentKeys(randomBytes(32).toString('base64'), encryptionKey),
      };
      after = await fresh.startServer(restarted, sandboxes, new JsonLogger(config.logLevel));
      expect(registry.redact(marker)).toBe(marker);

      // The token is still valid on the host.
      const probe = await fetch(`${fake.url}/repos/acme/widgets`, {
        headers: { authorization: `Bearer ${issued.token}` },
      });
      expect(probe.status).toBe(200);

      // The sandbox reconnects, resends what the old server had not acked (the
      // same event: no conflict), then delivers what it had buffered.
      const again = new FakeRunner(after.url, sandboxId, runnerToken);
      runners.push(again);
      await again.connect([{ sessionId: session.id, lastSeq: 4 }]);
      const resent = sent[1];
      if (resent === undefined) throw new Error('missing event');
      again.send({ type: 'events', sessionId: session.id, events: [resent] });
      await again.emit(session.id, 5, [output(`again ${issued.token} and ${marker}`)]);
      expect(again.received.filter((message) => message.type === 'error')).toEqual([]);

      const apiAfter = new ApiClient(after.url);
      await apiAfter.login();
      // The value it forgot passes; the token does not.
      expect(await outputs(apiAfter, session.id)).toEqual([
        'remote [redacted]',
        'value [redacted]',
        `again [redacted] and ${marker}`,
      ]);
      const client = new pg.Client({ connectionString: database.url });
      await client.connect();
      try {
        const hits = await client.query<{ hits: string }>(
          `select count(*) as hits from session_events where payload::text like '%' || $1 || '%'`,
          [issued.token],
        );
        expect(hits.rows[0]?.hits).toBe('0');
      } finally {
        await client.end();
      }
      if (provider === 'none') {
        // The issuing App configuration has gone. The revoker can still use
        // the pinned endpoint and the key retained for decrypting old values.
        fake.failNext({ method: 'DELETE', path: /\/installation\/token$/, status: 503 });
        await apiAfter.json('POST', `/api/sessions/${session.id}/stop`, undefined, [202]);
        const detach = await again.nextCommand('session.detach');
        await again.emit(session.id, 6, [
          { type: 'session.detached', payload: { reason: detach.reason } },
        ]);
        const retry = await waitFor(async () => {
          const [job] = await query<{ id: string }>(
            database.url,
            `select j.id from pgboss.job j join git_credential_issuances i on j.data->>'issuanceId' = i.id::text
             where j.name = 'sandbox_token.revoke' and j.state = 'retry' and i.session_id = $1`,
            [session.id],
          );
          return job;
        }, 'GitHub revocation retry');
        await query(database.url, 'update pgboss.job set start_after = now() where id = $1', [
          retry.id,
        ]);
        await waitFor(() => {
          const matching = fake
            .requestsTo('DELETE', /\/installation\/token$/)
            .filter((call) => call.token === issued.token);
          return matching.some((call) => call.status === 204) ? matching : undefined;
        }, 'GitHub revocation to retry using the stored bearer');
        await waitFor(async () => {
          const [row] = await query<{ revocation_settled_at: Date | null }>(
            database.url,
            'select revocation_settled_at from git_credential_issuances where session_id = $1',
            [session.id],
          );
          return row?.revocation_settled_at == null ? undefined : true;
        }, 'the worker to finish revocation after restart');
      }
    } finally {
      await Promise.all(runners.map((runner) => runner.close()));
      await (after ?? before).close();
      await database.drop();
      await rm(config.blob.dir, { recursive: true, force: true });
      await fake.close();
    }
  });
});
