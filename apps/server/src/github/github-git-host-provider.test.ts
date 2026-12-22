import { createPrivateKey } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FakeGitHub,
  type FakeInstallation,
  type FakePermissions,
  type FakePullRequest,
  type FakeRepository,
} from '../../test/fake-github.js';
import {
  GitHostError,
  GitHostPartialUpdate,
  GitHostMergeRefusal,
  type GitHostErrorKind,
} from '../git-host/git-host-provider.js';
import { GITHUB_INSTALLATION_TOKEN_FORMAT } from './github-installation-tokens.js';
import {
  GITHUB_TOKEN_USERNAME,
  GitHubGitHostProvider,
  type GitHubGitHostProviderOptions,
} from './github-git-host-provider.js';

let fake: FakeGitHub;
let installation: FakeInstallation;
let widgets: FakeRepository;
let gadgets: FakeRepository;

const WIDGETS = { owner: 'acme', name: 'widgets' };
const MINUTE = 60_000;

beforeEach(async () => {
  fake = await FakeGitHub.start();
  installation = fake.addInstallation({ account: 'acme' });
  widgets = fake.addRepository({ owner: 'acme', name: 'widgets' });
  gadgets = fake.addRepository({ owner: 'acme', name: 'gadgets' });
});

afterEach(async () => {
  await fake.close();
});

function github(options: Partial<GitHubGitHostProviderOptions> = {}): GitHubGitHostProvider {
  return new GitHubGitHostProvider({
    appId: fake.appId,
    privateKey: createPrivateKey(fake.privateKeyPem),
    apiUrl: fake.url,
    host: 'github.example',
    userAgent: 'orch-test',
    now: () => fake.now(),
    http: {
      sleep: (ms) => {
        fake.advance(ms);
        return Promise.resolve();
      },
    },
    ...options,
  });
}

