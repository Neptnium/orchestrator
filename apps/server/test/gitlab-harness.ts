import { grantTestRepository } from './repository-grant-fixtures.js';
// Shared setup of the GitLab tests: a connection registered and authorized
// against the fake GitLab, through the server's own routes.
import {
  GITLAB_APPLICATIONS_PATH,
  type GitLabAuthorizationStart,
  gitLabAuthorizePath,
  type SourceControlConnection,
  sourceControlConnectionPath,
} from '@app/protocol';
import { expect } from 'vitest';
import { GitLabConnections } from '../src/gitlab/gitlab-connections.service.js';
import type { GitLabGitHostProvider } from '../src/gitlab/gitlab-git-host-provider.js';
import type { FakeGitLab, FakeGitLabUser } from './fake-gitlab.js';
import type { SettingsTestServer } from './settings-harness.js';

/** A GitLab connection made through the routes, and its provider. */
export interface ConnectedGitLab {
  connection: SourceControlConnection;
  provider: GitLabGitHostProvider;
  gitlab: GitLabConnections;
}

/**
 * Registers an application of the fake GitLab and authorizes it as `user`.
 *
 * @param test - The server, with an encryption key.
 * @param fake - The fake GitLab.
 * @param user - Who authorizes on GitLab.
 * @param options - Push through External bots.
 * @returns The connection as the API reads it after its first check.
 */
export async function connectGitLab(
  test: SettingsTestServer,
  fake: FakeGitLab,
  user: FakeGitLabUser,
  options: { pushThroughExternalBots?: boolean } = {},
): Promise<ConnectedGitLab> {
  const application = fake.addApplication({
    redirectUri: `${test.server.url}/api/source-control/gitlab/callback`,
    scopes: ['api', 'admin_mode'],
  });
  const registered = await test.api.json<SourceControlConnection>(
    'POST',
    GITLAB_APPLICATIONS_PATH,
    {
      baseUrl: fake.url,
      applicationId: application.uid,
      secret: application.secret,
      pushThroughExternalBots: options.pushThroughExternalBots ?? false,
    },
    [201],
  );
  const start = await test.api.json<GitLabAuthorizationStart>(
    'POST',
    gitLabAuthorizePath(registered.id),
  );
  const response = await fetch(fake.authorize(start.authorizeUrl, user), {
    redirect: 'manual',
    headers: { cookie: test.api.cookieHeader },
  });
  expect(response.status).toBe(303);
  expect(new URL(response.headers.get('location') ?? '').searchParams.get('outcome')).toBe(
    'authorized',
  );
  const connection = await test.api.json<SourceControlConnection>(
    'GET',
    sourceControlConnectionPath(registered.id),
  );
  await grantTestRepository(test.api, registered.id);
  const gitlab = test.server.app.get(GitLabConnections);
  const provider = await gitlab.providerById(connection.id);
  if (provider === null) throw new Error('no provider');
  return { connection, provider, gitlab };
}
