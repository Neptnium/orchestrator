import { describe, expect, it } from 'vitest';
import { GitHostError, GitHostMergeRefusal } from '../git-host/git-host-provider.js';
import type { PullRequestReview } from '@app/protocol';
import { countHeadApprovals, mergeFailureOf, mergeRefusal } from './merge.service.js';

const HEAD = 'a'.repeat(40);

function pull(changes: Partial<Parameters<typeof mergeRefusal>[0]> = {}) {
  return {
    state: 'open' as const,
    draft: false,
    head: { ref: 'feature', sha: HEAD, repository: null },
    mergeability: { mergeable: true, state: 'clean' as const },
    ...changes,
  };
}

describe('mergeRefusal', () => {
  it('lets a clean, open pull request at the expected head merge, with passing or no checks', () => {
    expect(mergeRefusal(pull(), 'passing', HEAD)).toBeNull();
    expect(mergeRefusal(pull(), 'none', null)).toBeNull();
  });

  it.each([
    ['merged', pull({ state: 'merged' }), 'passing', 'not_mergeable'],
    ['closed', pull({ state: 'closed' }), 'passing', 'not_mergeable'],
    ['draft', pull({ draft: true }), 'passing', 'not_mergeable'],
    [
      'conflicting',
      pull({ mergeability: { mergeable: false, state: 'conflicting' } }),
      'passing',
      'not_mergeable',
    ],
    ['failing checks', pull(), 'failing', 'checks_not_passed'],
    ['running checks', pull(), 'pending', 'checks_not_passed'],
    [
      'still computed',
      pull({ mergeability: { mergeable: null, state: 'unknown' } }),
      'passing',
      'not_mergeable',
    ],
    [
      'behind',
      pull({ mergeability: { mergeable: true, state: 'behind' } }),
      'passing',
      'not_mergeable',
    ],
    [
      'blocked',
      pull({ mergeability: { mergeable: true, state: 'blocked' } }),
      'passing',
      'not_mergeable',
    ],
    [
      'unstable',
      pull({ mergeability: { mergeable: true, state: 'unstable' } }),
      'none',
      'checks_not_passed',
    ],
  ] as const)('refuses a pull request that is %s', (_, details, checks, code) => {
    expect(mergeRefusal(details, checks, HEAD)?.code).toBe(code);
  });

  it('refuses a head that moved, whatever its case', () => {
    expect(mergeRefusal(pull(), 'passing', 'b'.repeat(40))?.code).toBe('head_moved');
    expect(mergeRefusal(pull(), 'passing', HEAD.toUpperCase())).toBeNull();
  });
});

describe('mergeFailureOf', () => {
  it('maps the host refusals and failures to the API codes', () => {
    expect(mergeFailureOf(new GitHostMergeRefusal('head_moved', 'moved'))?.code).toBe('head_moved');
    expect(mergeFailureOf(new GitHostMergeRefusal('forbidden', 'no'))?.code).toBe('host_forbidden');
    expect(mergeFailureOf(new GitHostMergeRefusal('method_not_allowed', 'x'))?.code).toBe(
      'method_not_allowed',
    );
    expect(mergeFailureOf(new GitHostError('server', 'down'))?.code).toBe('host_unavailable');
    expect(mergeFailureOf(new GitHostError('not_configured', 'none'))?.code).toBe('not_configured');
    expect(mergeFailureOf(new Error('bug'))).toBeNull();
  });
});

describe('countHeadApprovals', () => {
  const OLD = 'c'.repeat(40);
  let next = 0;
  function review(changes: Partial<PullRequestReview>): PullRequestReview {
    next += 1;
    return {
      id: String(next),
      source: 'host',
      author: 'alice',
      state: 'approved',
      summary: '',
      commitSha: HEAD,
      submittedAt: `2026-12-19T10:${String(next).padStart(2, '0')}:00Z`,
      url: null,
      ...changes,
    };
  }

  it('counts distinct reviewers who approved the current head', () => {
    const counted = countHeadApprovals(
      [
        review({ author: 'alice' }),
        review({ author: 'alice' }),
        review({ author: 'bob' }),
        review({ author: 'carol', commitSha: OLD }),
      ],
      HEAD,
      'someone-else',
    );
    expect(counted).toEqual({
      approvals: 2,
      changesRequested: false,
      unproven: 0,
      authorUnknown: false,
    });
  });

  it('ignores an approval its reviewer withdrew or replaced', () => {
    const counted = countHeadApprovals(
      [
        review({ author: 'alice' }),
        review({ author: 'alice', state: 'dismissed' }),
        review({ author: 'bob' }),
        review({ author: 'bob', state: 'commented' }),
      ],
      HEAD,
      'someone-else',
    );
    expect(counted.approvals).toBe(1);
  });

  it('never counts the author of the last push, nor a bot account', () => {
    const counted = countHeadApprovals(
      [
        review({ author: 'Alice' }),
        review({ author: 'orchestrator-app[bot]' }),
        review({ author: 'bob' }),
      ],
      HEAD,
      'alice',
    );
    expect(counted.approvals).toBe(1);
  });

  it('keeps a request for changes by the author of the last push or a bot: exclusions apply to approvals only', () => {
    const byPusher = countHeadApprovals(
      [review({ author: 'bob' }), review({ author: 'alice', state: 'changes_requested' })],
      HEAD,
      'alice',
    );
    expect(byPusher).toMatchObject({ approvals: 1, changesRequested: true });
    const byBot = countHeadApprovals(
      [review({ author: 'bob' }), review({ author: 'lint[bot]', state: 'changes_requested' })],
      HEAD,
      'someone-else',
    );
    expect(byBot.changesRequested).toBe(true);
  });

  it('counts no host approval when the author of the head is unknown, built-in ones still', () => {
    const counted = countHeadApprovals(
      [review({ author: 'bob' }), review({ source: 'built_in', author: 'Model A' })],
      HEAD,
      null,
    );
    expect(counted).toEqual({
      approvals: 1,
      changesRequested: false,
      unproven: 0,
      authorUnknown: true,
    });
  });

  it('reports GitLab approvals as unproven even when the author of the head is unknown', () => {
    const counted = countHeadApprovals(
      [review({ author: 'alice', commitSha: null }), review({ author: 'bob', commitSha: null })],
      HEAD,
      null,
    );
    expect(counted).toMatchObject({ approvals: 0, unproven: 2, authorUnknown: true });
  });

  it('counts built-in approvals of the head once, whatever the runs or models', () => {
    const counted = countHeadApprovals(
      [
        review({ source: 'built_in', author: 'Model A' }),
        review({ source: 'built_in', author: 'Model B' }),
        review({ source: 'built_in', author: 'Model C', commitSha: OLD }),
        review({ author: 'bob' }),
      ],
      HEAD,
      'someone-else',
    );
    expect(counted.approvals).toBe(2);
  });

  it('reports a current request for changes, and approvals that name no commit (GitLab)', () => {
    const counted = countHeadApprovals(
      [
        review({ author: 'alice', commitSha: null }),
        review({ author: 'bob', state: 'changes_requested', commitSha: null, submittedAt: null }),
      ],
      HEAD,
      'someone-else',
    );
    expect(counted).toMatchObject({ approvals: 0, changesRequested: true, unproven: 1 });
  });
});
