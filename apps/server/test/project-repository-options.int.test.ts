import { randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  type CreatedInvitation,
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  GitCredentialErrorSchema,
  GitCredentialResponseSchema,
  type Me,
  type Project,
  type ProjectRepository,
  type ProjectRepositoryOption,
  type SessionDetail,
  runnerGitCredentialPath,
  sourceControlRepositoriesPath,
} from '@app/protocol';
import { expect, it } from 'vitest';
import { DATABASE, type Db } from '../src/db/database.js';
import { FakeGitHub } from './fake-github.js';
import {
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitForSandboxStart,
} from './harness.js';
import { grantTestRepository } from './repository-grant-fixtures.js';

it('lists granted names and follows a private primary through its selected connection', async () => {
  const origin = 'https://github.example';
  const fake = await FakeGitHub.start({ webOrigin: origin });
  fake.addInstallation({ account: 'acme' });
  const privateRepo = fake.addRepository({
    owner: 'acme',
    name: 'backend',
    defaultBranch: 'trunk',
  });
  const hidden = fake.addRepository({ owner: 'acme', name: 'hidden' });
  fake.addRepository({ owner: 'acme', name: 'new-project' });
  fake.addRepository({ owner: 'acme', name: 'outside', installed: false });
  const database = await createTestDatabase();
  const config = testConfig(database.url, {
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
    ORCH_GITHUB_APP_ID: fake.appId,
    ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem.trim().replaceAll('\n', '\\n'),
    ORCH_GITHUB_API_URL: fake.url,
    ORCH_GITHUB_HOST: 'github.example',
  });
  const sandboxes = new StubSandboxProvider();
  const server = await startTestServer(config, sandboxes);
  try {
    const api = new ApiClient(server.url);
    await api.login();
    const connectionId = ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID;
    await grantTestRepository(api, connectionId, 'acme/backend');
    const choices = await api.json<ProjectRepositoryOption[]>(
      'GET',
      '/api/projects/repository-options',
    );
    const option = choices.find((choice) => choice.connectionId === connectionId);
    expect(option?.repositoryOrigin).toBe(origin);
    expect(option?.repositories).toContain('acme/backend');

    const project = await api.json<Project>('POST', '/api/projects', {
      name: 'Connected project',
      repositories: [
        { repoUrl: `${origin}/acme/backend`, connectionId, primary: true },
        { repoUrl: 'https://example.com/acme/front.git', defaultBranch: 'main', primary: false },
      ],
    });
    expect(project.defaultBranch).toBe('trunk');
    const repositoriesPath = `/api/projects/${project.id}/repositories`;
    privateRepo.defaultBranch = 'release';
    const session = await api.json<SessionDetail>('POST', '/api/sessions', {
      name: 'Build',
      projectId: project.id,
    });
    const repositories = await api.json<ProjectRepository[]>('GET', repositoriesPath);
    expect(repositories).toMatchObject([
      { connectionId, defaultBranch: 'release', defaultBranchAuto: true, primary: true },
      { connectionId: null, folderName: 'front', primary: false },
    ]);
    const db = server.app.get<Db>(DATABASE);
    const snapshot = await db
      .selectFrom('sessions')
      .select('repository_snapshot')
      .where('id', '=', session.id)
      .executeTakeFirstOrThrow();
    expect(snapshot.repository_snapshot).toEqual(repositories);

    const admin = await api.json<Me>('GET', '/api/auth/me');
    const organizationId = admin.currentOrganization!.id;
    const invitation = await api.json<CreatedInvitation>(
      'POST',
      `/api/organizations/${organizationId}/invitations`,
      { email: 'project-admin@example.test', role: 'admin' },
    );
    const member = new ApiClient(server.url);
    const password = 'project-admin-test-password';
    await member.json<Me>('POST', '/api/invitations/register', {
      token: invitation.token,
      password,
    });
    expect((await member.login(invitation.email, password)).status).toBe(200);
    expect(await member.json<Me>('GET', '/api/auth/me')).toMatchObject({ admin: false });
    const inventoryPath = sourceControlRepositoriesPath(connectionId);
    expect(await api.json('GET', inventoryPath)).toMatchObject({
      repositories: ['acme/backend', 'acme/hidden', 'acme/new-project'],
    });
    expect((await member.request('GET', inventoryPath)).status).toBe(403);
    const memberOptions = await member.json<ProjectRepositoryOption[]>(
      'GET',
      '/api/projects/repository-options',
    );
    expect(memberOptions.map((option) => option.repositories)).toEqual([['acme/backend']]);

    const hiddenUrl = `${origin}/acme/hidden`;
    const input = { repoUrl: hiddenUrl, connectionId };
    expect(
      (
        await member.request('POST', '/api/projects', {
          name: 'Requires grant',
          repositories: [{ ...input, primary: true }],
        })
      ).status,
    ).toBe(400);
    const pasted = await member.json<Project>('POST', '/api/projects', {
      name: 'Pasted URL',
      repoUrl: hiddenUrl,
      defaultBranch: 'main',
    });
    expect(
      (await member.request('POST', `/api/projects/${pasted.id}/repositories`, input)).status,
    ).toBe(400);
    const clone = await member.json<SessionDetail>('POST', '/api/sessions', {
      name: 'Clone hidden',
      projectId: pasted.id,
    });
    await waitForSandboxStart(member, clone.id);
    const credential = (): Promise<Response> =>
      fetch(`${server.url}${runnerGitCredentialPath(clone.id)}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${sandboxes.tokenOf(clone.sandboxId!)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ requestId: randomUUID(), operation: 'fetch', repoUrl: hiddenUrl }),
      });
    const denied = await credential();
    expect(denied.status).toBe(501);
    expect(GitCredentialErrorSchema.parse(await denied.json()).reason).toBe('grant_missing');
    expect(
      (await api.request('POST', repositoriesPath, { ...input, folderName: 'backend' })).status,
    ).toBe(409);
    expect((await credential()).status).toBe(501);
    await api.json<ProjectRepository>('POST', repositoriesPath, input);
    const allowed = await credential();
    expect(allowed.status).toBe(200);
    const { token } = GitCredentialResponseSchema.parse(await allowed.json());
    expect(fake.tokens.find((issued) => issued.token === token)?.repositoryIds).toEqual([
      hidden.id,
    ]);

    const createUrl = `${origin}/acme/new-project`;
    const created = await api.json<Project>('POST', '/api/projects', {
      name: 'Auto-granted primary',
      repositories: [{ repoUrl: createUrl, connectionId, primary: true }],
    });
    expect(created.sourceControl?.connectionId).toBe(connectionId);
    const grants = await db
      .selectFrom('repository_grants')
      .select('pattern')
      .where('organization_id', '=', organizationId)
      .execute();
    expect(grants.map(({ pattern }) => pattern).sort()).toEqual([
      'acme/backend',
      'acme/hidden',
      'acme/new-project',
    ]);
  } finally {
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
    await fake.close();
  }
});
