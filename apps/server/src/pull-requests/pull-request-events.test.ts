import type { PullRequestCheck, PullRequestReview } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import {
  type PullRequestEventsAfter,
  type PullRequestEventsBefore,
  pullRequestEvents,
} from './pull-request-events.js';

const HEAD = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);

const nothing: PullRequestEventsBefore = {
  number: null,
  state: null,
  head_sha: null,
  checks_state: null,
  checks: [],
  reviews: [],
};

const open: PullRequestEventsAfter = {
  number: 7,
  state: 'open',
  head_sha: HEAD,
  checks_state: 'pending',
  checksPending: true,
  reviews: [],
};

function check(state: PullRequestCheck['state']): PullRequestCheck {
  return { name: 'build', state, url: null };
}

function review(id: string, state: PullRequestReview['state']): PullRequestReview {
  return {
    id,
    source: 'host',
    author: 'octocat',
    state,
    summary: '',
    commitSha: null,
    submittedAt: '2026-12-12T09:00:00.000Z',
  } as PullRequestReview;
}

/** The stored row after a reading: what the next reading compares with. */
function stored(
  after: PullRequestEventsAfter,
  checks: PullRequestCheck[],
): PullRequestEventsBefore {
  return {
    number: after.number,
    state: after.state,
    head_sha: after.head_sha,
    checks_state: after.checks_state,
    checks,
    reviews: after.reviews,
  };
}

const kinds = (before: PullRequestEventsBefore, after: PullRequestEventsAfter) =>
  pullRequestEvents(before, after).map(({ kind, key }) => `${kind}:${key}`);

describe('pullRequestEvents', () => {
  it('shows a pull request linked open as opened and ready for review', () => {
    expect(kinds(nothing, open)).toEqual([
      'pull_request.opened:',
      `pull_request.review_requested:${HEAD}`,
    ]);
    expect(kinds(nothing, { ...open, state: 'draft' })).toEqual(['pull_request.opened:']);
    expect(kinds(stored(open, [check('pending')]), open)).toEqual([]);
  });

  it('shows a draft marked ready as a review request', () => {
    const draft = { ...open, state: 'draft' as const };
    expect(kinds(stored(draft, []), open)).toEqual([`pull_request.review_requested:${HEAD}`]);
  });

  it('waits for every check of the head commit, then shows failed or passed once', () => {
    const failingEarly = { ...open, checks_state: 'failing' as const, checksPending: true };
    expect(kinds(stored(open, [check('pending')]), failingEarly)).toEqual([]);
    const failed = { ...open, checks_state: 'failing' as const, checksPending: false };
    expect(kinds(stored(failingEarly, [check('pending')]), failed)).toEqual([`ci.failed:${HEAD}`]);
    // The same reading again (a resync, a redelivered webhook) shows nothing.
    expect(kinds(stored(failed, [check('failing')]), failed)).toEqual([]);
    // A rerun that passes on the same head commit.
    const passed = { ...open, checks_state: 'passing' as const, checksPending: false };
    expect(kinds(stored(failed, [check('failing')]), passed)).toEqual([`ci.passed:${HEAD}`]);
    expect(kinds(stored(passed, [check('passing')]), passed)).toEqual([]);
    // A push: the new head commit fails too.
    const pushed = { ...failed, head_sha: NEXT };
    expect(kinds(stored(failed, [check('failing')]), pushed)).toEqual([`ci.failed:${NEXT}`]);
  });

  it('shows nothing about checks it did not read', () => {
    expect(
      kinds(nothing, { ...open, checks_state: 'failing', checksPending: null }).filter((kind) =>
        kind.startsWith('ci.'),
      ),
    ).toEqual([]);
  });

  it('shows each review that requests changes once', () => {
    const before = stored({ ...open, reviews: [review('1', 'changes_requested')] }, []);
    const after = {
      ...open,
      reviews: [
        review('1', 'changes_requested'),
        review('2', 'approved'),
        review('3', 'changes_requested'),
      ],
    };
    expect(pullRequestEvents(before, after)).toEqual([
      {
        kind: 'pull_request.changes_requested',
        key: '3',
        review: { id: '3', author: 'octocat' },
      },
    ]);
    const pending = stored({ ...open, reviews: [review('4', 'pending')] }, []);
    expect(kinds(pending, { ...open, reviews: [review('4', 'changes_requested')] })).toEqual([
      'pull_request.changes_requested:4',
    ]);
  });

  it('shows a merge once, also of a pull request linked already merged', () => {
    const merged = { ...open, state: 'merged' as const };
    expect(kinds(stored(open, []), merged)).toEqual(['pull_request.merged:']);
    expect(kinds(stored(merged, []), merged)).toEqual([]);
    expect(kinds(nothing, merged)).toEqual(['pull_request.merged:']);
    expect(kinds(stored(open, []), { ...open, state: 'closed' })).toEqual([]);
  });

  it('compares another pull request with nothing', () => {
    const other = stored({ ...open, number: 6, state: 'merged' }, []);
    expect(kinds(other, open)).toEqual([
      'pull_request.opened:',
      `pull_request.review_requested:${HEAD}`,
    ]);
  });
});