/** Uses a credential directly against the host, as a sandbox would. */
async function use(token: string, method: string, path: string, body?: unknown): Promise<number> {
  const response = await fetch(`${fake.url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  await response.arrayBuffer();
  return response.status;
}

async function failure(call: Promise<unknown>, kind: GitHostErrorKind): Promise<GitHostError> {
  const error = await call.then(
    () => {
      throw new Error('expected the call to fail');
    },
    (caught: unknown) => caught,
  );
  if (!(error instanceof GitHostError)) throw error;
  expect(error.kind).toBe(kind);
  for (const issued of fake.tokens) {
    expect(`${error.message} ${error.stack ?? ''} ${JSON.stringify(error)}`).not.toContain(
      issued.token,
    );
  }
  return error;
}

/** Permissions of the token each request to a path was made with. */
function permissionsUsed(method: string, path: RegExp): FakePermissions[] {
  return fake.requestsTo(method, path).map((request) => {
    const token = fake.tokens.find((candidate) => candidate.token === request.token);
    if (token === undefined) throw new Error(`${method} ${request.path} was not made with a token`);
    expect(token.repositoryIds).toEqual([widgets.id]);
    return token.permissions;
  });
}

describe('GitHubGitHostProvider: repository credentials', () => {
  it('describes itself', () => {
    const provider = github();
    expect(provider.name).toBe('github');
    expect(provider.configured).toBe(true);
    expect(fake.requests).toHaveLength(0);
  });

  it('recognises every form of installation token the host issues', async () => {
    const provider = github();
    const format = GITHUB_INSTALLATION_TOKEN_FORMAT;
    for (const tokenFormat of ['legacy', 'stateless'] as const) {
      fake.tokenFormat = tokenFormat;
      const { token } = await provider.issueRepositoryCredential({
        repository: WIDGETS,
        permissions: { contents: 'read' },
        exclusive: true,
      });
      // The whole token is what the format matches, alone and inside a remote URL.
      expect(token.replace(format.pattern, ''), tokenFormat).toBe('');
      expect(`https://x-access-token:${token}@github.example/`.replace(format.pattern, '#')).toBe(
        'https://x-access-token:#@github.example/',
      );
      expect(format.partialTail.test(token.slice(0, 12))).toBe(true);
      expect(await use(token, 'GET', '/repos/acme/widgets')).toBe(200);
    }
    // The form of today is the long one.
    expect(fake.tokens.map((issued) => issued.token.length > 400)).toEqual([false, true]);
  });

  it('names the repository of a URL on its own host, and of no other host', () => {
    const provider = github();
    for (const url of [
      'https://github.example/acme/widgets',
      'https://github.example/acme/widgets.git',
      'https://github.example/acme/widgets/',
      'https://GitHub.Example/acme/widgets.git/',
    ]) {
      expect(provider.repositoryOf(url), url).toEqual(WIDGETS);
    }
    // Names keep their case: the host compares them without it.
    expect(provider.repositoryOf('https://github.example/Acme/Widgets.GIT')).toEqual({
      owner: 'Acme',
      name: 'Widgets',
    });
    for (const url of [
      // The same owner and name elsewhere: git would send the token there.
      'https://evil.example/acme/widgets.git',
      'https://github.example.evil.example/acme/widgets',
      'https://api.github.example/acme/widgets',
      'https://github.example:8443/acme/widgets',
      'https://github.example@evil.example/acme/widgets',
      // Not what a session clones.
      'http://github.example/acme/widgets',
      'ssh://git@github.example/acme/widgets.git',
      'git@github.example:acme/widgets.git',
      'https://user:secret@github.example/acme/widgets',
      'https://github.example/acme/widgets?x=1',
      'https://github.example/acme/widgets#main',
      // Not a repository.
      'https://github.example/acme',
      'https://github.example/acme/widgets/pulls',
      'https://github.example/acme/widgets/.git',
      'https://github.example/acme/..',
      'https://github.example/acme/%2e%2e',
      'https://github.example/acme/wid%20gets',
      'https://github.example//widgets',
      'not a url',
      '',
    ]) {
      expect(provider.repositoryOf(url), url).toBeNull();
    }
    // Decided from the configuration alone.
    expect(fake.requests).toHaveLength(0);
  });

  it('issues an exclusive credential to one caller only', async () => {
    const provider = github();
    const ask = (exclusive: boolean) =>
      provider.issueRepositoryCredential({
        repository: WIDGETS,
        permissions: { contents: 'write' },
        exclusive,
      });
    const shared = await ask(false);
    // Asked at the same moment: each gets its own, and not the cached one.
    const [first, second] = await Promise.all([ask(true), ask(true)]);
    expect(new Set([shared.token, first.token, second.token]).size).toBe(3);
    expect(first).toMatchObject({ repository: WIDGETS, permissions: { contents: 'write' } });
    // An exclusive credential never becomes the cached one.
    expect((await ask(false)).token).toBe(shared.token);
    expect(fake.tokens).toHaveLength(3);
    for (const issued of fake.tokens) {
      expect(issued).toMatchObject({
        repositoryIds: [widgets.id],
        permissions: { contents: 'write', metadata: 'read' },
      });
    }
    // One caller's token can be revoked without cutting the others off.
    fake.revokeToken(first.token);
    expect(await use(first.token, 'GET', '/repos/acme/widgets')).toBe(401);
    expect(await use(second.token, 'GET', '/repos/acme/widgets')).toBe(200);
  });

  it('issues a short-lived credential for one repository and the permissions asked', async () => {
    const provider = github();
    const credential = await provider.issueRepositoryCredential({
      repository: WIDGETS,
      permissions: { contents: 'write', pullRequests: 'write' },
    });
    expect(credential).toEqual({
      username: GITHUB_TOKEN_USERNAME,
      token: fake.tokens[0]?.token,
      expiresAt: expect.any(Date) as Date,
      repository: WIDGETS,
      permissions: { contents: 'write', pullRequests: 'write' },
    });
    expect(credential.username).toBe('x-access-token');
    expect(credential.expiresAt.getTime() - fake.now()).toBeGreaterThan(59 * MINUTE);
    expect(credential.expiresAt.getTime() - fake.now()).toBeLessThanOrEqual(60 * MINUTE);
    expect(fake.tokens).toHaveLength(1);
    expect(fake.tokens[0]).toMatchObject({
      repositoryIds: [widgets.id],
      permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    });
  });

  it('issues a credential the host accepts on its repository only', async () => {
    fake.addBranch(widgets, 'feature');
    fake.addBranch(gadgets, 'feature');
    const { token } = await github().issueRepositoryCredential({
      repository: WIDGETS,
      permissions: { contents: 'write', pullRequests: 'write' },
    });
    const pull = { title: 'A change', head: 'feature', base: 'main' };
    expect(await use(token, 'GET', '/repos/acme/widgets')).toBe(200);
    expect(await use(token, 'POST', '/repos/acme/widgets/pulls', pull)).toBe(201);

    // Another repository of the same installation: refused.
    expect(await use(token, 'GET', '/repos/acme/gadgets')).toBe(404);
    expect(await use(token, 'GET', '/repos/acme/gadgets/pulls')).toBe(404);
    expect(await use(token, 'POST', '/repos/acme/gadgets/pulls', pull)).toBe(404);
    expect(gadgets.pulls).toHaveLength(0);
  });

  it('issues a credential the host refuses beyond its permissions', async () => {
    fake.addBranch(widgets, 'feature');
    const provider = github();
    const readOnly = await provider.issueRepositoryCredential({
      repository: WIDGETS,
      permissions: { contents: 'read' },
    });
    expect(fake.tokens[0]?.permissions).toEqual({ contents: 'read', metadata: 'read' });
    expect(await use(readOnly.token, 'GET', '/repos/acme/widgets')).toBe(200);
    expect(await use(readOnly.token, 'GET', '/repos/acme/widgets/pulls')).toBe(403);
    expect(await use(readOnly.token, 'GET', '/repos/acme/widgets/commits/main/status')).toBe(403);

    const reader = await provider.issueRepositoryCredential({
      repository: WIDGETS,
      permissions: { pullRequests: 'read', checks: 'read', statuses: 'read' },
    });
    expect(fake.tokens[1]?.permissions).toEqual({
      pull_requests: 'read',
      checks: 'read',
      statuses: 'read',
      metadata: 'read',
    });
    expect(await use(reader.token, 'GET', '/repos/acme/widgets/pulls')).toBe(200);
    expect(await use(reader.token, 'GET', '/repos/acme/widgets/commits/main/check-runs')).toBe(200);
    const pull = { title: 'A change', head: 'feature', base: 'main' };
    expect(await use(reader.token, 'POST', '/repos/acme/widgets/pulls', pull)).toBe(403);
    expect(widgets.pulls).toHaveLength(0);
  });

  it('issues a credential that stops working when it expires', async () => {
    const { token } = await github().issueRepositoryCredential({
      repository: WIDGETS,
      permissions: { contents: 'read' },
    });
    fake.advance(59 * MINUTE);
    expect(await use(token, 'GET', '/repos/acme/widgets')).toBe(200);
    fake.advance(2 * MINUTE);
    expect(await use(token, 'GET', '/repos/acme/widgets')).toBe(401);
  });

  it('reuses a credential while it is valid long enough, and renews on request', async () => {
    const provider = github();
    const request = { repository: WIDGETS, permissions: { contents: 'write' } } as const;
    const first = await provider.issueRepositoryCredential(request);
    const second = await provider.issueRepositoryCredential(request);
    expect(second.token).toBe(first.token);

    fake.advance(56 * MINUTE);
    const renewed = await provider.issueRepositoryCredential(request);
    expect(renewed.token).not.toBe(first.token);
    expect(renewed.expiresAt.getTime()).toBeGreaterThan(first.expiresAt.getTime());

    const fresh = await provider.issueRepositoryCredential({ ...request, fresh: true });
    expect(fresh.token).not.toBe(renewed.token);
    expect(fake.tokens).toHaveLength(3);
  });

  it('never hands out a cached credential after another repository took the name', async () => {
    const provider = github();
    const request = { repository: WIDGETS, permissions: { contents: 'write' } } as const;
    const first = await provider.issueRepositoryCredential(request);
    expect(fake.tokens[0]?.repositoryIds).toEqual([widgets.id]);

    // Within the hour: the repository is renamed and a new one takes its name.
    widgets.name = 'widgets-archive';
    const replacement = fake.addRepository({ owner: 'acme', name: 'widgets' });

    const second = await provider.issueRepositoryCredential(request);
    expect(second.token).not.toBe(first.token);
    expect(fake.tokens.find((token) => token.token === second.token)?.repositoryIds).toEqual([
      replacement.id,
    ]);
    expect(second.repository).toEqual(WIDGETS);
    // What the first token really is: a credential for the renamed repository.
    expect(await use(first.token, 'GET', '/repos/acme/widgets-archive')).toBe(200);
    expect(await use(second.token, 'GET', '/repos/acme/widgets-archive')).toBe(404);
    expect(await use(second.token, 'GET', '/repos/acme/widgets')).toBe(200);
  });

  it('never hands out a cached credential when the name designates another repository id', async () => {
    const provider = github();
    const request = { repository: WIDGETS, permissions: { contents: 'write' } } as const;
    const first = await provider.issueRepositoryCredential(request);
    // A public repository answers any valid token: only its id tells it apart.
    fake.failNext({
      method: 'GET',
      path: /^\/repos\/acme\/widgets$/,
      status: 200,
      body: { id: widgets.id + 1_000_000, name: 'widgets', owner: { login: 'acme' } },
    });
    const second = await provider.issueRepositoryCredential(request);
    expect(second.token).not.toBe(first.token);
    expect(fake.tokens).toHaveLength(2);
  });

  it('checks the repository behind the name before reusing a credential, at no quota cost', async () => {
    const provider = github();
    const request = { repository: WIDGETS, permissions: { contents: 'write' } } as const;
    const first = await provider.issueRepositoryCredential(request);
    const before = fake.requests.length;
    const second = await provider.issueRepositoryCredential(request);
    const quota = fake.rateLimit.remaining;
    const third = await provider.issueRepositoryCredential(request);
    expect([second.token, third.token]).toEqual([first.token, first.token]);
    // Asked with the cached token itself; the second time it is a free 304.
    expect(
      fake.requests.slice(before).map((made) => [made.method, made.path, made.status, made.token]),
    ).toEqual([
      ['GET', '/repos/acme/widgets', 200, first.token],
      ['GET', '/repos/acme/widgets', 304, first.token],
    ]);
    expect(fake.rateLimit.remaining).toBe(quota);
    expect(fake.tokens).toHaveLength(1);
  });

  it('replaces a cached credential the host no longer accepts, before handing it out', async () => {
    const provider = github();
    const request = { repository: WIDGETS, permissions: { contents: 'write' } } as const;
    const first = await provider.issueRepositoryCredential(request);
    fake.revokeToken(first.token);
    const second = await provider.issueRepositoryCredential(request);
    expect(second.token).not.toBe(first.token);
    expect(await use(second.token, 'GET', '/repos/acme/widgets')).toBe(200);
  });

  it('does not hand out a cached credential it could not check', async () => {
    const provider = github({ http: { maxRetries: 0 } });
    const request = { repository: WIDGETS, permissions: { contents: 'write' } } as const;
    await provider.issueRepositoryCredential(request);
    fake.failNext({ method: 'GET', path: /^\/repos\/acme\/widgets$/, status: 503 });
    await failure(provider.issueRepositoryCredential(request), 'server');
    // Nothing was thrown away: the next request checks again and reuses it.
    expect((await provider.issueRepositoryCredential(request)).token).toBe(fake.tokens[0]?.token);
    expect(fake.tokens).toHaveLength(1);
  });

  it('refuses a request without permission, or for a name that is not a repository', async () => {
    const provider = github();
    await failure(
      provider.issueRepositoryCredential({ repository: WIDGETS, permissions: {} }),
      'validation',
    );
    for (const repository of [
      { owner: '..', name: 'widgets' },
      { owner: 'acme', name: '.' },
      { owner: 'acme/widgets', name: 'x' },
      { owner: 'acme', name: 'wid gets' },
      { owner: '', name: 'widgets' },
      { owner: 'acme', name: 'widgets?x=1' },
      { owner: 'acme', name: 'a'.repeat(101) },
    ]) {
      await failure(
        provider.issueRepositoryCredential({ repository, permissions: { contents: 'read' } }),
        'validation',
      );
      await failure(provider.getRepository(repository), 'validation');
    }
    expect(fake.requests).toHaveLength(0);
  });

  it('fails when the App is not installed, or lacks the permission', async () => {
    fake.addRepository({ owner: 'elsewhere', name: 'things' });
    const provider = github();
    const absent = await failure(
      provider.issueRepositoryCredential({
        repository: { owner: 'elsewhere', name: 'things' },
        permissions: { contents: 'read' },
      }),
      'not_found',
    );
    // GitHub's "not installed": another App of the same host may be tried.
    expect(absent.notInstalled).toBe(true);
    const lacking = await failure(
      provider.issueRepositoryCredential({
        repository: WIDGETS,
        permissions: { contents: 'write', workflows: 'write' },
      }),
      'forbidden',
    );
    expect(lacking.message).toContain('lacks the permission workflows: write');
    expect(fake.tokens).toHaveLength(0);
  });
});

