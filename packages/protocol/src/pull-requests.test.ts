import { describe, expect, it } from 'vitest';
import {
  type BoardState,
  boardStageOf,
  CHECK_STATES,
  checkRunState,
  type CheckState,
  combineCheckStates,
  commitStatusState,
  decidingReviews,
  deriveBoardPlacement,
  GIT_HOST_LABELS,
  GIT_HOSTS,
  HOST_MERGE_STATES,
  MAX_PULL_REQUEST_BODY_LENGTH,
  MAX_PULL_REQUEST_CHECKS,
  MAX_PULL_REQUEST_COMMITS,
  MAX_PULL_REQUEST_REVIEWS,
  MAX_PULL_REQUEST_TITLE_LENGTH,
  MAX_REVIEW_EXCERPT_LENGTH,
  MERGE_BLOCK_REASONS,
  MERGE_READINESS_STATES,
  mergeabilityOf,
  mergeReadiness,
  OpenPullRequestRequestSchema,
  PULL_REQUEST_ERROR_CODES,
  PULL_REQUEST_ERROR_HTTP_STATUS,
  PULL_REQUEST_LINK_ORIGINS,
  PULL_REQUEST_REQUEST_TIMEOUT_MS,
  parsePullRequestLink,
  PullRequestApiErrorSchema,
  PullRequestLookupSchema,
  PullRequestLookupUrlsSchema,
  PullRequestCheckSchema,
  PullRequestCommitSchema,
  type PullRequestDetail,
  PullRequestDetailSchema,
  type PullRequestReview,
  PullRequestReviewSchema,
  pullRequestStateOf,
  type ReviewDecisionInput,
  reviewStateOf,
  SessionPullRequestSchema,
  toSessionPullRequest,
} from './index.js';

const HEAD = '065ae1e0b01f91b314f59955a4e4d4e80d8edf22';
const BASE = '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d';
const OLDER = `0a1b2c3${'0'.repeat(33)}`;
const T0 = '2026-12-10T19:00:00.000Z';
const T1 = '2026-12-10T20:00:00.000Z';
const T2 = '2026-12-10T21:00:00.000Z';

/** The pull request of the Info panel mockup: checks running, review required. */
const detail: PullRequestDetail = {
  host: 'github',
  repository: { owner: 'example', name: 'cctf-2' },
  number: 95,
  url: 'https://github.com/example/cctf-2/pull/95',
  title: 'feat(osint_multi_speed-trap_qr): add Speed Trap motion-blur challenge',
  state: 'open',
  draft: false,
  author: 'cctf-maintainer',
  head: { ref: 'orch/speed-trap/root', sha: HEAD },
  base: { ref: 'main', sha: BASE },
  changedFiles: 50,
  additions: 862,
  deletions: 0,
  commitCount: 3,
  commits: [
    {
      sha: OLDER,
      subject: 'feat(osint_multi_speed-trap_qr): add Speed Trap motion-blur challenge',
      authoredAt: T0,
      authorName: 'cctf-maintainer',
      url: `https://github.com/example/cctf-2/commit/${OLDER}`,
    },
    { sha: HEAD, subject: 'fix: limit attempts', authoredAt: null, authorName: null, url: null },
  ],
  checks: {
    state: 'pending',
    items: [
      { name: 'build', state: 'passing', url: 'https://github.com/example/cctf-2/runs/1' },
      { name: 'ci/legacy', state: 'pending', url: null },
    ],
  },
  reviews: { state: 'required', items: [] },
  mergeability: { state: 'unknown', hostState: 'unknown' },
  autoFixInProgress: false,
  createdAt: T0,
  updatedAt: T2,
  closedAt: null,
  mergedAt: null,
  syncedAt: T2,
};

