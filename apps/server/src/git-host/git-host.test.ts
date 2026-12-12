import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeGitHub } from '../../test/fake-github.js';
import { JsonLogger } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { loadConfig } from '../config/config.js';
import { GitHubGitHostProvider } from '../github/github-git-host-provider.js';
import { createGitHostProvider } from './create-git-host-provider.js';
import { GitHostError, type GitHostProvider } from './git-host-provider.js';
import { UnconfiguredGitHostProvider } from './unconfigured-git-host-provider.js';

const base = {
  ORCH_DATABASE_URL: 'postgres://x',
  ORCH_ADMIN_EMAIL: 'admin@example.com',
  ORCH_ADMIN_PASSWORD: 'synthetic-admin-password',
};
const WIDGETS = { owner: 'acme', name: 'widgets' };

/** Captures what the server logger writes. */
function captureLogs(): { lines: () => Record<string, unknown>[]; text: () => string } {
  const chunks: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  return {
    text: () => chunks.join(''),
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('git host: not configured', () => {
  it('is what a server without git host settings gets', () => {
    const logs = captureLogs();
    const provider = createGitHostProvider(loadConfig(base).gitHost, new JsonLogger('info'));
    expect(provider).toBeInstanceOf(UnconfiguredGitHostProvider);
    expect(provider.name).toBe('none');
    expect(provider.configured).toBe(false);
    // It issues no credential, so it has no format to redact.
    expect(provider.credentialFormats).toEqual([]);
    expect(logs.lines().map((line) => line.msg)).toEqual(['no git host configured']);
  });

  it('refuses every operation with not_configured', async () => {
    const provider: GitHostProvider = new UnconfiguredGitHostProvider();
    const calls = [
      provider.issueRepositoryCredential({
        repository: WIDGETS,
        permissions: { contents: 'read' },
      }),
      provider.getRepository(WIDGETS),
      provider.getPullRequest(WIDGETS, 1),
      provider.findPullRequestsByHead(WIDGETS, { branch: 'feature' }),
      provider.createPullRequest(WIDGETS, { title: 't', head: 'feature', base: 'main' }),
      provider.listPullRequestCommits(WIDGETS, 1),
      provider.listCheckRuns(WIDGETS, 'main'),
      provider.getCombinedStatus(WIDGETS, 'main'),
      provider.listReviews(WIDGETS, 1),
      provider.listReviewComments(WIDGETS, 1),
    ];
    for (const call of calls) {
      const error = await call.catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(GitHostError);
      expect(error).toMatchObject({ kind: 'not_configured', status: null, retryAt: null });
      expect((error as Error).message).toContain('ORCH_GIT_HOST');
    }
  });
});

describe('git host: GitHub selected by configuration', () => {
  it('creates the GitHub provider, wired to the central redaction', async () => {
    const fake = await FakeGitHub.start();
    try {
      fake.addInstallation({ account: 'acme' });
      fake.addRepository({ owner: 'acme', name: 'widgets' });
      const config = loadConfig({
        ...base,
        ORCH_GITHUB_APP_ID: fake.appId,
        ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem.trim().replaceAll('\n', '\\n'),
        ORCH_GITHUB_API_URL: `${fake.url}/`,
      });
      const logs = captureLogs();
      const provider = createGitHostProvider(config.gitHost, new JsonLogger('debug'));
      expect(provider).toBeInstanceOf(GitHubGitHostProvider);
      expect(provider.configured).toBe(true);
      expect(provider.name).toBe('github');

      const credential = await provider.issueRepositoryCredential({
        repository: WIDGETS,
        permissions: { contents: 'write', pullRequests: 'write' },
      });
      expect(credential.token).toBe(fake.tokens[0]?.token);
      expect(fake.requests[0]?.headers['user-agent']).toMatch(/^[a-z0-9-]+-server$/);

      // Every issued token goes through the central redaction...
      expect(secrets.redact(`token=${credential.token}`)).toBe('token=[redacted]');
      // ...so even a careless log line of the whole credential shows nothing.
      new JsonLogger('info').info('careless', { credential });
      expect(logs.text()).not.toContain(credential.token);
      expect(logs.lines().at(-1)).toMatchObject({
        msg: 'careless',
        credential: { username: 'x-access-token', token: '[redacted]' },
      });

      // The provider's own lines (debug level included) never held it.
      const messages = logs.lines().map((line) => line.msg);
      expect(messages).toContain('git host configured');
      expect(messages).toContain('github call');
      expect(messages).toContain('github installation token issued');
      expect(messages).toContain('the GitHub API URL is not HTTPS: tokens are sent in clear text');
      for (const line of fake.privateKeyPem.split('\n').filter((part) => part.length > 20)) {
        expect(logs.text()).not.toContain(line);
      }
    } finally {
      await fake.close();
    }
  });

  it('redacts a secret the host echoes in an error', async () => {
    const fake = await FakeGitHub.start();
    try {
      fake.addInstallation({ account: 'acme' });
      fake.addRepository({ owner: 'acme', name: 'widgets' });
      secrets.add('synthetic-echoed-secret');
      const config = loadConfig({
        ...base,
        ORCH_GITHUB_APP_ID: fake.appId,
        ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem,
        ORCH_GITHUB_API_URL: fake.url,
      });
      captureLogs();
      const provider = createGitHostProvider(config.gitHost, new JsonLogger('error'));
      fake.failNext({
        method: 'GET',
        path: /widgets$/,
        status: 422,
        body: { message: 'bad value synthetic-echoed-secret' },
      });
      const error = await provider.getRepository(WIDGETS).catch((caught: unknown) => caught);
      expect((error as Error).message).toContain('answered 422: bad value [redacted]');
    } finally {
      await fake.close();
    }
  });
});
