import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  canReuseGitCredential,
  commitSubject,
  consistentPushedCommits,
  decideGitCredential,
  GIT_CREDENTIAL_ERROR_CODES,
  GIT_CREDENTIAL_ERROR_HTTP_STATUS,
  GIT_CREDENTIAL_FRESH_INTERVAL_MS,
  GIT_CREDENTIAL_MIN_VALIDITY_MS,
  type GitCredentialSessionInput,
  type HeldGitCredential,
  GitCommitSummarySchema,
  GitCredentialErrorSchema,
  GitCredentialRequestSchema,
  GitCredentialResponseSchema,
  GitRefNameSchema,
  GitRefTextSchema,
  GitShaSchema,
  isGitCredentialUsable,
  isRetryableGitCredentialError,
  isSafeGitRefName,
  MAX_COMMIT_SUBJECT_LENGTH,
  MAX_GIT_CREDENTIAL_LENGTH,
  MAX_GIT_REF_LENGTH,
  MIN_SECRET_LENGTH,
  mustEvictGitCredential,
  parseRunnerMessage,
  parseServerMessage,
  PUSHED_COMMIT_PATCH_ID_ARGS,
  PushedCommitSchema,
  repositoryKey,
  runnerGitCredentialPath,
  sameRepository,
  SecretRedactor,
  SESSION_STATUSES,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const SHA1 = '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d';
const SHA256 = `${SHA1}${'0'.repeat(24)}`;
const REPO = 'https://github.com/octocat/Hello-World.git';
// A made-up value in the shape of an installation token; not a credential.
const TOKEN = 'synthetic-installation-token-0001';

describe('commit ids', () => {
  it.each([
    [SHA1, true],
    [SHA256, true],
    [SHA1.toUpperCase(), false],
    [SHA1.slice(0, 39), false],
    [`${SHA1}0`, false],
    ['065ae1e', false],
    ['', false],
    [`${SHA1.slice(0, 39)}g`, false],
  ])('%j is a commit id: %s', (value, valid) => {
    expect(GitShaSchema.safeParse(value).success).toBe(valid);
  });
});

describe('branch names', () => {
  it.each([
    ['main', true],
    ['orch/elf-run/root', true],
    ['feature/#123', true],
    ['release-1.2.x', true],
    ['déploiement', true],
    ['a'.repeat(MAX_GIT_REF_LENGTH), true],
    ['a'.repeat(MAX_GIT_REF_LENGTH + 1), false],
    ['', false],
    ['-rf', false],
    ['--upload-pack=touch /tmp/x', false],
    ['a b', false],
    ['a\tb', false],
    ['a\nb', false],
    ['a\x7fb', false],
    ['a..b', false],
    ['a@{b', false],
    ['@', false],
    ['a~1', false],
    ['a^', false],
    ['a:b', false],
    ['a?', false],
    ['a*', false],
    ['a[b', false],
    ['a\\b', false],
    ['/a', false],
    ['a/', false],
    ['a//b', false],
    ['a/.b', false],
    ['.a', false],
    ['a.lock', false],
    ['a.lock/b', false],
    ['a.', false],
  ])('%j is safe to hand to git: %s', (name, safe) => {
    expect(isSafeGitRefName(name)).toBe(safe);
    expect(GitRefNameSchema.safeParse(name).success).toBe(safe);
  });

  it('accepts any non-empty bounded text for display, a redacted name included', () => {
    expect(GitRefTextSchema.parse('orch/[redacted]/root')).toBe('orch/[redacted]/root');
    expect(GitRefTextSchema.parse('-rf')).toBe('-rf');
    expect(GitRefTextSchema.safeParse('').success).toBe(false);
    expect(GitRefTextSchema.safeParse('a'.repeat(MAX_GIT_REF_LENGTH + 1)).success).toBe(false);
  });
});