describe('pull request DTO', () => {
  it('parses unchanged', () => {
    expect(PullRequestDetailSchema.parse(detail)).toEqual(detail);
  });

  it('parses what the git host did not report as null', () => {
    const sparse = {
      ...detail,
      author: null,
      changedFiles: null,
      additions: null,
      deletions: null,
      commitCount: null,
      commits: [],
      checks: { state: 'none', items: [] },
    };
    expect(PullRequestDetailSchema.parse(sparse)).toEqual(sparse);
  });

  it('parses a merged pull request, and a closed one that was a draft', () => {
    const merged = { ...detail, state: 'merged', closedAt: T2, mergedAt: T2 };
    expect(PullRequestDetailSchema.parse(merged)).toEqual(merged);
    const closedDraft = { ...detail, state: 'closed', draft: true, closedAt: T2 };
    expect(PullRequestDetailSchema.parse(closedDraft)).toEqual(closedDraft);
  });

  it('ties the draft state of an open pull request to its draft flag', () => {
    expect(
      PullRequestDetailSchema.safeParse({ ...detail, state: 'draft', draft: true }).success,
    ).toBe(true);
    expect(
      PullRequestDetailSchema.safeParse({ ...detail, state: 'draft', draft: false }).success,
    ).toBe(false);
    expect(
      PullRequestDetailSchema.safeParse({ ...detail, state: 'open', draft: true }).success,
    ).toBe(false);
  });

  it.each([
    ['a number of 0', { number: 0 }],
    ['an http page', { url: 'http://github.com/example/cctf-2/pull/95' }],
    ['a javascript page', { url: 'javascript:alert(1)' }],
    ['an unknown host', { host: 'bitbucket' }],
    ['an unknown state', { state: 'reopened' }],
    ['an empty repository owner', { repository: { owner: '', name: 'cctf-2' } }],
    ['a head without commit', { head: { ref: 'orch/speed-trap/root' } }],
    ['a short head commit', { head: { ref: 'orch/speed-trap/root', sha: '065ae1e' } }],
    ['an empty base branch', { base: { ref: '', sha: BASE } }],
    ['negative additions', { additions: -1 }],
    ['an unknown checks state', { checks: { state: 'green', items: [] } }],
    ['an unknown review state', { reviews: { state: 'pending', items: [] } }],
    ['an unknown mergeability', { mergeability: { state: 'clean', hostState: 'clean' } }],
    ['an unknown host merge state', { mergeability: { state: 'unknown', hostState: 'dirty' } }],
    ['a missing auto fix flag', { autoFixInProgress: undefined }],
    ['a missing sync time', { syncedAt: undefined }],
    [
      'too many commits',
      {
        commits: Array.from({ length: MAX_PULL_REQUEST_COMMITS + 1 }, () => detail.commits[0]),
      },
    ],
    [
      'too many checks',
      {
        checks: {
          state: 'passing',
          items: Array.from({ length: MAX_PULL_REQUEST_CHECKS + 1 }, () => ({
            name: 'c',
            state: 'passing',
            url: null,
          })),
        },
      },
    ],
  ])('rejects %s', (_name, change) => {
    expect(PullRequestDetailSchema.safeParse({ ...detail, ...change }).success).toBe(false);
  });

  it('carries no credential: only public pages, names and counts', () => {
    const keys = new Set<string>();
    const collect = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(collect);
      else if (value !== null && typeof value === 'object') {
        for (const [key, item] of Object.entries(value)) {
          keys.add(key);
          collect(item);
        }
      }
    };
    collect(PullRequestDetailSchema.parse({ ...detail, token: 'x', installationId: 1 }));
    expect(
      [...keys].filter((key) => /token|secret|password|credential|installation/i.test(key)),
    ).toEqual([]);
  });

  it('names its git host', () => {
    expect(GIT_HOSTS).toEqual(['github', 'gitlab']);
    expect(GIT_HOST_LABELS.github).toBe('GitHub');
    expect(GIT_HOST_LABELS.gitlab).toBe('GitLab');
  });

  it('carries a GitLab merge request, whose namespace may be nested', () => {
    const mergeRequest = {
      ...detail,
      host: 'gitlab',
      repository: { owner: 'example/platform', name: 'cctf-2' },
      url: 'https://gitlab.com/example/platform/cctf-2/-/merge_requests/95',
    };
    expect(PullRequestDetailSchema.parse(mergeRequest).repository.owner).toBe('example/platform');
    expect(PullRequestDetailSchema.safeParse({ ...detail, host: 'bitbucket' }).success).toBe(false);
  });
});

