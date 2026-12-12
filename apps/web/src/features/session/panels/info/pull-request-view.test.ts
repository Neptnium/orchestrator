import {
  toSessionPullRequest,
  type PullRequestCheck,
  type PullRequestDetail,
  type SessionPullRequest,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { FIXTURE_NOW } from '../../../../../test/fixtures/v2/shared/ids.ts';
import {
  pullRequestVariants,
  speedTrapPullRequest,
} from '../../../../../test/fixtures/v2/session/panels/info/data.ts';
import { listNames } from './format';
import {
  checksExplanation,
  pullRequestStatusRows,
  runningFix,
  type StatusRow,
} from './pull-request-view';

const NOW = Date.parse(FIXTURE_NOW);

/**
 * The rows of a pull request, reduced to what a test compares.
 *
 * @param detail - The pull request.
 * @returns Label, hue, spinner and explanation of each row, null when absent.
 */
function rowsOf(detail: PullRequestDetail) {
  const rows = pullRequestStatusRows(toSessionPullRequest(detail), detail, NOW);
  const brief = (row: StatusRow | null) =>
    row === null ? null : [row.label, row.hue, row.inProgress, row.explanation];
  return { checks: brief(rows.checks), review: brief(rows.review), merge: brief(rows.merge) };
}

describe('pull request status rows', () => {
  it('draws V2WorkerInfo.html: checks running, review required, merge readiness unknown', () => {
    const rows = pullRequestStatusRows(
      toSessionPullRequest(speedTrapPullRequest),
      speedTrapPullRequest,
      NOW,
    );
    expect(rows.checks).toEqual({
      id: 'checks',
      label: 'Checks running',
      hue: 'idle',
      inProgress: true,
      explanation: '6 of 9 checks passed · build, e2e and lint running',
      // The first running check, as no check failed.
      href: 'https://git.example.com/you/cctf-2/runs/1006',
      checking: false,
    });
    expect(rows.review).toMatchObject({
      label: 'Awaiting review',
      hue: 'orange',
      explanation: 'Required review not submitted.',
      href: null,
    });
    expect(rows.merge).toMatchObject({
      label: 'Checking merge readiness',
      hue: 'idle',
      inProgress: false,
      explanation: 'Waiting for the latest checks and review state.',
      checking: true,
    });
    expect(
      pullRequestStatusRows(
        toSessionPullRequest(pullRequestVariants.approved),
        pullRequestVariants.approved,
        NOW,
      ).merge.checking,
    ).toBe(false);
  });

  it.each([
    [
      'checks-failing',
      {
        checks: ['Checks failed', 'red', false, 'e2e and lint failed'],
        review: ['Awaiting review', 'orange', false, 'Required review not submitted.'],
        merge: ['Not mergeable yet', 'red', false, 'A check failed.'],
      },
    ],
    [
      'fixing-ci',
      {
        checks: ['Fixing CI failures', 'pink', true, 'e2e failed'],
        review: ['Awaiting review', 'orange', false, 'Required review not submitted.'],
        merge: ['Not mergeable yet', 'red', false, 'A check failed.'],
      },
    ],
    [
      'conflicts',
      {
        checks: ['Checks passing', 'green', false, '9 checks passed'],
        review: ['Awaiting review', 'orange', false, 'Required review not submitted.'],
        merge: ['Not mergeable', 'red', false, 'This branch has conflicts with its base branch.'],
      },
    ],
    [
      'changes-requested',
      {
        checks: ['Checks passing', 'green', false, '9 checks passed'],
        review: ['Changes requested', 'orange', false, 'Changes requested by octocat, 12m ago.'],
        merge: ['Not mergeable yet', 'orange', false, 'A review requested changes.'],
      },
    ],
    [
      'addressing-review',
      {
        checks: ['Checks passing', 'green', false, '9 checks passed'],
        review: ['Addressing review', 'orange', true, 'Changes requested by octocat, 12m ago.'],
        merge: ['Not mergeable yet', 'orange', false, 'A review requested changes.'],
      },
    ],
    [
      'approved',
      {
        checks: ['Checks passing', 'green', false, '9 checks passed'],
        review: ['Approved', 'green', false, 'Approved by Opus 5.5 (1M context), 1h ago.'],
        merge: [
          'Ready to merge',
          'green',
          false,
          'All required checks pass and the review is approved.',
        ],
      },
    ],
    [
      'behind',
      {
        checks: ['Checks passing', 'green', false, '9 checks passed'],
        review: ['Approved', 'green', false, 'Approved by Opus 5.5 (1M context), 1h ago.'],
        merge: [
          'Not mergeable yet',
          'orange',
          false,
          'The branch must be updated with its base branch first.',
        ],
      },
    ],
    [
      'host-blocked',
      {
        checks: ['Checks passing', 'green', false, '9 checks passed'],
        review: ['Approved', 'green', false, 'Approved by Opus 5.5 (1M context), 1h ago.'],
        merge: ['Not mergeable yet', 'orange', false, 'A rule of the repository blocks the merge.'],
      },
    ],
    [
      'no-checks',
      {
        checks: null,
        review: null,
        merge: ['Ready to merge', 'green', false, 'No check or review is required.'],
      },
    ],
    [
      'draft',
      {
        checks: [
          'Checks running',
          'idle',
          true,
          '6 of 9 checks passed · build, e2e and lint running',
        ],
        review: null,
        merge: ['Draft', 'idle', false, 'Mark this pull request as ready for review to merge it.'],
      },
    ],
    [
      'merged',
      {
        checks: null,
        review: null,
        merge: ['Merged', 'green', false, 'This pull request was merged.'],
      },
    ],
    [
      'closed',
      {
        checks: null,
        review: null,
        merge: ['Closed', 'idle', false, 'This pull request was closed without merging.'],
      },
    ],
  ] as const)('maps the %s scenario', (scenario, expected) => {
    expect(rowsOf(pullRequestVariants[scenario])).toEqual(expected);
  });

  it('shows a fix of conflicts on the merge row, with the merge explanation', () => {
    const detail = {
      ...pullRequestVariants.conflicts,
      autoFixInProgress: true,
    } satisfies PullRequestDetail;
    expect(rowsOf(detail).merge).toEqual([
      'Resolving conflicts',
      'pink',
      true,
      'This branch has conflicts with its base branch.',
    ]);
    expect(runningFix(toSessionPullRequest(detail))).toBe('fixing_conflicts');
  });

  it('fixes failing checks before review comments, as the board does', () => {
    const pr: SessionPullRequest = {
      number: 95,
      url: speedTrapPullRequest.url,
      state: 'open',
      checks: 'failing',
      review: 'changes_requested',
      mergeable: 'mergeable',
      autoFixInProgress: true,
    };
    const rows = pullRequestStatusRows(pr, null, NOW);
    expect(rows.checks?.label).toBe('Fixing CI failures');
    expect(rows.review?.label).toBe('Changes requested');
    expect(runningFix({ ...pr, autoFixInProgress: false })).toBeNull();
    expect(runningFix({ ...pr, state: 'merged' })).toBeNull();
  });

  it('draws the summary alone (no DTO) without explanations or links', () => {
    const pr: SessionPullRequest = {
      number: 96,
      url: 'https://git.example.com/you/cctf-2/pull/96',
      state: 'open',
      checks: 'passing',
      review: 'approved',
      mergeable: 'mergeable',
      autoFixInProgress: false,
    };
    const rows = pullRequestStatusRows(pr, null, NOW);
    expect(rows.checks).toMatchObject({ label: 'Checks passing', explanation: null, href: null });
    expect(rows.review).toMatchObject({ label: 'Approved', explanation: null });
    expect(rows.merge).toMatchObject({
      label: 'Ready to merge',
      explanation: 'All required checks pass and the review is approved.',
    });
  });
});

describe('checksExplanation', () => {
  const check = (name: string, state: PullRequestCheck['state']): PullRequestCheck => ({
    name,
    state,
    url: null,
  });

  it('says nothing without a list', () => {
    expect(checksExplanation([])).toBeNull();
  });

  it('counts the skipped checks of a passing head', () => {
    expect(checksExplanation([check('build', 'passing'), check('audit', 'skipped')])).toBe(
      '1 check passed, 1 skipped',
    );
  });

  it('names the failed checks first, and how many still run', () => {
    expect(
      checksExplanation([
        check('build', 'failing'),
        check('lint', 'passing'),
        check('e2e', 'pending'),
      ]),
    ).toBe('build failed · 1 still running');
  });

  it('shortens a long list of names', () => {
    expect(listNames(['a', 'b', 'c', 'd', 'e'])).toBe('a, b and 3 more');
    expect(listNames(['a', 'b'])).toBe('a and b');
    expect(listNames([])).toBe('');
  });
});
