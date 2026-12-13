import {
  MAX_PULL_REQUEST_ERROR_MESSAGE_LENGTH,
  PULL_REQUEST_REQUEST_TIMEOUT_MS,
  PullRequestDetailSchema,
  toSessionPullRequest,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import {
  GitHostError,
  type GitHostErrorKind,
  type PullRequestDetails,
} from '../git-host/git-host-provider.js';
import { openedPullRequestDetail } from './pull-request-detail.js';
import {
  PULL_REQUEST_OPEN_TIMEOUT_MS,
  PullRequestFailure,
  pullRequestFailureOf,
} from './pull-requests.service.js';

const HEAD = 'b'.repeat(40);
const BASE = 'a'.repeat(40);
const READ_AT = new Date('2026-12-12T09:00:02.000Z');

function details(changes: Partial<PullRequestDetails> = {}): PullRequestDetails {
  return {
    id: '9500',
    number: 95,
    url: 'https://github.example/acme/widgets/pull/95',
    title: 'feat: the task',
    body: 'Done by a worker.',
    state: 'open',
    draft: false,
    author: 'orch-app[bot]',
    head: { ref: 'orch/the-task/root', sha: HEAD, repository: { owner: 'acme', name: 'widgets' } },
    base: { ref: 'main', sha: BASE, repository: { owner: 'acme', name: 'widgets' } },
    createdAt: '2026-12-12T09:00:00Z',
    updatedAt: '2026-12-12T09:00:01Z',
    closedAt: null,
    mergedAt: null,
    mergeability: { mergeable: null, state: 'unknown' },
    commitCount: 3,
    additions: 12,
    deletions: 4,
    changedFiles: 2,
    checksSource: { kind: 'commit', sha: HEAD },
    ...changes,
  };
}

function detailOf(changes: Partial<PullRequestDetails> = {}, host = 'github') {
  return openedPullRequestDetail({
    host,
    repository: { owner: 'acme', name: 'widgets' },
    details: details(changes),
    readAt: READ_AT,
  });
}

describe('openedPullRequestDetail', () => {
  it('builds the DTO from what the git host answered when the pull request was opened', () => {
    const detail = detailOf();
    expect(detail).toEqual({
      host: 'github',
      repository: { owner: 'acme', name: 'widgets' },
      number: 95,
      url: 'https://github.example/acme/widgets/pull/95',
      title: 'feat: the task',
      state: 'open',
      draft: false,
      author: 'orch-app[bot]',
      head: { ref: 'orch/the-task/root', sha: HEAD },
      base: { ref: 'main', sha: BASE },
      changedFiles: 2,
      additions: 12,
      deletions: 4,
      commitCount: 3,
      // Not read when a pull request is opened: the sync fills them.
      commits: [],
      checks: { state: 'none', items: [] },
      reviews: { state: 'required', items: [] },
      mergeability: { state: 'unknown', hostState: 'unknown' },
      autoFixInProgress: false,
      createdAt: '2026-12-12T09:00:00.000Z',
      updatedAt: '2026-12-12T09:00:01.000Z',
      closedAt: null,
      mergedAt: null,
      syncedAt: '2026-12-12T09:00:02.000Z',
    });
    expect(PullRequestDetailSchema.parse(detail)).toEqual(detail);
    // The board gets a pull request it can place.
    expect(toSessionPullRequest(PullRequestDetailSchema.parse(detail))).toMatchObject({
      number: 95,
      state: 'open',
      checks: 'none',
      review: 'required',
      mergeable: 'unknown',
    });
  });

  it('folds the draft flag into the state, and keeps what the host says about merging', () => {
    expect(detailOf({ draft: true })).toMatchObject({ state: 'draft', draft: true });
    expect(
      detailOf({ mergeability: { mergeable: false, state: 'conflicting' } })?.mergeability,
    ).toEqual({ state: 'conflicting', hostState: 'conflicting' });
    expect(detailOf({ mergeability: { mergeable: true, state: 'blocked' } })?.mergeability).toEqual(
      {
        state: 'mergeable',
        hostState: 'blocked',
      },
    );
    expect(
      detailOf({
        state: 'merged',
        draft: true,
        closedAt: '2026-12-12T09:30:00Z',
        mergedAt: '2026-12-12T09:30:00Z',
      }),
    ).toMatchObject({
      state: 'merged',
      draft: true,
      closedAt: '2026-12-12T09:30:00.000Z',
      mergedAt: '2026-12-12T09:30:00.000Z',
    });
    expect(
      detailOf({
        author: null,
        commitCount: null,
        additions: null,
        deletions: null,
        changedFiles: null,
      }),
    ).toMatchObject({ author: null, commitCount: null, additions: null, changedFiles: null });
    expect(detailOf({ author: 'x'.repeat(300) })?.author).toHaveLength(200);
  });

  it('builds nothing from an answer the DTO cannot express', () => {
    // The web app puts the page in an href: https only.
    expect(detailOf({ url: 'http://127.0.0.1:8080/acme/widgets/pull/95' })).toBeNull();
    expect(detailOf({ url: 'javascript:alert(1)' })).toBeNull();
    expect(detailOf({ head: { ref: 'x', sha: 'not-a-commit', repository: null } })).toBeNull();
    expect(detailOf({ createdAt: 'yesterday' })).toBeNull();
    expect(detailOf({ number: 0 })).toBeNull();
    // A git host the protocol does not know.
    expect(detailOf({}, 'none')).toBeNull();
    expect(detailOf({}, 'bitbucket')).toBeNull();
  });
});

describe('pullRequestFailureOf', () => {
  it('maps the failures of the git host to the codes of the protocol', () => {
    const expected: Record<GitHostErrorKind, string> = {
      not_configured: 'not_configured',
      not_found: 'repository_unavailable',
      forbidden: 'forbidden',
      validation: 'rejected',
      rate_limited: 'rate_limited',
      unauthorized: 'host_unavailable',
      server: 'host_unavailable',
      transport: 'host_unavailable',
      timeout: 'host_unavailable',
    };
    for (const [kind, code] of Object.entries(expected)) {
      const failure = pullRequestFailureOf(
        new GitHostError(kind as GitHostErrorKind, 'detail'),
        'acme/widgets',
      );
      expect(failure.code, kind).toBe(code);
    }
  });

  it('says why, with the reason of the host and without the call it made', () => {
    const refused = pullRequestFailureOf(
      new GitHostError(
        'validation',
        'POST /repos/acme/widgets/pulls answered 422: Validation Failed; No commits between main and orch/x/root',
        { status: 422 },
      ),
      'acme/widgets',
    );
    expect(refused.message).toBe(
      'The git host refused the pull request: Validation Failed; No commits between main and orch/x/root',
    );
    expect(pullRequestFailureOf(new GitHostError('not_found', 'x'), 'acme/widgets').message).toBe(
      "The server's identity on the git host cannot see acme/widgets",
    );
    const limited = pullRequestFailureOf(
      new GitHostError('rate_limited', 'x', { retryAt: new Date('2026-12-12T10:00:00.000Z') }),
      'acme/widgets',
    );
    expect(limited.message).toBe(
      "The git host's rate limit is reached; try again after 2026-12-12T10:00:00.000Z",
    );
    expect(pullRequestFailureOf(new GitHostError('rate_limited', 'x'), 'r').message).toBe(
      "The git host's rate limit is reached; try again later",
    );
    // What the server does not understand tells the caller nothing about it.
    expect(pullRequestFailureOf(new Error('relation "x" does not exist'), 'r')).toMatchObject({
      code: 'internal',
      message: 'The server could not open the pull request',
    });
  });

  it('keeps a failure as it is, and cuts a long reason to the limit of the protocol', () => {
    const own = new PullRequestFailure('no_branch', 'Branch x is not on the git host yet');
    expect(pullRequestFailureOf(own, 'r')).toBe(own);
    const long = pullRequestFailureOf(new GitHostError('validation', 'y'.repeat(5000)), 'r');
    expect(long.message).toHaveLength(MAX_PULL_REQUEST_ERROR_MESSAGE_LENGTH);
  });
});

describe('PULL_REQUEST_OPEN_TIMEOUT_MS', () => {
  it("answers before the agent's request stops waiting", () => {
    expect(PULL_REQUEST_OPEN_TIMEOUT_MS).toBeLessThan(PULL_REQUEST_REQUEST_TIMEOUT_MS);
  });
});
