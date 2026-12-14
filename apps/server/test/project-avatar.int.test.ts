import { randomBytes } from 'node:crypto';
import {
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  type Project,
  type ProjectRepository,
} from '@app/protocol';
import { expect, it, vi } from 'vitest';
import { FakeGitHub } from './fake-github.js';
import { ACCESS, FakeGitLab } from './fake-gitlab.js';
import { connectGitLab } from './gitlab-harness.js';
import { grantTestRepository } from './repository-grant-fixtures.js';
import { startSettingsServer, stopSettingsServer } from './settings-harness.js';

const GITHUB_AVATAR = 'https://avatars.githubusercontent.com/u/42?v=4';
const GITLAB_AVATAR = '/uploads/-/system/group/avatar/42/owner.png';
const PNG = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRNoAAAAASUVORK5CYII=',
    'base64',
  ),
);

it('serves the primary owner avatar, persists the toggle, and refreshes stale lookups', async () => {
  const github = await FakeGitHub.start({ webOrigin: 'https://github.example' });
  const gitlab = await FakeGitLab.start();
  github.addInstallation({ account: 'acme' });
  github.addRepository({ owner: 'acme', name: 'backend', ownerAvatarUrl: GITHUB_AVATAR });
  const svc = gitlab.addUser({ username: 'svc' });
  gitlab.addProject({
    path: 'design/frontend',
    members: [[svc, ACCESS.maintainer]],
    ownerAvatarUrl: GITLAB_AVATAR,
  });
  const gitLabUrl = `${gitlab.url}${GITLAB_AVATAR}`;
  const fetchOriginal = globalThis.fetch;
  const fetchImage = vi.fn((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (input === GITHUB_AVATAR) return Promise.resolve(new Response(PNG));
    if (input === gitLabUrl) return Promise.resolve(new Response(null, { status: 401 }));
    return fetchOriginal(input, init);
  });
  vi.stubGlobal('fetch', fetchImage);
  const test = await startSettingsServer({
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
    ORCH_GITHUB_APP_ID: github.appId,
    ORCH_GITHUB_APP_PRIVATE_KEY: github.privateKeyPem.trim().replaceAll('\n', '\\n'),
    ORCH_GITHUB_API_URL: github.url,
    ORCH_GITHUB_HOST: 'github.example',
  });

  try {
    const { api, db, other } = test;
    await grantTestRepository(api, ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID, 'acme/backend');
    const { connection } = await connectGitLab(test, gitlab, svc);
    const project = await api.json<Project>('POST', '/api/projects', {
      name: 'Owner avatars',
      visibility: 'private',
      repositories: [
        {
          repoUrl: 'https://github.example/acme/backend',
          connectionId: ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
          primary: true,
        },
        { repoUrl: 'https://example.com/design/frontend', defaultBranch: 'main', primary: false },
      ],
    });
    const projectPath = `/api/projects/${project.id}`;
    const savedAvatar = async () =>
      (
        await db
          .selectFrom('projects')
          .select('repository_avatar')
          .where('id', '=', project.id)
          .executeTakeFirstOrThrow()
      ).repository_avatar;
    const githubPath = project.repositoryAvatar?.url;
    expect(project.repositoryAvatar?.enabled).toBe(true);
    expect(githubPath).toMatch(new RegExp(`^${projectPath}/avatar\\?v=`));
    if (!githubPath) throw new Error('Expected the GitHub avatar route');
    expect(await savedAvatar()).toMatchObject({ enabled: true, url: GITHUB_AVATAR });
    expect((await other.request('GET', githubPath)).status).toBe(404);
    const image = await api.request('GET', githubPath);
    expect(image.status).toBe(200);
    expect(image.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(PNG);

    await api.json<Project>('PATCH', projectPath, { useRepositoryAvatar: false });
    expect(await savedAvatar()).toMatchObject({ enabled: false, url: GITHUB_AVATAR });
    expect((await api.request('GET', githubPath)).status).toBe(404);
    expect((await api.json<Project>('GET', projectPath)).repositoryAvatar?.enabled).toBe(false);
    const enabled = await api.json<Project>('PATCH', projectPath, { useRepositoryAvatar: true });
    expect(enabled.repositoryAvatar?.enabled).toBe(true);

    // A configured GitLab fixture runs on loopback, which public checkout input rejects.
    const secondary = await db
      .updateTable('project_repositories')
      .set({ repo_url: `https://${gitlab.host}/design/frontend`, connection_id: connection.id })
      .where('project_id', '=', project.id)
      .where('is_primary', '=', false)
      .returning('id')
      .executeTakeFirstOrThrow();
    await api.json<ProjectRepository>('PATCH', `${projectPath}/repositories/${secondary.id}`, {
      primary: true,
    });
    expect(await savedAvatar()).toMatchObject({ enabled: true, url: gitLabUrl });
    const gitlabPath = (await api.json<Project>('GET', projectPath)).repositoryAvatar?.url;
    if (!gitlabPath) throw new Error('Expected the GitLab avatar route');
    expect(gitlabPath).not.toBe(githubPath);
    expect((await api.request('GET', gitlabPath)).status).toBe(404);
    expect(fetchImage).toHaveBeenCalledWith(
      gitLabUrl,
      expect.objectContaining({ redirect: 'error' }),
    );
    const gitLabRequest = fetchImage.mock.calls.find(([input]) => input === gitLabUrl)?.[1];
    expect(gitLabRequest?.headers).toBeUndefined();

    await db
      .updateTable('projects')
      .set({ repository_avatar: JSON.stringify({ enabled: true }) })
      .where('id', '=', project.id)
      .execute();
    expect((await api.request('GET', gitlabPath)).status).toBe(404);
    expect(await savedAvatar()).toMatchObject({ enabled: true, url: gitLabUrl });
  } finally {
    vi.unstubAllGlobals();
    await stopSettingsServer(test);
    await gitlab.close();
    await github.close();
  }
});