describe('checks', () => {
  it('map a check run of the git host', () => {
    expect(checkRunState('queued', null)).toBe('pending');
    expect(checkRunState('in_progress', null)).toBe('pending');
    expect(checkRunState('in_progress', 'success')).toBe('pending');
    expect(checkRunState('completed', 'success')).toBe('passing');
    expect(checkRunState('completed', 'skipped')).toBe('skipped');
    expect(checkRunState('completed', 'neutral')).toBe('skipped');
    for (const conclusion of [
      'failure',
      'cancelled',
      'timed_out',
      'action_required',
      'stale',
      'unknown',
      'a result added later',
      null,
    ]) {
      expect(checkRunState('completed', conclusion)).toBe('failing');
    }
  });

  it('map a commit status of the git host', () => {
    expect(commitStatusState('pending')).toBe('pending');
    expect(commitStatusState('success')).toBe('passing');
    expect(commitStatusState('failure')).toBe('failing');
    expect(commitStatusState('error')).toBe('failing');
  });

  it.each<[CheckState[], string]>([
    [[], 'none'],
    [['passing'], 'passing'],
    [['passing', 'skipped'], 'passing'],
    [['skipped'], 'passing'],
    [['passing', 'pending'], 'pending'],
    [['pending'], 'pending'],
    [['pending', 'failing'], 'failing'],
    [['passing', 'failing', 'skipped'], 'failing'],
  ])('combine %j into %s', (states, combined) => {
    expect(combineCheckStates(states)).toBe(combined);
    expect(CHECK_STATES).toEqual(expect.arrayContaining(states));
  });

  it('validate one check', () => {
    const check = { name: 'build', state: 'failing', url: 'https://ci.example.com/run/7' };
    expect(PullRequestCheckSchema.parse(check)).toEqual(check);
    expect(PullRequestCheckSchema.parse({ ...check, url: null }).url).toBeNull();
    expect(PullRequestCheckSchema.safeParse({ ...check, name: '' }).success).toBe(false);
    expect(PullRequestCheckSchema.safeParse({ ...check, state: 'success' }).success).toBe(false);
    expect(
      PullRequestCheckSchema.safeParse({ ...check, url: 'http://ci.example.com/7' }).success,
    ).toBe(false);
    expect(PullRequestCheckSchema.safeParse({ ...check, url: 'javascript:alert(1)' }).success).toBe(
      false,
    );
  });
});

