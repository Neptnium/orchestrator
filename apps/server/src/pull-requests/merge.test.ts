import { describe, expect, it } from 'vitest';
import { GitHostError, GitHostMergeRefusal } from '../git-host/git-host-provider.js';
import type { PullRequestReview } from '@app/protocol';
import { headApproval, mergeFailureOf, mergeRefusal } from './merge.service.js';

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

describe('headApproval', () => {
  const OLD = 'c'.repeat(40);
  function review(changes: Partial<PullRequestReview>): PullRequestReview {
    return {
      id: '1',
      source: 'host',
      author: 'octocat',
      state: 'approved',
      summary: '',
      commitSha: HEAD,
      submittedAt: '2026-12-19T10:00:00Z',
      url: null,
      ...changes,
    };
  }

  it('needs an approval of the head itself', () => {
    expect(headApproval([review({})], HEAD)).toBe('approved');
    expect(headApproval([review({ commitSha: OLD })], HEAD)).toBe('missing');
    expect(headApproval([review({ commitSha: null })], HEAD)).toBe('unproven');
    expect(headApproval([], HEAD)).toBe('missing');
  });

  it("keeps a GitLab reviewer's request for changes, which has no submission time", () => {
    const gitLabChanges = review({
      id: 'reviewer:7',
      state: 'changes_requested',
      commitSha: null,
      submittedAt: null,
    });
    const builtInApproval = review({ id: 'run', source: 'built_in', author: 'Fake' });
    expect(headApproval([gitLabChanges, builtInApproval], HEAD)).toBe('changes_requested');
  });

  it('says when the host cannot prove which commit it approved (GitLab)', () => {
    const gitLabApproval = review({ id: 'approval:7', commitSha: null });
    expect(headApproval([gitLabApproval], HEAD)).toBe('unproven');
    const builtInApproval = review({ id: 'run', source: 'built_in', author: 'Fake' });
    expect(headApproval([gitLabApproval, builtInApproval], HEAD)).toBe('approved');
  });

  it('keeps the latest decision of each reviewer', () => {
    const approvedThenChanges = [
      review({ submittedAt: '2026-12-19T10:00:00Z' }),
      review({ id: '2', state: 'changes_requested', submittedAt: '2026-12-19T11:00:00Z' }),
    ];
    expect(headApproval(approvedThenChanges, HEAD)).toBe('changes_requested');
    const dismissed = [
      review({}),
      review({ id: '2', state: 'dismissed', submittedAt: '2026-12-19T11:00:00Z' }),
    ];
    expect(headApproval(dismissed, HEAD)).toBe('missing');
  });
});
