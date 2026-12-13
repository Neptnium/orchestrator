import type { PullRequestCheck, PullRequestReview } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import type { CheckRun, CombinedStatus } from '../git-host/git-host-provider.js';
import {
  checksOccurrence,
  ciOccurrence,
  reviewStatesChanged,
  type PullRequestEventsAfter,
  type PullRequestEventsBefore,
  pullRequestEvents,
} from './pull-request-events.js';

const HEAD = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);
const UPDATED = '2026-12-12T09:00:00.000Z';

const nothing: PullRequestEventsBefore = {
  number: null,
  state: null,
  head_sha: null,
  checks_state: null,
  checks: [],
  checks_pending: null,
  ci_occurrence: null,
  reviews: [],
};

const open: PullRequestEventsAfter = {
  number: 7,
  state: 'open',
  head_sha: HEAD,
  checks_state: 'pending',
  checksPending: true,
  checksKey: 'first',
  updatedAt: UPDATED,
  reviews: [],
};

function check(state: PullRequestCheck['state']): PullRequestCheck {
  return { name: 'build', state, url: null };
}

function review(
  id: string,
  state: PullRequestReview['state'],
  submittedAt = '2026-12-12T09:00:00.000Z',
): PullRequestReview {
  return {
    id,
    source: 'host',
    author: 'octocat',
    state,
    summary: '',
    commitSha: null,
    submittedAt,
  } as PullRequestReview;
}

/** The stored row after a reading, as the sync writes it: what the next reading compares with. */
function stored(
  after: PullRequestEventsAfter,
  checks: PullRequestCheck[],
  previous?: PullRequestEventsBefore,
): PullRequestEventsBefore {
  return {
    number: after.number,
    state: after.state,
    head_sha: after.head_sha,
    checks_state: after.checks_state,
    checks,
    checks_pending: after.checksPending,
    ci_occurrence: ciOccurrence(after) ?? previous?.ci_occurrence ?? null,
    reviews: after.reviews,
  };
}

const kinds = (before: PullRequestEventsBefore, after: PullRequestEventsAfter) =>
  pullRequestEvents(before, after).map(({ kind, key }) => `${kind}:${key}`);

