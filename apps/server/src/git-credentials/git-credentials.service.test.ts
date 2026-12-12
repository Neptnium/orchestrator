import {
  GIT_CREDENTIAL_ERROR_CODES,
  GIT_CREDENTIAL_TIMEOUT_MS,
  isRetryableGitCredentialError,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { GitHostError, type GitHostErrorKind } from '../git-host/git-host-provider.js';
import {
  GIT_CREDENTIAL_ISSUE_TIMEOUT_MS,
  GitCredentialRefusal,
  refusalOfGitHostError,
} from './git-credentials.service.js';

describe('refusalOfGitHostError', () => {
  it('maps every failure of the git host client as the protocol defines', () => {
    const expected: Record<GitHostErrorKind, string> = {
      not_configured: 'not_configured',
      not_found: 'repository_unavailable',
      forbidden: 'forbidden',
      rate_limited: 'rate_limited',
      unauthorized: 'host_unavailable',
      validation: 'host_unavailable',
      server: 'host_unavailable',
      transport: 'host_unavailable',
      timeout: 'host_unavailable',
    };
    for (const [kind, code] of Object.entries(expected)) {
      const refusal = refusalOfGitHostError(new GitHostError(kind as GitHostErrorKind, 'detail'));
      expect(refusal.code, kind).toBe(code);
    }
  });

  it('passes the retry time of a rate limit along, and no other detail', () => {
    const retryAt = new Date('2026-12-12T10:00:00.000Z');
    const refusal = refusalOfGitHostError(
      new GitHostError('rate_limited', 'POST /app/installations/7/access_tokens: rate limited', {
        retryAt,
      }),
    );
    expect(refusal).toMatchObject({ code: 'rate_limited', retryAt });
    // What the host said stays in the server.
    expect(refusal.message).toBe('Too many git credentials asked; ask again later');
    expect(refusalOfGitHostError(new GitHostError('forbidden', 'detail')).retryAt).toBeNull();
  });

  it('answers anything that is not a git host failure as internal', () => {
    for (const error of [new Error('connection refused'), 'a string', null, undefined]) {
      expect(refusalOfGitHostError(error)).toMatchObject({ code: 'internal', retryAt: null });
    }
  });
});

describe('GitCredentialRefusal', () => {
  it('has one fixed sentence for every code of the protocol', () => {
    const messages = GIT_CREDENTIAL_ERROR_CODES.map(
      (code) => new GitCredentialRefusal(code).message,
    );
    expect(new Set(messages).size).toBe(GIT_CREDENTIAL_ERROR_CODES.length);
    for (const message of messages) expect(message.length).toBeGreaterThan(10);
  });

  it('keeps the codes a runner may ask again for', () => {
    expect(GIT_CREDENTIAL_ERROR_CODES.filter(isRetryableGitCredentialError)).toEqual([
      'rate_limited',
      'host_unavailable',
      'internal',
    ]);
  });
});

describe('GIT_CREDENTIAL_ISSUE_TIMEOUT_MS', () => {
  it('answers before the runner stops waiting', () => {
    expect(GIT_CREDENTIAL_ISSUE_TIMEOUT_MS).toBeLessThan(GIT_CREDENTIAL_TIMEOUT_MS);
  });
});