describe('reviews', () => {
  const review = (
    id: string,
    author: string | null,
    state: PullRequestReview['state'],
    submittedAt: string | null,
    extra: Partial<ReviewDecisionInput> = {},
  ): ReviewDecisionInput => ({
    id,
    source: 'host',
    author,
    state,
    commitSha: HEAD,
    submittedAt,
    ...extra,
  });
  const state = (reviews: ReviewDecisionInput[], required = true) =>
    reviewStateOf(reviews, { headCommit: HEAD, required });

  it('validate one review', () => {
    const full = {
      id: '4242',
      source: 'host',
      author: 'octocat',
      state: 'changes_requested',
      summary: 'Please limit the attempts.',
      commitSha: HEAD,
      submittedAt: T1,
      url: 'https://github.com/example/cctf-2/pull/95#pullrequestreview-4242',
    };
    expect(PullRequestReviewSchema.parse(full)).toEqual(full);
    const pending = { ...full, state: 'pending', submittedAt: null, commitSha: null, url: null };
    expect(PullRequestReviewSchema.parse(pending)).toEqual(pending);
    for (const invalid of [
      { ...full, id: '' },
      { ...full, source: 'bot' },
      { ...full, state: 'rejected' },
      { ...full, summary: 's'.repeat(MAX_REVIEW_EXCERPT_LENGTH + 1) },
      { ...full, url: 'http://github.com/x' },
      { ...full, commitSha: 'HEAD' },
    ]) {
      expect(PullRequestReviewSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('are required, or not needed, while nobody decided', () => {
    expect(state([])).toBe('required');
    expect(state([], false)).toBe('none');
    expect(state([review('1', 'a', 'commented', T0), review('2', 'b', 'pending', null)])).toBe(
      'required',
    );
  });

  it('take the latest decision of each reviewer', () => {
    expect(state([review('1', 'a', 'approved', T0)])).toBe('approved');
    expect(state([review('1', 'a', 'approved', T0)], false)).toBe('approved');
    expect(
      state([review('1', 'a', 'changes_requested', T0), review('2', 'a', 'approved', T1)]),
    ).toBe('approved');
    expect(
      state([review('2', 'a', 'approved', T1), review('1', 'a', 'changes_requested', T0)]),
    ).toBe('approved');
    expect(
      state([review('1', 'a', 'approved', T0), review('2', 'a', 'changes_requested', T1)]),
    ).toBe('changes_requested');
  });

  it('let one reviewer who asks for changes outweigh another who approves', () => {
    expect(
      state([review('1', 'a', 'approved', T1), review('2', 'b', 'changes_requested', T0)]),
    ).toBe('changes_requested');
  });

  it('keep a decision through a later comment, and drop it when dismissed', () => {
    expect(state([review('1', 'a', 'approved', T0), review('2', 'a', 'commented', T1)])).toBe(
      'approved',
    );
    expect(
      state([review('1', 'a', 'changes_requested', T0), review('2', 'a', 'dismissed', T1)]),
    ).toBe('required');
    expect(state([review('1', 'a', 'dismissed', T0)])).toBe('required');
  });

  it('count a built-in review only for the commit it reviewed', () => {
    const builtIn = (commitSha: string, verdict: 'approved' | 'changes_requested') =>
      review('run-1', 'Opus 5.5', verdict, T1, { source: 'built_in', commitSha });
    expect(state([builtIn(HEAD, 'approved')])).toBe('approved');
    expect(state([builtIn(OLDER, 'approved')])).toBe('required');
    expect(state([builtIn(OLDER, 'changes_requested')], false)).toBe('none');
    expect(state([review('1', 'a', 'approved', T0, { commitSha: OLDER })])).toBe('approved');
  });

  it('treat reviews without author as distinct reviewers', () => {
    expect(
      state([review('1', null, 'changes_requested', T0), review('2', null, 'approved', T1)]),
    ).toBe('changes_requested');
  });

  it('do not mix a host reviewer with a built-in one of the same name', () => {
    const reviews = [
      review('1', 'opus', 'changes_requested', T0),
      review('2', 'opus', 'approved', T1, { source: 'built_in' }),
    ];
    expect(state(reviews)).toBe('changes_requested');
  });

  it('return the deciding reviews, oldest first', () => {
    const reviews = [
      review('3', 'b', 'approved', T2),
      review('1', 'a', 'changes_requested', T0),
      review('2', 'a', 'approved', T1),
      review('4', 'c', 'commented', T2),
    ];
    expect(decidingReviews(reviews, HEAD).map((item) => item.id)).toEqual(['2', '3']);
    expect(decidingReviews([], HEAD)).toEqual([]);
    expect(MAX_PULL_REQUEST_REVIEWS).toBeGreaterThan(0);
  });
});

describe('mapping the git host', () => {
  it('folds the draft flag into the state of an open pull request', () => {
    expect(pullRequestStateOf({ state: 'open', draft: false })).toBe('open');
    expect(pullRequestStateOf({ state: 'open', draft: true })).toBe('draft');
    expect(pullRequestStateOf({ state: 'closed', draft: true })).toBe('closed');
    expect(pullRequestStateOf({ state: 'merged', draft: false })).toBe('merged');
  });

  it('maps mergeability', () => {
    expect(mergeabilityOf({ mergeable: null, state: 'unknown' })).toBe('unknown');
    expect(mergeabilityOf({ mergeable: true, state: 'clean' })).toBe('mergeable');
    expect(mergeabilityOf({ mergeable: true, state: 'blocked' })).toBe('mergeable');
    expect(mergeabilityOf({ mergeable: true, state: 'unstable' })).toBe('mergeable');
    expect(mergeabilityOf({ mergeable: false, state: 'conflicting' })).toBe('conflicting');
    expect(mergeabilityOf({ mergeable: null, state: 'conflicting' })).toBe('conflicting');
    expect(mergeabilityOf({ mergeable: false, state: 'unknown' })).toBe('conflicting');
    expect(mergeabilityOf({ mergeable: null, state: 'draft' })).toBe('unknown');
    expect(HOST_MERGE_STATES).toHaveLength(7);
  });

  it('validates a commit of a pull request', () => {
    const commit = detail.commits[0];
    expect(PullRequestCommitSchema.parse(commit)).toEqual(commit);
    expect(
      PullRequestCommitSchema.safeParse({ ...commit, url: 'http://x.example/c' }).success,
    ).toBe(false);
    expect(PullRequestCommitSchema.safeParse({ ...commit, sha: 'main' }).success).toBe(false);
  });
});

describe('the page of a pull request has one limit (review of PR 27)', () => {
  const page = (length: number): string =>
    `https://github.com/${'x'.repeat(length - 'https://github.com/'.length)}`;

  it.each([499, 500, 501, 2000])(
    'a detail with a page of %i characters is valid exactly when its session summary is',
    (length) => {
      expect(page(length)).toHaveLength(length);
      const parsed = PullRequestDetailSchema.safeParse({ ...detail, url: page(length) });
      expect(parsed.success).toBe(length <= 500);
      if (parsed.success) {
        const summary = toSessionPullRequest(parsed.data);
        expect(SessionPullRequestSchema.safeParse(summary).success).toBe(true);
      }
    },
  );
});

describe('toSessionPullRequest: the board inputs of the first protocol change', () => {
  it('keeps number, page and the five board inputs, and stays a valid SessionPullRequest', () => {
    const summary = toSessionPullRequest(detail);
    expect(summary).toEqual({
      number: 95,
      url: 'https://github.com/example/cctf-2/pull/95',
      state: 'open',
      checks: 'pending',
      review: 'required',
      mergeable: 'unknown',
      autoFixInProgress: false,
    });
    expect(SessionPullRequestSchema.parse(summary)).toEqual(summary);
  });

  const place = (change: Partial<PullRequestDetail>, activity: 'idle' | 'working' = 'idle') =>
    deriveBoardPlacement({
      role: 'worker',
      archived: false,
      activity,
      pullRequest: toSessionPullRequest({ ...detail, ...change }),
    });
  const checks = (state: PullRequestDetail['checks']['state']) => ({
    checks: { state, items: [] },
  });
  const reviews = (state: PullRequestDetail['reviews']['state']) => ({
    reviews: { state, items: [] },
  });
  const mergeable = { mergeability: { state: 'mergeable', hostState: 'clean' } } as const;
  const conflicting = { mergeability: { state: 'conflicting', hostState: 'conflicting' } } as const;

  it.each<[string, Partial<PullRequestDetail>, string, BoardState]>([
    ['the mockup: checks running, review required', {}, 'in_review', 'checks_running'],
    ['checks passing, review required', { ...checks('passing') }, 'in_review', 'awaiting_review'],
    [
      'everything green',
      { ...checks('passing'), ...reviews('approved'), ...mergeable },
      'ready',
      'approved',
    ],
    ['failing checks', { ...checks('failing') }, 'validating', 'checks_failed'],
    ['conflicts', { ...checks('passing'), ...conflicting }, 'validating', 'not_mergeable'],
    [
      'changes requested',
      { ...checks('passing'), ...reviews('changes_requested') },
      'in_review',
      'changes_requested',
    ],
    ['no review needed', { ...checks('passing'), ...reviews('none') }, 'ready', 'checks_passing'],
    ['no check, no review', { ...checks('none'), ...reviews('none') }, 'ready', 'ready_to_merge'],
    ['a draft', { state: 'draft', draft: true }, 'building', 'idle'],
    ['merged', { state: 'merged' }, 'ready', 'merged'],
    ['closed', { state: 'closed' }, 'building', 'closed'],
    [
      'an automatic fix of failing checks',
      { ...checks('failing'), autoFixInProgress: true },
      'validating',
      'fixing_ci',
    ],
    [
      'an automatic fix of conflicts',
      { ...checks('passing'), ...conflicting, autoFixInProgress: true },
      'validating',
      'fixing_conflicts',
    ],
    [
      'an automatic fix of review comments',
      { ...checks('passing'), ...reviews('changes_requested'), autoFixInProgress: true },
      'in_review',
      'fixing_review',
    ],
  ])('places %s', (_name, change, stage, state) => {
    expect(place(change)).toEqual({ stage, state });
    expect(boardStageOf(toSessionPullRequest({ ...detail, ...change }))).toBe(stage);
  });

  it('lets a working session show Working over the pull request state', () => {
    expect(place({}, 'working')).toEqual({ stage: 'in_review', state: 'working' });
  });
});

describe('mergeReadiness: mergeability with its reason', () => {
  const open = {
    state: 'open',
    checks: 'passing',
    review: 'approved',
    mergeable: 'mergeable',
  } as const;

  it('gives the three rows of the mockup', () => {
    expect(
      mergeReadiness({ ...open, checks: 'pending', review: 'required', mergeable: 'unknown' }),
    ).toEqual({
      state: 'checking',
      reason: null,
      label: 'Checking merge readiness',
      explanation: 'Waiting for the latest checks and review state.',
      tone: 'neutral',
    });
    expect(mergeReadiness({ ...open, review: 'required' }, 'blocked')).toEqual({
      state: 'blocked',
      reason: 'review_required',
      label: 'Not mergeable yet',
      explanation: 'A required review must be completed before this PR can merge.',
      tone: 'attention',
    });
    expect(mergeReadiness(open, 'clean')).toEqual({
      state: 'ready',
      reason: null,
      label: 'Ready to merge',
      explanation: 'All required checks pass and the review is approved.',
      tone: 'success',
    });
  });

  it('names what blocks, most pressing first', () => {
    const reason = (...args: Parameters<typeof mergeReadiness>) => mergeReadiness(...args).reason;
    expect(reason({ ...open, checks: 'failing', mergeable: 'conflicting' })).toBe('checks_failing');
    expect(reason({ ...open, mergeable: 'conflicting', review: 'changes_requested' })).toBe(
      'conflicts',
    );
    expect(reason({ ...open, review: 'changes_requested' })).toBe('changes_requested');
    expect(reason({ ...open, review: 'required' })).toBe('review_required');
    expect(reason(open, 'behind')).toBe('behind');
    expect(reason(open, 'blocked')).toBe('host_rule');
    expect(reason({ ...open, review: 'required' }, 'behind')).toBe('review_required');
    expect(mergeReadiness({ ...open, mergeable: 'conflicting' })).toMatchObject({
      label: 'Not mergeable',
      tone: 'danger',
    });
    expect(mergeReadiness({ ...open, checks: 'failing' })).toMatchObject({
      state: 'blocked',
      tone: 'danger',
      explanation: 'A check failed.',
    });
  });

  it('waits while checks run or mergeability is unknown, even with changes requested', () => {
    expect(mergeReadiness({ ...open, checks: 'pending' }).state).toBe('checking');
    expect(mergeReadiness({ ...open, mergeable: 'unknown' }).state).toBe('checking');
    expect(mergeReadiness({ ...open, checks: 'pending', review: 'changes_requested' }).state).toBe(
      'checking',
    );
  });

  it('is ready without checks or without a review, and says so', () => {
    expect(mergeReadiness({ ...open, review: 'none' }).explanation).toBe('All checks pass.');
    expect(mergeReadiness({ ...open, checks: 'none' }).explanation).toBe('The review is approved.');
    expect(mergeReadiness({ ...open, checks: 'none', review: 'none' })).toMatchObject({
      state: 'ready',
      explanation: 'No check or review is required.',
    });
    expect(mergeReadiness(open).state).toBe('ready');
    expect(mergeReadiness(open, 'unstable').state).toBe('ready');
  });

  it('describes a pull request that is not open', () => {
    expect(mergeReadiness({ ...open, state: 'merged' })).toMatchObject({
      state: 'merged',
      label: 'Merged',
      tone: 'success',
      reason: null,
    });
    expect(mergeReadiness({ ...open, state: 'closed', checks: 'failing' })).toMatchObject({
      state: 'closed',
      label: 'Closed',
    });
    expect(mergeReadiness({ ...open, state: 'draft' }, 'draft')).toMatchObject({
      state: 'draft',
      label: 'Draft',
    });
    expect(MERGE_READINESS_STATES).toContain('checking');
    expect(MERGE_BLOCK_REASONS).toHaveLength(6);
  });
});

describe('opening a pull request', () => {
  it('needs a title, and defaults to a ready pull request without description', () => {
    expect(OpenPullRequestRequestSchema.parse({ title: '  Add a health check ' })).toEqual({
      title: 'Add a health check',
      body: '',
      draft: false,
    });
    expect(
      OpenPullRequestRequestSchema.parse({ title: 't', body: 'Adds `GET /health`.', draft: true }),
    ).toEqual({ title: 't', body: 'Adds `GET /health`.', draft: true });
  });

  it('cannot name a head or a base branch', () => {
    const parsed = OpenPullRequestRequestSchema.parse({
      title: 't',
      head: 'main',
      base: 'release',
    });
    expect(Object.keys(parsed).sort()).toEqual(['body', 'draft', 'title']);
  });

  it.each([
    ['no title', {}],
    ['a blank title', { title: '   ' }],
    ['a title past the limit', { title: 't'.repeat(MAX_PULL_REQUEST_TITLE_LENGTH + 1) }],
    ['a body past the limit', { title: 't', body: 'b'.repeat(MAX_PULL_REQUEST_BODY_LENGTH + 1) }],
    ['a draft that is not a boolean', { title: 't', draft: 'yes' }],
  ])('rejects %s', (_name, body) => {
    expect(OpenPullRequestRequestSchema.safeParse(body).success).toBe(false);
  });

  it('maps every error code to an HTTP status and an error body', () => {
    expect(Object.keys(PULL_REQUEST_ERROR_HTTP_STATUS).sort()).toEqual(
      [...PULL_REQUEST_ERROR_CODES].sort(),
    );
    expect(PULL_REQUEST_ERROR_HTTP_STATUS).toMatchObject({
      not_configured: 501,
      no_branch: 409,
      forbidden: 403,
      rate_limited: 429,
    });
    for (const code of PULL_REQUEST_ERROR_CODES) {
      const body = {
        statusCode: PULL_REQUEST_ERROR_HTTP_STATUS[code],
        error: 'Error',
        message: 'Could not open the pull request',
        code,
      };
      expect(PullRequestApiErrorSchema.parse(body)).toEqual(body);
    }
    expect(
      PullRequestApiErrorSchema.safeParse({ statusCode: 500, error: 'e', message: 'm', code: 'x' })
        .success,
    ).toBe(false);
    expect(PULL_REQUEST_LINK_ORIGINS).toEqual(['agent', 'user', 'detected']);
    expect(PULL_REQUEST_REQUEST_TIMEOUT_MS).toBe(60_000);
  });
});

describe('chat pull request lookups', () => {
  it('recognizes GitHub and nested GitLab PR URLs without lookup-only fragments', () => {
    expect(
      parsePullRequestLink('https://github.com/acme/widgets/pull/87/?a=1#issuecomment-1'),
    ).toEqual({
      provider: 'github',
      origin: 'https://github.com',
      repository: { owner: 'acme', name: 'widgets' },
      number: 87,
      url: 'https://github.com/acme/widgets/pull/87',
    });
    expect(
      parsePullRequestLink('https://git.example/group/sub/project/-/merge_requests/12'),
    ).toMatchObject({
      provider: 'gitlab',
      repository: { owner: 'group/sub', name: 'project' },
      number: 12,
    });
  });

  it.each([
    'https://github.com/acme/widgets/issues/87',
    'https://github.com/acme/widgets/pull/0',
    'https://github.com/acme/widgets/pull/9007199254740992',
    'https://github.com/acme/widgets/pull/87/files',
    'https://user@github.com/acme/widgets/pull/87',
    'javascript://github.com/acme/widgets/pull/87',
  ])('does not interpret %s as a PR', (url) => {
    expect(parsePullRequestLink(url)).toBeNull();
  });

  it('bounds the query and allows null results', () => {
    const url = 'https://github.com/acme/widgets/pull/87';
    expect(PullRequestLookupUrlsSchema.parse(url)).toEqual([url]);
    expect(PullRequestLookupUrlsSchema.safeParse(Array(11).fill(url)).success).toBe(false);
    expect(PullRequestLookupSchema.parse([null])).toEqual([null]);
  });
});