describe('pullRequestEvents', () => {
  it('shows a pull request linked open as opened and ready for review', () => {
    expect(kinds(nothing, open)).toEqual([
      'pull_request.opened:',
      `pull_request.review_requested:${HEAD}:${UPDATED}`,
    ]);
    expect(kinds(nothing, { ...open, state: 'draft' })).toEqual(['pull_request.opened:']);
    expect(kinds(stored(open, [check('pending')]), open)).toEqual([]);
  });

  it('shows a draft marked ready as a review request', () => {
    const draft = { ...open, state: 'draft' as const };
    expect(kinds(stored(draft, []), open)).toEqual([
      `pull_request.review_requested:${HEAD}:${UPDATED}`,
    ]);
  });

  it('waits for every check of the head commit, then shows failed or passed once', () => {
    const failingEarly = { ...open, checks_state: 'failing' as const, checksPending: true };
    expect(kinds(stored(open, [check('pending')]), failingEarly)).toEqual([]);
    const failed = { ...open, checks_state: 'failing' as const, checksPending: false };
    expect(kinds(stored(failingEarly, [check('pending')]), failed)).toEqual([
      `ci.failed:${HEAD}:first`,
    ]);
    // The same reading again (a resync, a redelivered webhook) shows nothing.
    expect(kinds(stored(failed, [check('failing')]), failed)).toEqual([]);
    // A rerun that passes on the same head commit.
    const passed = {
      ...open,
      checks_state: 'passing' as const,
      checksPending: false,
      checksKey: 'second',
    };
    expect(kinds(stored(failed, [check('failing')]), passed)).toEqual([`ci.passed:${HEAD}:second`]);
    expect(kinds(stored(passed, [check('passing')]), passed)).toEqual([]);
    // Another rerun fails on the same head commit: another occurrence.
    const again = { ...failed, checksKey: 'third' };
    expect(kinds(stored(passed, [check('passing')]), again)).toEqual([`ci.failed:${HEAD}:third`]);
    // A push: the new head commit fails too.
    const pushed = { ...failed, head_sha: NEXT };
    expect(kinds(stored(failed, [check('failing')]), pushed)).toEqual([`ci.failed:${NEXT}:first`]);
  });

  it('shows a rerun that failed again between two readings, and not its resync', () => {
    const failed = { ...open, checks_state: 'failing' as const, checksPending: false };
    const rerun = { ...failed, checksKey: 'second' };
    expect(kinds(stored(failed, [check('failing')]), rerun)).toEqual([`ci.failed:${HEAD}:second`]);
    expect(kinds(stored(rerun, [check('failing')]), rerun)).toEqual([]);
  });

  it('knows a check ran from the full reading, not from the stored checks', () => {
    // The stored checks are cut at 200: the one still running was not kept.
    const before = {
      ...stored({ ...open, checks_state: 'failing' }, [check('failing')]),
      checks_pending: true,
    };
    const failed = { ...open, checks_state: 'failing' as const, checksPending: false };
    expect(kinds(before, failed)).toEqual([`ci.failed:${HEAD}:first`]);
  });

  it('shows no CI event for a row stored before occurrences, on the same result', () => {
    const failed = { ...open, checks_state: 'failing' as const, checksPending: false };
    const legacy = {
      ...stored(failed, [check('failing')]),
      checks_pending: null,
      ci_occurrence: null,
    };
    expect(kinds(legacy, failed)).toEqual([]);
    expect(kinds(legacy, { ...failed, checks_state: 'passing' })).toEqual([
      `ci.passed:${HEAD}:first`,
    ]);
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
        key: `3@${UPDATED}`,
        review: { id: '3', author: 'octocat' },
      },
    ]);
    const pending = stored({ ...open, reviews: [review('4', 'pending')] }, []);
    expect(kinds(pending, { ...open, reviews: [review('4', 'changes_requested')] })).toEqual([
      `pull_request.changes_requested:4@${UPDATED}`,
    ]);
  });

  it('shows a reviewer who requests changes again, after an approval, as another event', () => {
    // GitLab keeps one review per reviewer; each state is dated when first seen.
    const first = review('9', 'changes_requested', '2026-12-12T09:00:00.000Z');
    const approved = review('9', 'approved', '2026-12-12T10:00:00.000Z');
    const second = review('9', 'changes_requested', '2026-12-12T11:00:00.000Z');
    const keys = [
      kinds(stored(open, []), { ...open, reviews: [first] }),
      kinds(stored({ ...open, reviews: [first] }, []), { ...open, reviews: [approved] }),
      kinds(stored({ ...open, reviews: [approved] }, []), { ...open, reviews: [second] }),
      kinds(stored({ ...open, reviews: [second] }, []), { ...open, reviews: [second] }),
    ];
    expect(keys).toEqual([
      ['pull_request.changes_requested:9@2026-12-12T09:00:00.000Z'],
      [],
      ['pull_request.changes_requested:9@2026-12-12T11:00:00.000Z'],
      [],
    ]);
  });

  it('shows a merge once, also of a pull request linked already merged', () => {
    const merged = { ...open, state: 'merged' as const };
    expect(kinds(stored(open, []), merged)).toEqual(['pull_request.merged:']);
    expect(kinds(stored(merged, []), merged)).toEqual([]);
    expect(kinds(nothing, merged)).toEqual(['pull_request.merged:']);
    expect(kinds(stored(open, []), { ...open, state: 'closed' })).toEqual([]);
  });

  it('names the checks of a reading, the same when read again and another after a rerun', () => {
    const run = (id: string): CheckRun =>
      ({
        id,
        name: 'build',
        headSha: HEAD,
        status: 'completed',
        conclusion: 'failure',
      }) as CheckRun;
    const status: CombinedStatus = {
      sha: HEAD,
      state: 'failure',
      statuses: [
        {
          context: 'ci/lint',
          state: 'failure',
          description: null,
          targetUrl: null,
          updatedAt: UPDATED,
        },
      ],
    };
    const key = checksOccurrence([run('1'), run('2')], status);
    expect(checksOccurrence([run('2'), run('1')], status)).toBe(key);
    expect(checksOccurrence([run('1'), run('3')], status)).not.toBe(key);
    expect(
      checksOccurrence([run('1'), run('2')], {
        ...status,
        statuses: status.statuses.map((item) => ({
          ...item,
          updatedAt: '2026-12-12T10:00:00.000Z',
        })),
      }),
    ).not.toBe(key);
    expect(checksOccurrence(null, null)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('tells when a review appeared or changed state', () => {
    const before = stored({ ...open, reviews: [review('1', 'approved')] }, []);
    expect(reviewStatesChanged(before, { ...open, reviews: [review('1', 'approved')] })).toBe(
      false,
    );
    expect(
      reviewStatesChanged(before, { ...open, reviews: [review('1', 'changes_requested')] }),
    ).toBe(true);
    expect(
      reviewStatesChanged(before, {
        ...open,
        reviews: [review('1', 'approved'), review('2', 'commented')],
      }),
    ).toBe(true);
    // A reviewer removed (GitLab): its review leaves the list.
    expect(reviewStatesChanged(before, { ...open, reviews: [] })).toBe(true);
    expect(reviewStatesChanged(before, { ...open, number: 8, reviews: [] })).toBe(false);
    expect(
      reviewStatesChanged(before, { ...open, number: 8, reviews: [review('1', 'approved')] }),
    ).toBe(true);
  });

  it('compares another pull request with nothing', () => {
    const other = stored({ ...open, number: 6, state: 'merged' }, []);
    expect(kinds(other, open)).toEqual([
      'pull_request.opened:',
      `pull_request.review_requested:${HEAD}:${UPDATED}`,
    ]);
  });
});
