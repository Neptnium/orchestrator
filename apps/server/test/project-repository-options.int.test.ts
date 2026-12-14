import { rm } from 'node:fs/promises';
import {
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  type Project,
  type ProjectRepository,
  type ProjectRepositoryOption,
  type SessionDetail,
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
  fake.addRepository({ owner: 'acme', name: 'hidden' });
  const database = await createTestDatabase();
  const config = testConfig(database.url, {
    ORCH_GITHUB_APP_ID: fake.appId,
    ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem.trim().replaceAll('\n', '\\n'),
    ORCH_GITHUB_API_URL: fake.url,
    ORCH_GITHUB_HOST: 'github.example',
  });
  const server = await startTestServer(config, new StubSandboxProvider());
  try {
    const api = new ApiClient(server.url);
    await api.login();
    const connectionId = ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID;
    await grantTestRepository(api, connectionId, 'acme/backend');
    const choices = await api.json<ProjectRepositoryOption[]>(
      'GET',
      '/api/projects/repository-options',
    );
    expect(choices).toMatchObject([
      { connectionId, repositoryOrigin: origin, repositories: ['acme/backend'] },
    ]);

    const project = await api.json<Project>('POST', '/api/projects', {
      name: 'Connected project',
      repositories: [
        { repoUrl: `${origin}/acme/backend`, connectionId, primary: true },
        { repoUrl: 'https://example.com/acme/front.git', defaultBranch: 'main', primary: false },
      ],
    });
    expect(project.defaultBranch).toBe('trunk');
    const repositoriesPath = `/api/projects/${project.id}/repositories`;
    expect(
      (
        await api.request('POST', repositoriesPath, {
          repoUrl: `${origin}/acme/hidden`,
          connectionId,
        })
      ).status,
    ).toBe(400);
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
  } finally {
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
    await fake.close();
  }
});