describe('GitHubGitHostProvider: reading', () => {
  it('reads a repository', async () => {
    widgets.private = false;
    widgets.defaultBranch = 'trunk';
    expect(await github().getRepository(WIDGETS)).toEqual({
      id: String(widgets.id),
      owner: 'acme',
      name: 'widgets',
      private: false,
      archived: false,
      defaultBranch: 'trunk',
      cloneUrl: `${fake.origin}/acme/widgets.git`,
      url: `${fake.origin}/acme/widgets`,
    });
  });

  it('reads a branch, and tells a missing branch from a repository it cannot see', async () => {
    const sha = fake.addBranch(widgets, 'orch/fix-login/root');
    const provider = github();
    expect(await provider.getBranch(WIDGETS, 'orch/fix-login/root')).toEqual({
      name: 'orch/fix-login/root',
      sha,
    });
    expect(await provider.getBranch(WIDGETS, 'main')).toEqual({
      name: 'main',
      sha: widgets.branches.get('main'),
    });
    // Nothing was pushed to it: no branch, and no error.
    expect(await provider.getBranch(WIDGETS, 'orch/other/root')).toBeNull();
    expect(await provider.getBranch(WIDGETS, 'orch/fix-login')).toBeNull();
    // With one token, which reads content and nothing else.
    expect(fake.tokens.map((token) => token.permissions)).toEqual([
      { metadata: 'read', contents: 'read' },
    ]);

    // The App is not installed there: that is not "no branch".
    fake.addRepository({ owner: 'elsewhere', name: 'things' });
    await failure(provider.getBranch({ owner: 'elsewhere', name: 'things' }, 'main'), 'not_found');
    const before = fake.requests.length;
    await failure(provider.getBranch(WIDGETS, 'a b'), 'validation');
    expect(fake.requests).toHaveLength(before);
  });

  it('does not take a repository that lost its name for a missing branch', async () => {
    const provider = github();
    expect(await provider.getBranch(WIDGETS, 'main')).not.toBeNull();
    // The name now leads to a repository the App is not installed on.
    widgets.name = 'widgets-archive';
    fake.addRepository({ owner: 'acme', name: 'widgets', installed: false });
    await failure(provider.getBranch(WIDGETS, 'main'), 'not_found');
  });

  it('reports an empty repository as having no branch, and a failing host as failing', async () => {
    const provider = github({ http: { maxRetries: 0 } });
    fake.failNext({
      method: 'GET',
      path: /\/git\/ref\//,
      status: 409,
      body: { message: 'Git Repository is empty.' },
    });
    expect(await provider.getBranch(WIDGETS, 'main')).toBeNull();
    fake.failNext({ method: 'GET', path: /\/git\/ref\//, status: 503 });
    await failure(provider.getBranch(WIDGETS, 'main'), 'server');
    // An answer about another reference is not this branch.
    fake.failNext({
      method: 'GET',
      path: /\/git\/ref\//,
      status: 200,
      body: { ref: 'refs/heads/main-2', object: { sha: 'a'.repeat(40) } },
    });
    expect(await provider.getBranch(WIDGETS, 'main')).toBeNull();
  });

  it('reads a pull request', async () => {
    const pull = fake.addPullRequest(widgets, {
      head: 'ao/task/root',
      title: 'Add the thing',
      body: 'Because.',
      draft: true,
      user: 'worker[bot]',
    });
    fake.addCommit(pull, { message: 'one' });
    fake.addCommit(pull, { message: 'two' });
    expect(await github().getPullRequest(WIDGETS, 1)).toEqual({
      id: String(pull.id),
      number: 1,
      url: `${fake.origin}/acme/widgets/pull/1`,
      title: 'Add the thing',
      body: 'Because.',
      state: 'open',
      draft: true,
      author: 'worker[bot]',
      head: { ref: 'ao/task/root', sha: pull.head.sha, repository: WIDGETS },
      base: { ref: 'main', sha: pull.base.sha, repository: WIDGETS },
      createdAt: pull.createdAt,
      updatedAt: pull.updatedAt,
      closedAt: null,
      mergedAt: null,
      mergeability: { mergeable: true, state: 'clean' },
      commitCount: 2,
      additions: 10,
      deletions: 2,
      changedFiles: 1,
      checksSource: { kind: 'commit', sha: pull.head.sha },
    });
  });

  it('reports closed and merged pull requests, and a deleted author', async () => {
    fake.addPullRequest(widgets, { head: 'a', state: 'closed', user: null, body: '' });
    fake.addPullRequest(widgets, { head: 'b', merged: true });
    const provider = github();
    const closed = await provider.getPullRequest(WIDGETS, 1);
    expect(closed).toMatchObject({ state: 'closed', author: null, body: null, mergedAt: null });
    expect(closed.closedAt).not.toBeNull();
    const merged = await provider.getPullRequest(WIDGETS, 2);
    expect(merged.state).toBe('merged');
    expect(merged.mergedAt).not.toBeNull();
    expect(merged.mergeability).toEqual({ mergeable: null, state: 'unknown' });
    await failure(provider.getPullRequest(WIDGETS, 3), 'not_found');
  });

  it('reports mergeability as unknown until the host has computed it', async () => {
    fake.addPullRequest(widgets, { head: 'feature', mergeabilityComputed: false });
    const provider = github();
    expect((await provider.getPullRequest(WIDGETS, 1)).mergeability).toEqual({
      mergeable: null,
      state: 'unknown',
    });
    // The host computed it after the first read; the cached answer is not reused.
    expect((await provider.getPullRequest(WIDGETS, 1)).mergeability).toEqual({
      mergeable: true,
      state: 'clean',
    });
  });

  it.each([
    [true, 'clean', 'clean'],
    [true, 'has_hooks', 'clean'],
    [true, 'unstable', 'unstable'],
    [true, 'blocked', 'blocked'],
    [true, 'behind', 'behind'],
    [false, 'dirty', 'conflicting'],
    [true, 'draft', 'draft'],
    [true, 'a_state_added_later', 'unknown'],
  ] as const)('maps mergeable=%s, mergeable_state=%s to %s', async (mergeable, raw, state) => {
    fake.addPullRequest(widgets, { head: 'feature', mergeable, mergeableState: raw });
    expect((await github().getPullRequest(WIDGETS, 1)).mergeability).toEqual({ mergeable, state });
  });

  it('finds the pull requests of a head branch', async () => {
    fake.addPullRequest(widgets, { head: 'feature', state: 'closed' });
    fake.addPullRequest(widgets, { head: 'other' });
    fake.addPullRequest(widgets, { head: 'feature', merged: true });
    fake.addPullRequest(widgets, { head: 'feature', title: 'Third try' });
    const provider = github();

    const open = await provider.findPullRequestsByHead(WIDGETS, { branch: 'feature' });
    expect(open.map((pull) => [pull.number, pull.state])).toEqual([[4, 'open']]);
    expect(open[0]).toMatchObject({ title: 'Third try', head: { ref: 'feature' } });
    expect(open[0]).not.toHaveProperty('mergeability');

    const all = await provider.findPullRequestsByHead(WIDGETS, { branch: 'feature', state: 'all' });
    expect(all.map((pull) => [pull.number, pull.state])).toEqual([
      [4, 'open'],
      [3, 'merged'],
      [1, 'closed'],
    ]);
    expect(await provider.findPullRequestsByHead(WIDGETS, { branch: 'nothing' })).toEqual([]);
    expect(
      await provider.findPullRequestsByHead(WIDGETS, { branch: 'feature', owner: 'a-fork-owner' }),
    ).toEqual([]);
    expect(fake.requestsTo('GET', /\/pulls$/)[0]?.query).toMatchObject({
      head: 'acme:feature',
      state: 'open',
      per_page: '100',
    });
  });

  it('keeps only the asked branch when the host ignores the head filter', async () => {
    fake.addPullRequest(widgets, { head: 'feature' });
    fake.addPullRequest(widgets, { head: 'other' });
    const provider = github();
    // What GitHub answers to a head filter it cannot parse: every pull request.
    const token = fake.issueToken(installation, [widgets]).token;
    const everything: unknown = await (
      await fetch(`${fake.url}/repos/acme/widgets/pulls`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json();
    expect(everything).toHaveLength(2);
    fake.failNext({ method: 'GET', path: /\/pulls$/, status: 200, body: everything });
    const found = await provider.findPullRequestsByHead(WIDGETS, { branch: 'feature' });
    expect(found.map((pull) => pull.head.ref)).toEqual(['feature']);
  });

  it('lists every commit of a pull request, across pages, oldest first', async () => {
    const pull = fake.addPullRequest(widgets, { head: 'feature' });
    for (let index = 0; index < 150; index += 1) {
      fake.addCommit(pull, {
        message: `commit ${index}`,
        authorLogin: index === 0 ? null : 'octocat',
      });
    }
    const commits = await github().listPullRequestCommits(WIDGETS, 1);
    expect(commits).toHaveLength(150);
    expect(commits.map((commit) => commit.message)).toEqual(
      Array.from({ length: 150 }, (_, index) => `commit ${index}`),
    );
    expect(commits[0]).toEqual({
      sha: pull.commits[0]?.sha,
      message: 'commit 0',
      authorName: 'Mona Lisa',
      authorLogin: null,
      authoredAt: pull.commits[0]?.date,
      url: `${fake.origin}/acme/widgets/commit/${pull.commits[0]?.sha ?? ''}`,
    });
    expect(commits[1]?.authorLogin).toBe('octocat');
    expect(fake.requestsTo('GET', /\/commits$/).map((request) => request.query.page)).toEqual([
      undefined,
      '2',
    ]);
  });

  it('lists the check runs of a commit or a branch', async () => {
    const sha = fake.addBranch(widgets, 'feature/login');
    fake.addCheckRun(widgets, sha, { name: 'build', conclusion: 'failure' });
    fake.addCheckRun(widgets, sha, { name: 'lint', status: 'in_progress' });
    fake.addCheckRun(widgets, sha, { name: 'deploy', status: 'waiting' });
    fake.addCheckRun(widgets, sha, { name: 'scan', conclusion: 'a_conclusion_added_later' });
    // A re-run: only the latest run of a name counts.
    const rerun = fake.addCheckRun(widgets, sha, {
      name: 'build',
      conclusion: 'success',
      title: 'Build passed',
      summary: '42 tests',
      app: 'ci-app',
    });
    fake.addCheckRun(widgets, fake.addBranch(widgets, 'elsewhere'), { name: 'unrelated' });
    const provider = github();

    const runs = await provider.listCheckRuns(WIDGETS, sha);
    const byName = new Map(runs.map((run) => [run.name, run]));
    expect([...byName.keys()].sort()).toEqual(['build', 'deploy', 'lint', 'scan']);
    expect(byName.get('build')).toEqual({
      id: String(rerun.id),
      name: 'build',
      headSha: sha,
      status: 'completed',
      conclusion: 'success',
      app: 'ci-app',
      url: `${fake.origin}/acme/widgets/runs/${rerun.id}`,
      title: 'Build passed',
      summary: '42 tests',
      startedAt: rerun.startedAt,
      completedAt: rerun.completedAt,
    });
    expect(byName.get('lint')).toMatchObject({ status: 'in_progress', conclusion: null });
    expect(byName.get('deploy')).toMatchObject({ status: 'queued', conclusion: null });
    // Never a success by accident.
    expect(byName.get('scan')).toMatchObject({ status: 'completed', conclusion: 'unknown' });

    // By branch name, slash included.
    expect(await provider.listCheckRuns(WIDGETS, 'feature/login')).toEqual(runs);
    expect(await provider.listCheckRuns(WIDGETS, 'main')).toEqual([]);
    await failure(provider.listCheckRuns(WIDGETS, 'no-such-branch'), 'validation');
  });

  it('reads the checks of a pull request from its head commit', async () => {
    const pull = fake.addPullRequest(widgets, { head: 'feature/checks' });
    fake.addCheckRun(widgets, pull.head.sha, { name: 'build', conclusion: 'success' });
    fake.addStatus(widgets, pull.head.sha, { context: 'ci/lint', state: 'failure' });
    const provider = github();
    const details = await provider.getPullRequest(WIDGETS, pull.number);
    const validators: string[] = [];
    const checks = await provider.listPullRequestChecks(WIDGETS, details, {
      onCheckRunsValidator: (validator) => validators.push(`runs ${String(validator !== null)}`),
      onStatusValidator: (validator) => validators.push(`status ${String(validator !== null)}`),
    });
    expect(checks.checkRuns?.map((run) => run.name)).toEqual(['build']);
    expect(checks.status).toMatchObject({ sha: pull.head.sha, state: 'failure' });
    expect(validators).toEqual(['runs true', 'status true']);

    // A part the reader leaves out is not read, and reads null.
    const parts: string[] = [];
    const partial = await provider.listPullRequestChecks(WIDGETS, details, {
      readPart: (part, read) => {
        parts.push(part);
        return part === 'statuses' ? Promise.resolve(null) : read();
      },
    });
    expect(parts).toEqual(['checkRuns', 'statuses']);
    expect(partial.status).toBeNull();
    expect(
      await provider.listPullRequestChecks(WIDGETS, { number: 1, checksSource: { kind: 'none' } }),
    ).toEqual({ checkRuns: null, status: null });
  });

  it('lists more check runs than one page holds', async () => {
    const sha = fake.addBranch(widgets, 'feature');
    for (let index = 0; index < 130; index += 1) {
      fake.addCheckRun(widgets, sha, { name: `job-${index}` });
    }
    const runs = await github().listCheckRuns(WIDGETS, sha);
    expect(new Set(runs.map((run) => run.name)).size).toBe(130);
  });

  it('reads the combined status of a ref', async () => {
    const sha = fake.addBranch(widgets, 'feature');
    const provider = github();
    // No status at all is "pending" for GitHub.
    expect(await provider.getCombinedStatus(WIDGETS, sha)).toEqual({
      sha,
      state: 'pending',
      statuses: [],
    });

    fake.addStatus(widgets, sha, { context: 'ci/build', state: 'pending' });
    fake.addStatus(widgets, sha, {
      context: 'ci/build',
      state: 'success',
      description: 'Built',
      targetUrl: 'https://ci.example/1',
    });
    fake.addStatus(widgets, sha, { context: 'ci/lint', state: 'success' });
    const passing = await provider.getCombinedStatus(WIDGETS, 'feature');
    expect(passing.state).toBe('success');
    expect(passing.statuses).toEqual([
      {
        context: 'ci/build',
        state: 'success',
        description: 'Built',
        targetUrl: 'https://ci.example/1',
        updatedAt: expect.any(String) as string,
      },
      {
        context: 'ci/lint',
        state: 'success',
        description: null,
        targetUrl: null,
        updatedAt: expect.any(String) as string,
      },
    ]);

    fake.addStatus(widgets, sha, { context: 'ci/deploy', state: 'error' });
    fake.addStatus(widgets, sha, { context: 'ci/new', state: 'a_state_added_later' });
    const failing = await provider.getCombinedStatus(WIDGETS, sha);
    expect(failing.state).toBe('failure');
    expect(failing.statuses.map((status) => status.state)).toEqual([
      'success',
      'success',
      'error',
      'pending',
    ]);
  });

  it('reads a combined status with more contexts than one page holds', async () => {
    const sha = fake.addBranch(widgets, 'feature');
    for (let index = 0; index < 120; index += 1) {
      fake.addStatus(widgets, sha, { context: `ci/${index}`, state: 'success' });
    }
    const combined = await github().getCombinedStatus(WIDGETS, sha);
    expect(combined.state).toBe('success');
    expect(new Set(combined.statuses.map((status) => status.context)).size).toBe(120);
  });

  it('lists the reviews of a pull request', async () => {
    const pull = fake.addPullRequest(widgets, { head: 'feature' });
    const approved = fake.addReview(pull, { user: 'alice', state: 'APPROVED', body: 'Ship it' });
    fake.addReview(pull, { user: 'bob', state: 'CHANGES_REQUESTED' });
    fake.addReview(pull, { user: null, state: 'COMMENTED' });
    fake.addReview(pull, { user: 'carol', state: 'DISMISSED' });
    fake.addReview(pull, { user: 'dave', state: 'PENDING' });
    fake.addReview(pull, { user: 'erin', state: 'A_STATE_ADDED_LATER' });
    const reviews = await github().listReviews(WIDGETS, 1);
    expect(reviews.map((review) => [review.author, review.state])).toEqual([
      ['alice', 'approved'],
      ['bob', 'changes_requested'],
      [null, 'commented'],
      ['carol', 'dismissed'],
      ['dave', 'pending'],
      // Neither an approval nor a block.
      ['erin', 'commented'],
    ]);
    expect(reviews[0]).toEqual({
      id: String(approved.id),
      author: 'alice',
      state: 'approved',
      body: 'Ship it',
      commitSha: pull.head.sha,
      submittedAt: approved.submittedAt,
      url: `${fake.origin}/acme/widgets/pull/1#pullrequestreview-${approved.id}`,
    });
    expect(reviews[4]?.submittedAt).toBeNull();
  });

  it('lists the review comments of a pull request', async () => {
    const pull = fake.addPullRequest(widgets, { head: 'feature' });
    const review = fake.addReview(pull, { user: 'alice', state: 'CHANGES_REQUESTED' });
    const first = fake.addReviewComment(pull, {
      user: 'alice',
      body: 'This leaks.',
      path: 'src/a.ts',
      line: 12,
      reviewId: review.id,
    });
    fake.addReviewComment(pull, {
      user: 'worker[bot]',
      body: 'Fixed.',
      path: 'src/a.ts',
      line: null,
      side: 'LEFT',
      inReplyToId: first.id,
    });
    const comments = await github().listReviewComments(WIDGETS, 1);
    expect(comments).toEqual([
      {
        id: String(first.id),
        reviewId: String(review.id),
        inReplyToId: null,
        author: 'alice',
        body: 'This leaks.',
        path: 'src/a.ts',
        line: 12,
        side: 'right',
        commitSha: pull.head.sha,
        diffHunk: '@@ -1 +1 @@',
        createdAt: first.createdAt,
        updatedAt: first.updatedAt,
        url: `${fake.origin}/acme/widgets/pull/1#discussion_r${first.id}`,
      },
      expect.objectContaining({
        reviewId: null,
        inReplyToId: String(first.id),
        author: 'worker[bot]',
        line: null,
        side: 'left',
      }),
    ]);
  });

  it('refuses invalid numbers and refs before any request', async () => {
    const provider = github();
    for (const number of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await failure(provider.getPullRequest(WIDGETS, number), 'validation');
      await failure(provider.listReviews(WIDGETS, number), 'validation');
    }
    for (const ref of ['', '.', '..', 'a b', 'a\nb', 'a\u0000b', 'x'.repeat(256)]) {
      await failure(provider.listCheckRuns(WIDGETS, ref), 'validation');
      await failure(provider.getCombinedStatus(WIDGETS, ref), 'validation');
      await failure(provider.findPullRequestsByHead(WIDGETS, { branch: ref }), 'validation');
    }
    expect(fake.requests).toHaveLength(0);
  });

  it('fails on an answer of another shape, naming fields only', async () => {
    fake.failNext({
      method: 'GET',
      path: /\/pulls\/1$/,
      status: 200,
      body: { number: 'one', title: 'synthetic-sensitive-title' },
    });
    const error = await failure(github().getPullRequest(WIDGETS, 1), 'server');
    expect(error.message).toMatch(
      /^GitHub answered an unexpected pull request \(fields: id, number, /,
    );
    expect(error.message).not.toContain('synthetic-sensitive-title');
  });

  it('stops when the caller aborts', async () => {
    const controller = new AbortController();
    controller.abort();
    await failure(github().getRepository(WIDGETS, { signal: controller.signal }), 'transport');
  });
});

describe('GitHubGitHostProvider: merging a pull request', () => {
  function openPull(changes: Partial<FakePullRequest> = {}): FakePullRequest {
    fake.addBranch(widgets, 'feature');
    const pull = fake.addPullRequest(widgets, { head: 'feature', mergeable: true });
    Object.assign(pull, changes);
    return pull;
  }

  async function refusal(call: Promise<unknown>, reason: string): Promise<GitHostMergeRefusal> {
    const error = await call.then(
      () => {
        throw new Error('expected the merge to be refused');
      },
      (caught: unknown) => caught,
    );
    if (!(error instanceof GitHostMergeRefusal)) throw error;
    expect(error.reason).toBe(reason);
    return error;
  }

  it('merges the expected head with the method, with a contents and pull request token', async () => {
    const pull = openPull();
    const merged = await github().mergePullRequest(WIDGETS, pull.number, {
      method: 'squash',
      expectedHeadSha: pull.head.sha,
      title: 'feat: the thing (#1)',
    });
    expect(merged.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(pull.merged).toBe(true);
    expect(fake.requestsTo('PUT', /\/pulls\/1\/merge$/)[0]?.body).toEqual({
      sha: pull.head.sha,
      merge_method: 'squash',
      commit_title: 'feat: the thing (#1)',
    });
    expect(permissionsUsed('PUT', /\/pulls\/1\/merge$/)).toEqual([
      { metadata: 'read', contents: 'write', pull_requests: 'write' },
    ]);
  });

  it('refuses a head that moved (409)', async () => {
    const pull = openPull();
    const error = await refusal(
      github().mergePullRequest(WIDGETS, pull.number, {
        method: 'merge',
        expectedHeadSha: 'a'.repeat(40),
      }),
      'head_moved',
    );
    expect(error.status).toBe(409);
    expect(pull.merged).toBe(false);
  });

  it('refuses a pull request that cannot merge (405)', async () => {
    const pull = openPull({ mergeable: false });
    await refusal(
      github().mergePullRequest(WIDGETS, pull.number, {
        method: 'merge',
        expectedHeadSha: pull.head.sha,
      }),
      'not_mergeable',
    );
  });

  it('refuses a method the repository does not allow (405)', async () => {
    widgets.mergeMethods = { squash: false, merge: true, rebase: true };
    const pull = openPull();
    const error = await refusal(
      github().mergePullRequest(WIDGETS, pull.number, {
        method: 'squash',
        expectedHeadSha: pull.head.sha,
      }),
      'method_not_allowed',
    );
    expect(error.message).toContain('Squash merges are not allowed');
  });

  it('asks for workflows only for a pull request that changes a workflow file', async () => {
    installation.permissions.workflows = 'write';
    const pull = openPull({ changesWorkflows: true });
    await github().mergePullRequest(WIDGETS, pull.number, {
      method: 'merge',
      expectedHeadSha: pull.head.sha,
    });
    expect(pull.merged).toBe(true);
    expect(permissionsUsed('PUT', /\/pulls\/1\/merge$/)).toEqual([
      { metadata: 'read', contents: 'write', pull_requests: 'write' },
      { metadata: 'read', contents: 'write', pull_requests: 'write', workflows: 'write' },
    ]);
  });

  it('says the App lacks workflows when it cannot get that permission', async () => {
    const pull = openPull({ changesWorkflows: true });
    const error = await refusal(
      github().mergePullRequest(WIDGETS, pull.number, {
        method: 'merge',
        expectedHeadSha: pull.head.sha,
      }),
      'forbidden',
    );
    expect(error.message).toContain('Workflows: write');
    expect(pull.merged).toBe(false);
  });

  it('never repeats a merge whose answer failed', async () => {
    const pull = openPull();
    fake.failNext({ method: 'PUT', path: /\/merge$/, status: 502 });
    await failure(
      github().mergePullRequest(WIDGETS, pull.number, {
        method: 'merge',
        expectedHeadSha: pull.head.sha,
      }),
      'server',
    );
    expect(fake.requestsTo('PUT', /\/merge$/)).toHaveLength(1);
  });

  it('refuses an invalid SHA without asking GitHub', async () => {
    const pull = openPull();
    await failure(
      github().mergePullRequest(WIDGETS, pull.number, { method: 'merge', expectedHeadSha: 'x' }),
      'validation',
    );
    expect(fake.requestsTo('PUT', /\/merge$/)).toHaveLength(0);
  });

  it('reads the author of a commit, null when no account is linked to it', async () => {
    const pull = openPull();
    widgets.commitAuthors = new Map<string, string | null>([
      [pull.head.sha, 'mona'],
      ['d'.repeat(40), null],
    ]);
    expect(await github().readCommitAuthor(WIDGETS, pull.head.sha)).toBe('mona');
    expect(await github().readCommitAuthor(WIDGETS, 'd'.repeat(40))).toBeNull();
    await failure(github().readCommitAuthor(WIDGETS, 'e'.repeat(40)), 'not_found');
    await failure(github().readCommitAuthor(WIDGETS, 'HEAD'), 'validation');
  });

  it('reads the merge methods the repository allows', async () => {
    widgets.mergeMethods = { squash: true, merge: false, rebase: true };
    expect(await github().readMergeMethods(WIDGETS)).toEqual(['squash', 'rebase']);
  });

  it('reads no merge methods when the App cannot push', async () => {
    installation.permissions = { metadata: 'read', pull_requests: 'read' };
    expect(await github().readMergeMethods(WIDGETS)).toBeNull();
  });
});

describe('GitHubGitHostProvider: opening a pull request', () => {
  it('opens a pull request', async () => {
    const sha = fake.addBranch(widgets, 'ao/task/root');
    const created = await github().createPullRequest(WIDGETS, {
      title: 'feat: the thing',
      head: 'ao/task/root',
      base: 'main',
      body: '## What changed\n\nThe thing.',
      draft: true,
    });
    expect(created).toMatchObject({
      number: 1,
      title: 'feat: the thing',
      body: '## What changed\n\nThe thing.',
      state: 'open',
      draft: true,
      head: { ref: 'ao/task/root', sha, repository: WIDGETS },
      base: { ref: 'main', repository: WIDGETS },
      // Not computed yet on a new pull request.
      mergeability: { mergeable: null, state: 'unknown' },
    });
    expect(widgets.pulls).toHaveLength(1);
    expect(fake.requestsTo('POST', /\/pulls$/)[0]?.body).toEqual({
      title: 'feat: the thing',
      head: 'ao/task/root',
      base: 'main',
      body: '## What changed\n\nThe thing.',
      draft: true,
    });
  });

  it('fails with validation for an existing pull request or a missing branch', async () => {
    fake.addBranch(widgets, 'feature');
    const provider = github();
    const input = { title: 'A change', head: 'feature', base: 'main' };
    await provider.createPullRequest(WIDGETS, input);
    const duplicate = await failure(provider.createPullRequest(WIDGETS, input), 'validation');
    expect(duplicate.status).toBe(422);
    expect(duplicate.message).toContain('A pull request already exists for acme:feature.');
    await failure(provider.createPullRequest(WIDGETS, { ...input, head: 'missing' }), 'validation');
    await failure(provider.createPullRequest(WIDGETS, { ...input, base: 'missing' }), 'validation');
    expect(widgets.pulls).toHaveLength(1);

    const posts = fake.requestsTo('POST', /\/pulls$/).length;
    await failure(provider.createPullRequest(WIDGETS, { ...input, title: '  ' }), 'validation');
    await failure(provider.createPullRequest(WIDGETS, { ...input, head: 'a b' }), 'validation');
    expect(fake.requestsTo('POST', /\/pulls$/)).toHaveLength(posts);
  });

  it('does not send the creation twice when the host fails', async () => {
    fake.addBranch(widgets, 'feature');
    fake.failNext({ method: 'POST', path: /\/pulls$/, status: 502 });
    const provider = github();
    await failure(
      provider.createPullRequest(WIDGETS, { title: 'A change', head: 'feature', base: 'main' }),
      'server',
    );
    expect(fake.requestsTo('POST', /\/pulls$/)).toHaveLength(1);
    expect(widgets.pulls).toHaveLength(0);
  });
});

describe('GitHubGitHostProvider: least privilege and renewal', () => {
  beforeEach(() => {
    const pull = fake.addPullRequest(widgets, { head: 'feature' });
    fake.addCommit(pull, { message: 'one' });
    fake.addReview(pull, { user: 'alice', state: 'APPROVED' });
    fake.addReviewComment(pull, { user: 'alice', body: 'Nit.', path: 'a.ts' });
    fake.addCheckRun(widgets, pull.head.sha, { name: 'build' });
    fake.addStatus(widgets, pull.head.sha, { context: 'ci', state: 'success' });
    fake.addBranch(widgets, 'next');
  });

  it('makes every call with a token for that repository and the one permission it needs', async () => {
    const provider = github();
    const sha = widgets.pulls[0]?.head.sha ?? '';
    await provider.getRepository(WIDGETS);
    await provider.getPullRequest(WIDGETS, 1);
    await provider.findPullRequestsByHead(WIDGETS, { branch: 'feature' });
    await provider.listPullRequestCommits(WIDGETS, 1);
    await provider.listReviews(WIDGETS, 1);
    await provider.listReviewComments(WIDGETS, 1);
    await provider.listCheckRuns(WIDGETS, sha);
    await provider.getCombinedStatus(WIDGETS, sha);
    await provider.createPullRequest(WIDGETS, { title: 'Next', head: 'next', base: 'main' });

    const read = { pull_requests: 'read', metadata: 'read' };
    expect(permissionsUsed('GET', /^\/repos\/acme\/widgets$/)).toEqual([{ metadata: 'read' }]);
    expect(permissionsUsed('GET', /\/pulls\/1$/)).toEqual([read]);
    expect(permissionsUsed('GET', /\/pulls$/)).toEqual([read]);
    expect(permissionsUsed('GET', /\/pulls\/1\/commits$/)).toEqual([read]);
    expect(permissionsUsed('GET', /\/pulls\/1\/reviews$/)).toEqual([read]);
    expect(permissionsUsed('GET', /\/pulls\/1\/comments$/)).toEqual([read]);
    expect(permissionsUsed('GET', /\/check-runs$/)).toEqual([{ checks: 'read', metadata: 'read' }]);
    expect(permissionsUsed('GET', /\/status$/)).toEqual([{ statuses: 'read', metadata: 'read' }]);
    expect(permissionsUsed('POST', /\/pulls$/)).toEqual([
      { pull_requests: 'write', metadata: 'read' },
    ]);
    // One token per permission set, reused across calls; none can write content.
    expect(fake.tokens).toHaveLength(5);
    expect(fake.tokens.some((token) => 'contents' in token.permissions)).toBe(false);
  });

  it('keeps working on what the App may do when it lacks another permission', async () => {
    delete installation.permissions.checks;
    const provider = github();
    const sha = widgets.pulls[0]?.head.sha ?? '';
    const error = await failure(provider.listCheckRuns(WIDGETS, sha), 'forbidden');
    expect(error.message).toContain('lacks the permission checks: read');
    expect((await provider.getPullRequest(WIDGETS, 1)).number).toBe(1);
    expect((await provider.getCombinedStatus(WIDGETS, sha)).state).toBe('success');
  });

  it('polls for free: unchanged data costs no rate limit quota', async () => {
    const provider = github();
    const sha = widgets.pulls[0]?.head.sha ?? '';
    const poll = async (): Promise<unknown[]> => [
      await provider.getPullRequest(WIDGETS, 1),
      await provider.listPullRequestCommits(WIDGETS, 1),
      await provider.listCheckRuns(WIDGETS, sha),
      await provider.getCombinedStatus(WIDGETS, sha),
      await provider.listReviews(WIDGETS, 1),
      await provider.listReviewComments(WIDGETS, 1),
    ];
    const first = await poll();
    const quota = fake.rateLimit.remaining;
    const requests = fake.requests.length;

    const second = await poll();
    expect(second).toEqual(first);
    expect(fake.requests.slice(requests).map((request) => request.status)).toEqual([
      304, 304, 304, 304, 304, 304,
    ]);
    expect(fake.rateLimit.remaining).toBe(quota);

    // A change is seen at once, and only what changed is downloaded again.
    fake.addCheckRun(widgets, sha, { name: 'deploy', status: 'in_progress' });
    const before = fake.requests.length;
    const third = await poll();
    expect(third[2]).toHaveLength(2);
    expect(fake.requests.slice(before).map((request) => request.status)).toEqual([
      304, 304, 200, 304, 304, 304,
    ]);
    expect(fake.rateLimit.remaining).toBe(quota - 1);
  });

  it('reports the validator of each answer: the same until the answer changes', async () => {
    const provider = github();
    const pull = widgets.pulls[0]!;
    const sha = pull.head.sha;
    for (let index = 0; index < 120; index += 1) fake.addCommit(pull, { message: `c${index}` });
    const poll = async (): Promise<Record<string, string | null | undefined>> => {
      const seen: Record<string, string | null | undefined> = {};
      const report = (part: string) => ({
        onValidator: (validator: string | null) => {
          expect(part in seen, `${part} reported once`).toBe(false);
          seen[part] = validator;
        },
      });
      await provider.getRepository(WIDGETS, report('repository'));
      await provider.getPullRequest(WIDGETS, 1, report('pull'));
      await provider.listPullRequestCommits(WIDGETS, 1, report('commits'));
      await provider.listCheckRuns(WIDGETS, sha, report('checkRuns'));
      await provider.getCombinedStatus(WIDGETS, sha, report('status'));
      await provider.listReviews(WIDGETS, 1, report('reviews'));
      await provider.listReviewComments(WIDGETS, 1, report('comments'));
      await provider.findPullRequestsByHead(WIDGETS, { branch: pull.head.ref }, report('byHead'));
      return seen;
    };
    const first = await poll();
    expect(Object.keys(first)).toHaveLength(8);
    for (const validator of Object.values(first)) expect(validator).toMatch(/^W\/"/);
    // Two pages of commits: one ETag per page.
    expect(first.commits?.split(' ')).toHaveLength(2);

    // Revalidated answers (304) report the validator of the copy they confirm.
    expect(await poll()).toEqual(first);

    fake.addReview(pull, { user: 'reviewer', state: 'APPROVED' });
    fake.addCommit(pull, { message: 'one more' });
    const third = await poll();
    expect(third.reviews).not.toBe(first.reviews);
    expect(third.commits).not.toBe(first.commits);
    // The pull request counts its commits; the other answers did not change.
    expect(third.pull).not.toBe(first.pull);
    expect({ ...third, reviews: '', commits: '', pull: '' }).toEqual({
      ...first,
      reviews: '',
      commits: '',
      pull: '',
    });
  });

  it('reports no validator for an operation that fails', async () => {
    const provider = github();
    const seen: (string | null)[] = [];
    const options = { onValidator: (validator: string | null) => seen.push(validator) };
    await failure(provider.getPullRequest(WIDGETS, 404, options), 'not_found');
    fake.failNext({ path: /\/reviews$/, status: 500, times: 4 });
    await failure(provider.listReviews(WIDGETS, 1, options), 'server');
    expect(seen).toEqual([]);
  });

  it('replaces a token the host rejects, once', async () => {
    const provider = github();
    await provider.getPullRequest(WIDGETS, 1);
    const first = fake.tokens[0]?.token ?? '';
    fake.revokeToken(first);

    expect((await provider.getPullRequest(WIDGETS, 1)).number).toBe(1);
    expect(fake.tokens).toHaveLength(2);
    // The answer cache is kept per scope, not per token: it survives the change.
    expect(fake.requestsTo('GET', /\/pulls\/1$/).map((request) => request.status)).toEqual([
      200, 401, 304,
    ]);
    const used = fake.requestsTo('GET', /\/pulls\/1$/).map((request) => request.token);
    expect(used[1]).toBeNull();
    expect(used[2]).toBe(fake.tokens[1]?.token);

    // A host that keeps rejecting: one new token, then the error.
    fake.failNext({ method: 'GET', path: /\/pulls\/1$/, status: 401, times: 5 });
    const error = await failure(provider.getPullRequest(WIDGETS, 1), 'unauthorized');
    expect(error.status).toBe(401);
    expect(fake.tokens).toHaveLength(3);
    expect(fake.requestsTo('GET', /\/pulls\/1$/)).toHaveLength(5);
  });

  it('recovers its own calls after another repository took the name', async () => {
    const provider = github();
    const sha = widgets.pulls[0]?.head.sha ?? '';
    // Warm the token of every kind of call on the original repository.
    expect((await provider.getRepository(WIDGETS)).id).toBe(String(widgets.id));
    expect((await provider.getPullRequest(WIDGETS, 1)).title).toBe('Changes from feature');
    expect(await provider.listCheckRuns(WIDGETS, sha)).toHaveLength(1);
    const before = fake.tokens.length;

    // Within the hour: the repository is renamed and a new one takes its name.
    widgets.name = 'widgets-archive';
    const replacement = fake.addRepository({ owner: 'acme', name: 'widgets' });
    const head = fake.addBranch(replacement, 'topic');
    fake.addPullRequest(replacement, { head: 'topic', title: 'In the new repository' });
    fake.addCheckRun(replacement, head, { name: 'new-build' });
    fake.addBranch(replacement, 'next');

    // Each call notices, with one identity check, and goes on with a new token.
    expect((await provider.getRepository(WIDGETS)).id).toBe(String(replacement.id));
    expect((await provider.getPullRequest(WIDGETS, 1)).title).toBe('In the new repository');
    expect((await provider.listCheckRuns(WIDGETS, head)).map((run) => run.name)).toEqual([
      'new-build',
    ]);
    const created = await provider.createPullRequest(WIDGETS, {
      title: 'Next',
      head: 'next',
      base: 'main',
    });
    expect(created.number).toBe(2);
    expect(replacement.pulls).toHaveLength(2);
    expect(widgets.pulls).toHaveLength(1);
    for (const token of fake.tokens.slice(before)) {
      expect(token.repositoryIds).toEqual([replacement.id]);
    }
    // And the calls after that are ordinary again.
    const requests = fake.requests.length;
    await provider.getPullRequest(WIDGETS, 1);
    expect(fake.requests.slice(requests).map((request) => request.status)).toEqual([304]);
  });

  it('still reports a missing object as not found, after one identity check', async () => {
    const provider = github();
    await provider.getPullRequest(WIDGETS, 1);
    fake.requests.length = 0;
    const error = await failure(provider.getPullRequest(WIDGETS, 99), 'not_found');
    expect(error.status).toBe(404);
    expect(fake.requests.map((request) => [request.path, request.status])).toEqual([
      ['/repos/acme/widgets/pulls/99', 404],
      ['/repos/acme/widgets', 200],
    ]);
    // The same token: nothing was thrown away, nothing was issued.
    expect(fake.tokens).toHaveLength(1);
    fake.requests.length = 0;
    await failure(provider.getPullRequest(WIDGETS, 99), 'not_found');
    expect(fake.requests.map((request) => request.status)).toEqual([404, 304]);
    expect((await provider.getPullRequest(WIDGETS, 1)).number).toBe(1);
    expect(fake.tokens).toHaveLength(1);
  });

  it('reports not found once, without a loop, when the new token changes nothing', async () => {
    const provider = github();
    await provider.getPullRequest(WIDGETS, 1);
    // The name now leads to a repository the App is not installed on.
    widgets.name = 'widgets-archive';
    fake.addRepository({ owner: 'acme', name: 'widgets', installed: false });
    fake.requests.length = 0;
    await failure(provider.getPullRequest(WIDGETS, 1), 'not_found');
    expect(fake.requests.map((request) => [request.path, request.status])).toEqual([
      ['/repos/acme/widgets/pulls/1', 404],
      ['/repos/acme/widgets', 404],
      ['/repos/acme/widgets/installation', 404],
    ]);
  });

  it('reports a failed identity check instead of a doubtful not found', async () => {
    const provider = github({ http: { maxRetries: 0 } });
    await provider.getPullRequest(WIDGETS, 1);
    fake.failNext({ method: 'GET', path: /^\/repos\/acme\/widgets$/, status: 503 });
    await failure(provider.getPullRequest(WIDGETS, 99), 'server');
  });

  it('renews its own tokens before they expire', async () => {
    const provider = github();
    await provider.getPullRequest(WIDGETS, 1);
    fake.advance(58 * MINUTE);
    await provider.getPullRequest(WIDGETS, 1);
    expect(fake.tokens).toHaveLength(2);
    const calls = fake.requestsTo('GET', /\/pulls\/1$/);
    expect(calls.map((request) => request.status)).toEqual([200, 304]);
    expect(calls.map((request) => request.token)).toEqual([
      fake.tokens[0]?.token,
      fake.tokens[1]?.token,
    ]);
  });
});

describe('editing a pull request', () => {
  it('refuses a draft change GitHub Enterprise Server cannot make, before writing anything', async () => {
    await fake.close();
    fake = await FakeGitHub.start({ basePath: '/api/v3' });
    fake.addInstallation({ account: 'acme' });
    const repository = fake.addRepository({ owner: 'acme', name: 'widgets' });
    fake.addBranch(repository, 'feature');
    const pull = fake.addPullRequest(repository, { head: 'feature', title: 'Before' });
    const error = await github()
      .updatePullRequest(WIDGETS, pull.number, { title: 'After', draft: true })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitHostError);
    expect((error as GitHostError).kind).toBe('validation');
    expect(error).not.toBeInstanceOf(GitHostPartialUpdate);
    expect(pull.title).toBe('Before');
    expect(fake.requestsTo('PATCH', /\/pulls\/\d+$/)).toEqual([]);
  });

  it('says when the text changed but the draft state did not', async () => {
    fake.addBranch(widgets, 'feature');
    const pull = fake.addPullRequest(widgets, { head: 'feature', title: 'Before' });
    fake.failNext({ method: 'POST', path: /^\/graphql$/, status: 502, times: 5 });
    const error = await github()
      .updatePullRequest(WIDGETS, pull.number, { title: 'After', draft: true })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitHostPartialUpdate);
    expect((error as Error).message).toMatch(/title and description were changed/);
    expect(pull.title).toBe('After');
    expect(pull.draft).toBe(false);
  });
});