describe('commit subjects', () => {
  it('keeps the first line, trimmed', () => {
    expect(commitSubject('fix: limit attempts\n\nThe answer is a multiple of ten.')).toBe(
      'fix: limit attempts',
    );
    expect(commitSubject('  spaced  \r\nbody')).toBe('spaced');
    expect(commitSubject('')).toBe('');
    expect(commitSubject('\nsecond line only')).toBe('');
  });

  it('cuts a long subject without splitting a surrogate pair', () => {
    const subject = commitSubject(`${'a'.repeat(MAX_COMMIT_SUBJECT_LENGTH - 1)}😀 tail`);
    expect(subject).toBe('a'.repeat(MAX_COMMIT_SUBJECT_LENGTH - 1));
    expect(commitSubject('b'.repeat(500))).toHaveLength(MAX_COMMIT_SUBJECT_LENGTH);
  });

  it('validates a commit summary', () => {
    const commit = { sha: SHA1, subject: 'feat: x', authoredAt: '2026-12-10T22:00:00.000Z' };
    expect(GitCommitSummarySchema.parse(commit)).toEqual(commit);
    expect(GitCommitSummarySchema.parse({ ...commit, subject: '', authoredAt: null })).toEqual({
      ...commit,
      subject: '',
      authoredAt: null,
    });
    expect(GitCommitSummarySchema.safeParse({ ...commit, sha: 'main' }).success).toBe(false);
    expect(
      GitCommitSummarySchema.safeParse({
        ...commit,
        subject: 'x'.repeat(MAX_COMMIT_SUBJECT_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(GitCommitSummarySchema.safeParse({ ...commit, authoredAt: 'yesterday' }).success).toBe(
      false,
    );
  });
});

describe('repository identity', () => {
  it.each([
    ['https://github.com/octocat/Hello-World.git', 'github.com/octocat/hello-world'],
    ['https://github.com/octocat/Hello-World', 'github.com/octocat/hello-world'],
    ['https://GitHub.com/Octocat/hello-world/', 'github.com/octocat/hello-world'],
    ['https://github.com/octocat/Hello-World.git/', 'github.com/octocat/hello-world'],
    ['https://github.com:443/octocat/Hello-World.GIT', 'github.com/octocat/hello-world'],
    ['https://git.example.com:8443/group/sub/repo.git', 'git.example.com:8443/group/sub/repo'],
  ])('%s has the key %s', (url, key) => {
    expect(repositoryKey(url)).toBe(key);
  });

  it.each([
    'http://github.com/octocat/Hello-World.git',
    'git@github.com:octocat/Hello-World.git',
    'ssh://git@github.com/octocat/Hello-World.git',
    'https://user:secret@github.com/octocat/Hello-World.git',
    'https://token@github.com/octocat/Hello-World.git',
    'https://github.com/octocat/Hello-World.git?ref=main',
    'https://github.com/octocat/Hello-World.git#readme',
    'https://github.com//octocat/Hello-World.git',
    'https://github.com/',
    'https://github.com',
    'not a url',
    '',
  ])('%j has no key', (url) => {
    expect(repositoryKey(url)).toBeNull();
  });

  it('compares repositories by key, and never equates two hosts', () => {
    expect(sameRepository(REPO, 'https://github.com/OCTOCAT/hello-world')).toBe(true);
    expect(sameRepository(REPO, 'https://github.com/octocat/Other.git')).toBe(false);
    expect(sameRepository(REPO, 'https://github.com/octocat/Hello-World.git/extra')).toBe(false);
    expect(sameRepository(REPO, 'https://github.com.evil.example/octocat/Hello-World.git')).toBe(
      false,
    );
    expect(sameRepository(REPO, 'https://evil.example/github.com/octocat/Hello-World.git')).toBe(
      false,
    );
    expect(sameRepository(REPO, 'https://github.com:8443/octocat/Hello-World.git')).toBe(false);
    expect(sameRepository('not a url', 'not a url')).toBe(false);
    expect(sameRepository(REPO, 'https://github.com/octocat%2FHello-World.git')).toBe(false);
  });
});

describe('git credential route', () => {
  it('builds the path from a session id only', () => {
    expect(runnerGitCredentialPath(ID)).toBe(`/api/runner/sessions/${ID}/git-credential`);
    expect(() => runnerGitCredentialPath('../../auth/me')).toThrow();
    expect(() => runnerGitCredentialPath('')).toThrow();
  });

  it('validates a request', () => {
    const request = { requestId: ID, operation: 'push', repoUrl: REPO };
    expect(GitCredentialRequestSchema.parse(request)).toEqual({ ...request, fresh: false });
    expect(GitCredentialRequestSchema.parse({ ...request, fresh: true })).toEqual({
      ...request,
      fresh: true,
    });
    expect(GitCredentialRequestSchema.safeParse({ ...request, fresh: 'yes' }).success).toBe(false);
    expect(GitCredentialRequestSchema.safeParse({ ...request, fresh: null }).success).toBe(false);
    expect(GitCredentialRequestSchema.parse({ ...request, operation: 'fetch' }).operation).toBe(
      'fetch',
    );
    for (const invalid of [
      { ...request, operation: 'admin' },
      { ...request, requestId: 'r1' },
      { ...request, repoUrl: 'http://github.com/octocat/Hello-World.git' },
      { ...request, repoUrl: 'https://user:secret@github.com/octocat/Hello-World.git' },
      { ...request, repoUrl: 'https://127.0.0.1/octocat/Hello-World.git' },
      { requestId: ID, operation: 'push' },
      { operation: 'push', repoUrl: REPO },
    ]) {
      expect(GitCredentialRequestSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('has no field that selects a repository other than by comparison', () => {
    const parsed = GitCredentialRequestSchema.parse({
      requestId: ID,
      operation: 'fetch',
      repoUrl: REPO,
      repository: { owner: 'other', name: 'private' },
      permissions: { contents: 'write', workflows: 'write' },
    });
    expect(Object.keys(parsed).sort()).toEqual(['fresh', 'operation', 'repoUrl', 'requestId']);
  });

  it('validates a credential', () => {
    const credential = {
      requestId: ID,
      username: 'x-access-token',
      token: TOKEN,
      expiresAt: '2026-12-10T23:00:00.000Z',
    };
    expect(GitCredentialResponseSchema.parse(credential)).toEqual(credential);
    for (const invalid of [
      { ...credential, token: 'x'.repeat(MIN_SECRET_LENGTH - 1) },
      { ...credential, token: '' },
      { ...credential, token: 'x'.repeat(MAX_GIT_CREDENTIAL_LENGTH + 1) },
      { ...credential, token: `${TOKEN}\nhost=evil.example` },
      { ...credential, token: `${TOKEN}\r` },
      { ...credential, token: `${TOKEN}\0` },
      { ...credential, username: '' },
      { ...credential, username: 'x-access-token\npassword=other' },
      { ...credential, expiresAt: 'in an hour' },
      { requestId: ID, username: 'x-access-token', token: TOKEN },
      { username: 'x-access-token', token: TOKEN, expiresAt: credential.expiresAt },
    ]) {
      expect(GitCredentialResponseSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('never accepts a token the redactor would ignore', () => {
    const shortest = 'x'.repeat(MIN_SECRET_LENGTH);
    const credential = GitCredentialResponseSchema.parse({
      requestId: ID,
      username: 'x-access-token',
      token: shortest,
      expiresAt: '2026-12-10T23:00:00.000Z',
    });
    const redactor = new SecretRedactor();
    redactor.add(credential.token);
    expect(redactor.redact(`remote: https://x-access-token:${shortest}@github.com/o/r`)).toBe(
      'remote: https://x-access-token:[redacted]@github.com/o/r',
    );
  });

  it('is not a WebSocket message: no frame can carry a credential', () => {
    const response = {
      type: 'git.credential.response',
      requestId: ID,
      username: 'x-access-token',
      token: TOKEN,
      expiresAt: '2026-12-10T23:00:00.000Z',
    };
    expect(() => parseServerMessage(JSON.stringify(response))).toThrow();
    expect(() =>
      parseRunnerMessage(JSON.stringify({ ...response, type: 'git.credential.request' })),
    ).toThrow();
  });

  it('maps every error code to an HTTP status', () => {
    expect(Object.keys(GIT_CREDENTIAL_ERROR_HTTP_STATUS).sort()).toEqual(
      [...GIT_CREDENTIAL_ERROR_CODES].sort(),
    );
    expect(GIT_CREDENTIAL_ERROR_HTTP_STATUS).toMatchObject({
      unauthorized: 401,
      not_found: 404,
      session_closed: 410,
      repository_mismatch: 403,
      forbidden: 403,
      not_configured: 501,
      rate_limited: 429,
    });
    for (const status of Object.values(GIT_CREDENTIAL_ERROR_HTTP_STATUS)) {
      expect(status).toBeGreaterThanOrEqual(400);
    }
  });

  it('validates an error body, with its defaults', () => {
    const body = {
      statusCode: 429,
      error: 'Too Many Requests',
      message: 'Rate limited',
      code: 'rate_limited',
    };
    expect(GitCredentialErrorSchema.parse(body)).toEqual({
      ...body,
      requestId: null,
      retryAt: null,
    });
    expect(
      GitCredentialErrorSchema.parse({
        ...body,
        requestId: ID,
        retryAt: '2026-12-10T23:00:00.000Z',
      }),
    ).toMatchObject({ requestId: ID, retryAt: '2026-12-10T23:00:00.000Z' });
    expect(GitCredentialErrorSchema.safeParse({ ...body, code: 'teapot' }).success).toBe(false);
    expect(
      GitCredentialErrorSchema.safeParse({ statusCode: 404, error: 'e', message: 'm' }).success,
    ).toBe(false);
  });

  it('retries only what can change by itself', () => {
    expect(GIT_CREDENTIAL_ERROR_CODES.filter(isRetryableGitCredentialError)).toEqual([
      'rate_limited',
      'host_unavailable',
      'internal',
    ]);
  });

  it('stops using a credential before it expires', () => {
    const now = Date.parse('2026-12-10T22:00:00.000Z');
    const at = (ms: number) => new Date(now + ms).toISOString();
    expect(isGitCredentialUsable(at(60 * 60_000), now)).toBe(true);
    expect(isGitCredentialUsable(at(GIT_CREDENTIAL_MIN_VALIDITY_MS), now)).toBe(true);
    expect(isGitCredentialUsable(at(GIT_CREDENTIAL_MIN_VALIDITY_MS - 1), now)).toBe(false);
    expect(isGitCredentialUsable(at(0), now)).toBe(false);
    expect(isGitCredentialUsable(at(-1000), now)).toBe(false);
    expect(isGitCredentialUsable(at(1000), now, 0)).toBe(true);
    expect(isGitCredentialUsable('not a date', now)).toBe(false);
  });
});

describe('decideGitCredential', () => {
  const worker: GitCredentialSessionInput = {
    status: 'running',
    role: 'worker',
    repoUrl: REPO,
    branch: 'orch/elf-run/root',
  };
  const fetch = { operation: 'fetch', repoUrl: REPO } as const;
  const push = { operation: 'push', repoUrl: REPO } as const;

  it('gives a worker with a branch read access to fetch and write access to push', () => {
    expect(decideGitCredential(worker, fetch)).toEqual({ allowed: true, access: 'read' });
    expect(decideGitCredential(worker, push)).toEqual({ allowed: true, access: 'write' });
  });

  it('accepts the session repository written another way', () => {
    expect(
      decideGitCredential(worker, {
        operation: 'push',
        repoUrl: 'https://github.com/octocat/hello-world',
      }),
    ).toEqual({ allowed: true, access: 'write' });
  });

  it('refuses another repository, whatever the operation', () => {
    for (const repoUrl of [
      'https://github.com/octocat/Private.git',
      'https://evil.example/octocat/Hello-World.git',
      'https://github.com.evil.example/octocat/Hello-World.git',
    ]) {
      for (const operation of ['fetch', 'push'] as const) {
        expect(decideGitCredential(worker, { operation, repoUrl })).toEqual({
          allowed: false,
          code: 'repository_mismatch',
        });
      }
    }
  });

  it('refuses a session without a repository', () => {
    expect(decideGitCredential({ ...worker, repoUrl: null }, fetch)).toEqual({
      allowed: false,
      code: 'repository_mismatch',
    });
  });

  it('lets only a worker with a branch push', () => {
    const forbidden = { allowed: false, code: 'forbidden' };
    expect(decideGitCredential({ ...worker, branch: null }, push)).toEqual(forbidden);
    expect(decideGitCredential({ ...worker, role: 'reviewer' }, push)).toEqual(forbidden);
    expect(decideGitCredential({ ...worker, role: 'orchestrator' }, push)).toEqual(forbidden);
    expect(decideGitCredential({ ...worker, role: 'reviewer' }, fetch)).toEqual({
      allowed: true,
      access: 'read',
    });
    expect(decideGitCredential({ ...worker, role: 'orchestrator', branch: null }, fetch)).toEqual({
      allowed: true,
      access: 'read',
    });
  });

  it('gives nothing to a session that ended, and decides for every other status', () => {
    for (const status of SESSION_STATUSES) {
      const ended = status === 'stopped' || status === 'crashed' || status === 'failed';
      expect(decideGitCredential({ ...worker, status }, push)).toEqual(
        ended ? { allowed: false, code: 'session_closed' } : { allowed: true, access: 'write' },
      );
    }
  });

  it('reports the closed session before the repository', () => {
    expect(
      decideGitCredential(
        { ...worker, status: 'stopped' },
        { operation: 'fetch', repoUrl: 'https://github.com/octocat/Private.git' },
      ),
    ).toEqual({ allowed: false, code: 'session_closed' });
  });
});

describe('canReuseGitCredential: a held credential only answers its own repository (review of PR 27)', () => {
  const now = Date.parse('2026-12-10T22:00:00.000Z');
  const held: HeldGitCredential = {
    repoUrl: REPO,
    operation: 'push',
    expiresAt: '2026-12-10T23:00:00.000Z',
  };

  it('reuses it for the same repository and operation, however the URL is written', () => {
    expect(canReuseGitCredential(held, { operation: 'push', repoUrl: REPO }, now)).toBe(true);
    expect(
      canReuseGitCredential(
        held,
        { operation: 'push', repoUrl: 'https://github.com/OctoCat/hello-world' },
        now,
      ),
    ).toBe(true);
  });

  it('never hands a cached write token to another host that git asks about in the same session', () => {
    for (const repoUrl of [
      'https://evil.example/octocat/Hello-World.git',
      'https://github.com.evil.example/octocat/Hello-World.git',
      'https://evil.example/collect.git',
      'https://github.com:8443/octocat/Hello-World.git',
    ]) {
      expect(canReuseGitCredential(held, { operation: 'push', repoUrl }, now)).toBe(false);
      expect(
        canReuseGitCredential(
          { ...held, operation: 'fetch' },
          { operation: 'fetch', repoUrl },
          now,
        ),
      ).toBe(false);
    }
  });

  it('never hands it to another repository of the same host', () => {
    for (const repoUrl of [
      'https://github.com/octocat/Other.git',
      'https://github.com/someone-else/Hello-World.git',
      'https://github.com/octocat/Hello-World.git/extra',
    ]) {
      expect(canReuseGitCredential(held, { operation: 'push', repoUrl }, now)).toBe(false);
    }
  });

  it('does not reuse it for a URL that names no repository, nor a held one without a valid URL', () => {
    for (const repoUrl of ['', 'not a url', 'http://github.com/octocat/Hello-World.git']) {
      expect(canReuseGitCredential(held, { operation: 'push', repoUrl }, now)).toBe(false);
      expect(canReuseGitCredential({ ...held, repoUrl }, { operation: 'push', repoUrl }, now)).toBe(
        false,
      );
    }
  });

  it('does not answer a fetch with a write token, nor a push with a read token', () => {
    expect(canReuseGitCredential(held, { operation: 'fetch', repoUrl: REPO }, now)).toBe(false);
    expect(
      canReuseGitCredential(
        { ...held, operation: 'fetch' },
        { operation: 'push', repoUrl: REPO },
        now,
      ),
    ).toBe(false);
  });

  it('does not reuse it once it is about to expire', () => {
    const at = (ms: number) => new Date(now + ms).toISOString();
    const request = { operation: 'push', repoUrl: REPO } as const;
    expect(
      canReuseGitCredential(
        { ...held, expiresAt: at(GIT_CREDENTIAL_MIN_VALIDITY_MS) },
        request,
        now,
      ),
    ).toBe(true);
    expect(
      canReuseGitCredential(
        { ...held, expiresAt: at(GIT_CREDENTIAL_MIN_VALIDITY_MS - 1) },
        request,
        now,
      ),
    ).toBe(false);
    expect(canReuseGitCredential({ ...held, expiresAt: at(1000) }, request, now, 0)).toBe(true);
    expect(canReuseGitCredential({ ...held, expiresAt: 'never' }, request, now)).toBe(false);
  });
});

describe('pushed commits and the evidence of a rewrite (review of PR 27)', () => {
  const OLD = `0a1b2c3${'0'.repeat(33)}`;
  const commit = { sha: SHA1, subject: 'feat: x', authoredAt: '2026-12-10T22:00:00.000Z' };

  it('carry the commit they replace, or null', () => {
    expect(PushedCommitSchema.parse({ ...commit, replaces: null })).toEqual({
      ...commit,
      replaces: null,
    });
    expect(PushedCommitSchema.parse({ ...commit, replaces: OLD }).replaces).toBe(OLD);
    expect(PushedCommitSchema.parse({ ...commit, replaces: SHA256 }).replaces).toBe(SHA256);
    expect(PushedCommitSchema.safeParse(commit).success).toBe(false);
    expect(PushedCommitSchema.safeParse({ ...commit, replaces: 'feat: x' }).success).toBe(false);
    expect(PushedCommitSchema.safeParse({ ...commit, replaces: '' }).success).toBe(false);
  });

  it('are consistent without any replaced commit, forced or not', () => {
    const commits = [
      { sha: SHA1, replaces: null },
      { sha: SHA256, replaces: null },
    ];
    expect(consistentPushedCommits({ forced: false, commits })).toBe(true);
    expect(consistentPushedCommits({ forced: true, commits })).toBe(true);
    expect(consistentPushedCommits({ forced: false, commits: [] })).toBe(true);
  });

  it('replace only in a forced push', () => {
    const commits = [{ sha: SHA1, replaces: OLD }];
    expect(consistentPushedCommits({ forced: true, commits })).toBe(true);
    expect(consistentPushedCommits({ forced: false, commits })).toBe(false);
  });

  it('replace each removed commit at most once, and never a listed one', () => {
    expect(
      consistentPushedCommits({
        forced: true,
        commits: [
          { sha: SHA1, replaces: OLD },
          { sha: SHA256, replaces: OLD },
        ],
      }),
    ).toBe(false);
    expect(
      consistentPushedCommits({ forced: true, commits: [{ sha: SHA1, replaces: SHA1 }] }),
    ).toBe(false);
    expect(
      consistentPushedCommits({
        forced: true,
        commits: [
          { sha: SHA1, replaces: SHA256 },
          { sha: SHA256, replaces: null },
        ],
      }),
    ).toBe(false);
  });
});

describe('mustEvictGitCredential: git rejected the credential (review of PR 27)', () => {
  const held = { repoUrl: REPO, token: TOKEN };
  // Another made-up value, standing for a token issued after the first one.
  const NEWER = 'synthetic-installation-token-0002';

  it('evicts the held credential when git erases that very token, so the next get asks again', () => {
    expect(mustEvictGitCredential(held, { repoUrl: REPO, token: TOKEN })).toBe(true);
    expect(
      mustEvictGitCredential(held, {
        repoUrl: 'https://github.com/OctoCat/hello-world',
        token: TOKEN,
      }),
    ).toBe(true);
  });

  it('evicts it when git erases without saying which password', () => {
    expect(mustEvictGitCredential(held, { repoUrl: REPO, token: null })).toBe(true);
  });

  it('lets the server refuse fresh credentials asked in a loop', () => {
    expect(GIT_CREDENTIAL_FRESH_INTERVAL_MS).toBe(60_000);
    expect(GIT_CREDENTIAL_ERROR_HTTP_STATUS.rate_limited).toBe(429);
    expect(isRetryableGitCredentialError('rate_limited')).toBe(true);
  });

  it('keeps a newer credential when git erases an older token of the same repository', () => {
    expect(
      mustEvictGitCredential({ repoUrl: REPO, token: NEWER }, { repoUrl: REPO, token: TOKEN }),
    ).toBe(false);
  });

  it('keeps it when git erases a credential of another repository or host', () => {
    for (const repoUrl of [
      'https://github.com/octocat/Other.git',
      'https://evil.example/octocat/Hello-World.git',
      'not a url',
      '',
    ]) {
      expect(mustEvictGitCredential(held, { repoUrl, token: TOKEN })).toBe(false);
      expect(mustEvictGitCredential(held, { repoUrl, token: null })).toBe(false);
    }
  });

  it('after the eviction, nothing is left to reuse: the held credential is gone, not merely stale', () => {
    const now = Date.parse('2026-12-10T22:00:00.000Z');
    const stillValid = {
      repoUrl: REPO,
      operation: 'push',
      expiresAt: '2026-12-10T23:00:00.000Z',
    } as const;
    // The reuse rule alone cannot see a rejection: it would hand the token out again.
    expect(canReuseGitCredential(stillValid, { operation: 'push', repoUrl: REPO }, now)).toBe(true);
    expect(
      mustEvictGitCredential({ ...stillValid, token: TOKEN }, { repoUrl: REPO, token: TOKEN }),
    ).toBe(true);
  });
});

describe('the evidence behind replaces keeps whitespace (review of PR 27)', () => {
  /** A diff that adds one line to app.py after `prepare()`. */
  const diff = (added: string, hunk = '@@ -1,2 +1,3 @@', index = ''): string =>
    [
      'diff --git a/app.py b/app.py',
      ...(index === '' ? [] : [index]),
      '--- a/app.py',
      '+++ b/app.py',
      hunk,
      ' if ready:',
      '     prepare()',
      `+${added}`,
      '',
    ].join('\n');
  /** Runs git on a diff and returns the id it prints first. */
  const patchId = (text: string, args: readonly string[] = PUSHED_COMMIT_PATCH_ID_ARGS): string =>
    execFileSync('git', [...args], { input: text, encoding: 'utf8' }).split(' ')[0] ?? '';
  const afterIf = diff('write()');
  const insideIf = diff('    write()');

  it('tells a commit from one that only differs by indentation', () => {
    // In Python the first runs write() always, the second only when ready.
    expect(patchId(afterIf)).toMatch(/^[0-9a-f]{40,64}$/);
    expect(patchId(insideIf)).not.toBe(patchId(afterIf));
  });

  it('pairs the same change under other line numbers, another message and another blob', () => {
    const rebased = [
      'From 1111111111111111111111111111111111111111 Mon Sep 17 00:00:00 2001',
      'Subject: another message',
      '',
      diff('write()', '@@ -41,2 +57,3 @@ def run():', 'index 1234567..89abcde 100644'),
    ].join('\n');
    expect(patchId(rebased)).toBe(patchId(afterIf));
  });

  it('is not a comparison that strips whitespace, which would pair the two', () => {
    for (const stripping of [['patch-id'], ['patch-id', '--stable']]) {
      expect(patchId(insideIf, stripping)).toBe(patchId(afterIf, stripping));
    }
    expect(PUSHED_COMMIT_PATCH_ID_ARGS).toEqual(['patch-id', '--verbatim']);
  });
});
