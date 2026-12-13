import {
  MAX_PULL_REQUEST_CHECKS,
  MAX_PULL_REQUEST_COMMITS,
  MAX_PULL_REQUEST_REVIEWS,
  PullRequestDetailSchema,
  SessionPullRequestSchema,
  toSessionPullRequest,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import type { CheckRun, PullRequestDetails, Review } from '../git-host/git-host-provider.js';
import {
  checksOutcome,
  type HostSnapshot,
  mergeValidators,
  onSameHost,
  PULL_REQUEST_COPY_VERSION,
  pullRequestChanges,
  repositoryOf,
  sameCopy,
  sameValidators,
  toPullRequestCopy,
  toPullRequestDetail,
  toSessionPullRequestSummary,
  UnusablePullRequestError,
  withFirstSeenTimes,
} from './pull-request-mapping.js';
import type { PullRequestRow } from './pull-request-tables.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);

function pull(overrides: Partial<PullRequestDetails> = {}): PullRequestDetails {
  return {
    id: '9500',
    number: 95,
    url: 'https://github.example/acme/widgets/pull/95',
    title: 'feat: speed trap',
    body: null,
    state: 'open',
    draft: false,
    author: 'octocat',
    head: {
      ref: 'orch/speed-trap/root',
      sha: HEAD,
      repository: { owner: 'acme', name: 'widgets' },
    },
    base: { ref: 'main', sha: BASE, repository: { owner: 'acme', name: 'widgets' } },
    createdAt: '2026-12-10T19:00:00Z',
    updatedAt: '2026-12-10T21:00:00Z',
    closedAt: null,
    mergedAt: null,
    mergeability: { mergeable: true, state: 'clean' },
    commitCount: 3,
    additions: 862,
    deletions: 0,
    changedFiles: 50,
    checksSource: { kind: 'commit', sha: HEAD },
    ...overrides,
  };
}

function snapshot(overrides: Partial<HostSnapshot> = {}): HostSnapshot {
  return {
    pull: pull(),
    commits: [],
    checkRuns: [],
    status: { sha: HEAD, state: 'pending', statuses: [] },
    reviews: [],
    comments: null,
    validators: {},
    ...overrides,
  };
}

function run(name: string, overrides: Partial<CheckRun> = {}): CheckRun {
  return {
    id: name,
    name,
    headSha: HEAD,
    status: 'completed',
    conclusion: 'success',
    app: 'ci',
    url: `https://github.example/acme/widgets/runs/${name}`,
    title: null,
    summary: null,
    startedAt: null,
    completedAt: null,
    ...overrides,
  };
}

function review(id: string, state: Review['state'], overrides: Partial<Review> = {}): Review {
  return {
    id,
    author: 'reviewer',
    state,
    body: '',
    commitSha: HEAD,
    submittedAt: `2026-12-10T20:${id.padStart(2, '0')}:00Z`,
    url: null,
    ...overrides,
  };
}

/** A stored row holding the copy of a snapshot, as the sync would write it. */
function rowOf(input: HostSnapshot, overrides: Partial<PullRequestRow> = {}): PullRequestRow {
  const now = new Date('2026-12-10T21:00:02Z');
  return {
    session_id: '01900000-0000-7000-8000-000000000001',
    host: 'github',
    repo_owner: 'acme',
    repo_name: 'widgets',
    repository_checked_at: now,
    number: input.pull.number,
    link_origin: 'detected',
    linked_at: now,
    ...toPullRequestCopy(input),
    review_change_pending: false,
    checks_pending: null,
    ci_occurrence: null,
    auto_fix_in_progress: false,
    etags: {},
    automation_seen: null,
    synced_at: now,
    changed_at: now,
    next_sync_at: now,
    not_before: null,
    sync_requested_at: null,
    sync_failures: 0,
    sync_error: null,
    sync_error_kind: null,
    sync_error_at: null,
    ci_fix_attempts: 0,
    conflict_fix_attempts: 0,
    conflict_episode: 0,
    was_mergeable: true,
    auto_fix_command_id: null,
    auto_fix_since_seq: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

describe('the copy of a pull request', () => {
  it('gives a detail the protocol accepts, and the summary the board derives from it', () => {
    const input = snapshot({
      commits: [
        {
          sha: HEAD,
          message: 'fix: limit the flag to 3 attempts\n\nBody of the message.',
          authorName: 'cctf-maintainer',
          authorLogin: 'octocat',
          authoredAt: '2026-12-10T20:13:00Z',
          url: `https://github.example/acme/widgets/commit/${HEAD}`,
        },
      ],
      checkRuns: [run('build'), run('lint', { status: 'in_progress', conclusion: null })],
      reviews: [review('1', 'commented', { body: 'Looks promising.' })],
    });
    const row = rowOf(input);
    const detail = PullRequestDetailSchema.parse(toPullRequestDetail(row));
    expect(detail).toMatchObject({
      host: 'github',
      repository: { owner: 'acme', name: 'widgets' },
      number: 95,
      state: 'open',
      draft: false,
      author: 'octocat',
      head: { ref: 'orch/speed-trap/root', sha: HEAD },
      base: { ref: 'main', sha: BASE },
      changedFiles: 50,
      additions: 862,
      deletions: 0,
      commitCount: 3,
      commits: [
        {
          sha: HEAD,
          subject: 'fix: limit the flag to 3 attempts',
          authoredAt: '2026-12-10T20:13:00.000Z',
          authorName: 'cctf-maintainer',
        },
      ],
      checks: {
        state: 'pending',
        items: [
          { name: 'build', state: 'passing' },
          { name: 'lint', state: 'pending' },
        ],
      },
      reviews: { state: 'required', items: [{ id: '1', source: 'host', state: 'commented' }] },
      mergeability: { state: 'mergeable', hostState: 'clean' },
      createdAt: '2026-12-10T19:00:00.000Z',
      syncedAt: '2026-12-10T21:00:02.000Z',
    });
    // The card and the panel agree: both come from the same stored columns.
    const summary = toSessionPullRequestSummary({
      pr_number: row.number,
      pr_url: row.url,
      pr_state: row.state,
      pr_checks_state: row.checks_state,
      pr_review_state: row.review_state,
      pr_mergeability: row.mergeability,
      pr_auto_fix_in_progress: row.auto_fix_in_progress,
    });
    expect(SessionPullRequestSchema.parse(summary)).toEqual(toSessionPullRequest(detail));
  });

  it('gives no detail and no summary while no pull request is linked', () => {
    const row = rowOf(snapshot(), { number: null, state: null });
    expect(toPullRequestDetail(row)).toBeNull();
    expect(
      toSessionPullRequestSummary({
        pr_number: null,
        pr_url: null,
        pr_state: null,
        pr_checks_state: null,
        pr_review_state: null,
        pr_mergeability: null,
        pr_auto_fix_in_progress: null,
      }),
    ).toBeNull();
  });

  it.each([
    ['open', false, 'open'],
    ['open', true, 'draft'],
    ['closed', false, 'closed'],
    ['closed', true, 'closed'],
    ['merged', false, 'merged'],
  ] as const)('maps the host state %s (draft: %s) to %s', (state, draft, expected) => {
    const copy = toPullRequestCopy(snapshot({ pull: pull({ state, draft }) }));
    expect(copy.state).toBe(expected);
    expect(copy.draft).toBe(draft);
    expect(
      PullRequestDetailSchema.safeParse(
        toPullRequestDetail(rowOf(snapshot({ pull: pull({ state, draft }) }))),
      ).success,
    ).toBe(true);
  });

  it.each([
    [true, 'clean', 'mergeable'],
    [true, 'unstable', 'mergeable'],
    [true, 'blocked', 'mergeable'],
    [true, 'behind', 'mergeable'],
    [true, 'draft', 'mergeable'],
    [false, 'conflicting', 'conflicting'],
    [null, 'conflicting', 'conflicting'],
    [null, 'unknown', 'unknown'],
  ] as const)('maps mergeable %s with the host state %s to %s', (mergeable, state, expected) => {
    const copy = toPullRequestCopy(
      snapshot({ pull: pull({ mergeability: { mergeable, state } }) }),
    );
    expect(copy.mergeability).toBe(expected);
    expect(copy.merge_state).toBe(state);
  });

  it('refuses a pull request the protocol cannot carry', () => {
    const http = snapshot({ pull: pull({ url: 'http://ghes.internal/acme/widgets/pull/95' }) });
    expect(() => toPullRequestCopy(http)).toThrow(UnusablePullRequestError);
    const long = snapshot({ pull: pull({ url: `https://github.example/${'x'.repeat(500)}` }) });
    expect(() => toPullRequestCopy(long)).toThrow(UnusablePullRequestError);
    const badHead = snapshot({
      pull: pull({ head: { ref: 'x', sha: 'not-a-sha', repository: null } }),
    });
    expect(() => toPullRequestCopy(badHead)).toThrow(UnusablePullRequestError);
    const noDate = snapshot({ pull: pull({ createdAt: 'yesterday' }) });
    expect(() => toPullRequestCopy(noDate)).toThrow(UnusablePullRequestError);
  });

  it('brings every value within the limits of the detail', () => {
    const longName = 'n'.repeat(400);
    const input = snapshot({
      pull: pull({ author: longName, additions: -1, changedFiles: 1.5, commitCount: null }),
      commits: [
        ...Array.from({ length: MAX_PULL_REQUEST_COMMITS + 5 }, (_, index) => ({
          sha: index.toString(16).padStart(40, '0'),
          message: `${'s'.repeat(300)}\nbody`,
          authorName: longName,
          authorLogin: null,
          authoredAt: 'not a date',
          url: 'http://insecure.example/commit',
        })),
        {
          sha: 'short',
          message: 'skipped',
          authorName: null,
          authorLogin: null,
          authoredAt: null,
          url: '',
        },
      ],
      checkRuns: Array.from({ length: MAX_PULL_REQUEST_CHECKS + 3 }, (_, index) =>
        run(`check-${index.toString().padStart(4, '0')}`, {
          url: 'javascript:alert(1)',
          conclusion: index === MAX_PULL_REQUEST_CHECKS + 2 ? 'failure' : 'success',
        }),
      ),
      status: {
        sha: HEAD,
        state: 'success',
        statuses: [
          { context: '', state: 'success', description: null, targetUrl: null, updatedAt: '' },
          {
            context: 'c'.repeat(300),
            state: 'success',
            description: null,
            targetUrl: null,
            updatedAt: '',
          },
        ],
      },
      reviews: Array.from({ length: MAX_PULL_REQUEST_REVIEWS + 2 }, (_, index) =>
        review(String(index), 'commented', {
          author: longName,
          body: 'b'.repeat(5000),
          commitSha: 'nope',
          submittedAt: null,
          url: 'http://insecure.example/review',
        }),
      ),
    });
    const detail = PullRequestDetailSchema.parse(toPullRequestDetail(rowOf(input)));
    expect(detail.author).toHaveLength(200);
    expect(detail).toMatchObject({ additions: null, changedFiles: null, commitCount: null });
    expect(detail.commits).toHaveLength(MAX_PULL_REQUEST_COMMITS);
    // The latest commits are kept, the one without a commit id is left out.
    expect(detail.commits.at(-1)?.sha).toBe(
      (MAX_PULL_REQUEST_COMMITS + 4).toString(16).padStart(40, '0'),
    );
    expect(detail.commits[0]).toMatchObject({ authoredAt: null, url: null });
    expect(detail.commits[0]?.subject).toHaveLength(200);
    expect(detail.checks.items).toHaveLength(MAX_PULL_REQUEST_CHECKS);
    expect(detail.checks.items.every((check) => check.url === null)).toBe(true);
    expect(detail.checks.items[0]?.name).toBe('(unnamed check)');
    // The failing check is beyond the listed ones and still decides the state.
    expect(detail.checks.state).toBe('failing');
    expect(detail.reviews.items).toHaveLength(MAX_PULL_REQUEST_REVIEWS);
    expect(detail.reviews.items[0]).toMatchObject({ id: '2', commitSha: null, url: null });
    expect(detail.reviews.items[0]?.summary).toHaveLength(2000);
  });
});

describe('the checks of a head commit', () => {
  it.each([
    ['queued', null, 'pending'],
    ['in_progress', null, 'pending'],
    ['completed', 'success', 'passing'],
    ['completed', 'skipped', 'skipped'],
    ['completed', 'neutral', 'skipped'],
    ['completed', 'failure', 'failing'],
    ['completed', 'cancelled', 'failing'],
    ['completed', 'timed_out', 'failing'],
    ['completed', 'action_required', 'failing'],
    ['completed', 'stale', 'failing'],
    ['completed', 'unknown', 'failing'],
  ] as const)('maps a check run %s / %s to %s', (status, conclusion, expected) => {
    const outcome = checksOutcome([run('one', { status, conclusion })], null);
    expect(outcome.items).toEqual([
      { name: 'one', state: expected, url: 'https://github.example/acme/widgets/runs/one' },
    ]);
    expect(outcome.pending).toBe(expected === 'pending');
    expect(outcome.failing.map((check) => check.name)).toEqual(
      expected === 'failing' ? ['one'] : [],
    );
  });

  it.each([
    ['pending', 'pending'],
    ['success', 'passing'],
    ['failure', 'failing'],
    ['error', 'failing'],
  ] as const)('maps a commit status %s to %s', (state, expected) => {
    const outcome = checksOutcome(null, {
      sha: HEAD,
      state: 'pending',
      statuses: [
        { context: 'ci/legacy', state, description: 'Legacy CI', targetUrl: null, updatedAt: '' },
      ],
    });
    expect(outcome.items).toEqual([{ name: 'ci/legacy', state: expected, url: null }]);
  });

  it('combines every check: none, failing first, then pending, else passing', () => {
    expect(checksOutcome([], null).state).toBe('none');
    expect(checksOutcome(null, null).state).toBe('none');
    expect(checksOutcome([run('a'), run('b', { conclusion: 'skipped' })], null).state).toBe(
      'passing',
    );
    expect(
      checksOutcome([run('a'), run('b', { status: 'queued', conclusion: null })], null).state,
    ).toBe('pending');
    const mixed = checksOutcome(
      [run('b', { status: 'in_progress', conclusion: null }), run('a', { conclusion: 'failure' })],
      {
        sha: HEAD,
        state: 'failure',
        statuses: [
          {
            context: 'c',
            state: 'error',
            description: 'boom',
            targetUrl: 'https://ci.example/c',
            updatedAt: '',
          },
        ],
      },
    );
    expect(mixed.state).toBe('failing');
    expect(mixed.pending).toBe(true);
    expect(mixed.items.map((check) => check.name)).toEqual(['a', 'b', 'c']);
    expect(mixed.failing).toEqual([
      { name: 'a', detail: null, url: 'https://github.example/acme/widgets/runs/a' },
      { name: 'c', detail: 'boom', url: 'https://ci.example/c' },
    ]);
  });

  it('keeps what a failing check says about itself', () => {
    const outcome = checksOutcome(
      [run('build', { conclusion: 'failure', title: '2 errors', summary: 'src/a.ts: type error' })],
      null,
    );
    expect(outcome.failing[0]?.detail).toBe('2 errors\nsrc/a.ts: type error');
  });
});

describe('the review state', () => {
  const stateOf = (reviews: Review[]) => toPullRequestCopy(snapshot({ reviews })).review_state;

  it('is required until a reviewer decides', () => {
    expect(stateOf([])).toBe('required');
    expect(stateOf([review('1', 'commented'), review('2', 'pending', { submittedAt: null })])).toBe(
      'required',
    );
  });

  it('follows the latest decision of each reviewer', () => {
    expect(stateOf([review('1', 'approved')])).toBe('approved');
    expect(stateOf([review('1', 'changes_requested')])).toBe('changes_requested');
    expect(stateOf([review('1', 'changes_requested'), review('2', 'approved')])).toBe('approved');
    expect(stateOf([review('1', 'approved'), review('2', 'dismissed')])).toBe('required');
    expect(
      stateOf([review('1', 'approved'), review('2', 'changes_requested', { author: 'second' })]),
    ).toBe('changes_requested');
  });
});

describe('the repository of a session', () => {
  it('reads owner and name from an https URL of exactly two segments', () => {
    expect(repositoryOf('https://github.com/Acme/Widgets')).toEqual({
      host: 'github.com',
      owner: 'Acme',
      name: 'Widgets',
    });
    expect(repositoryOf('https://github.com/acme/widgets.git/')).toMatchObject({ name: 'widgets' });
    expect(repositoryOf('https://ghes.example:8443/acme/widgets')?.host).toBe('ghes.example:8443');
  });

  it.each([
    'http://github.com/acme/widgets',
    'https://github.com/acme',
    'https://gitlab.com/group/subgroup/project',
    'https://user:secret@github.com/acme/widgets',
    'https://github.com/acme/widgets?x=1',
    'https://github.com/acme/wid%20gets',
    'https://github.com/../widgets',
    'not a url',
  ])('names no repository for %s', (url) => {
    expect(repositoryOf(url)).toBeNull();
  });

  it('tells whether the git host put the repository where the session says', () => {
    expect(onSameHost('https://github.com/acme/widgets', 'https://github.com/acme/widgets')).toBe(
      true,
    );
    // A renamed repository answers under its new name, on the same host.
    expect(
      onSameHost('https://github.com/acme/widgets', 'https://github.com/acme/gadgets.git'),
    ).toBe(true);
    expect(onSameHost('https://gitlab.com/acme/widgets', 'https://github.com/acme/widgets')).toBe(
      false,
    );
    expect(onSameHost('https://github.com/acme/widgets', 'nonsense')).toBe(false);
  });
});

describe('stored validators', () => {
  const parts = {
    pullRequest: 'W/"1"',
    commits: 'W/"2"',
    checkRuns: 'W/"3"',
    statuses: 'W/"4"',
    reviews: 'W/"5"',
  };

  it('are the same only for the same ETag of every part read, in the current format', () => {
    const stored = mergeValidators({}, parts);
    expect(stored.version).toBe(PULL_REQUEST_COPY_VERSION);
    expect(sameValidators(stored, parts)).toBe(true);
    expect(sameValidators(stored, { ...parts, checkRuns: 'W/"other"' })).toBe(false);
    // A part without a validator cannot be told unchanged.
    expect(sameValidators(stored, { ...parts, reviews: null })).toBe(false);
    // Another format: the copy is written again even with the same answers.
    expect(sameValidators({ ...stored, version: PULL_REQUEST_COPY_VERSION - 1 }, parts)).toBe(
      false,
    );
    expect(sameValidators({}, parts)).toBe(false);
  });

  it('keep the validator of a part that was not read this time', () => {
    const withComments = mergeValidators({}, { ...parts, comments: 'W/"6"' });
    expect(sameValidators(withComments, parts)).toBe(true);
    expect(mergeValidators(withComments, parts).parts?.comments).toBe('W/"6"');
    // Read again, it counts again.
    expect(sameValidators(withComments, { ...parts, comments: 'W/"7"' })).toBe(false);
    expect(sameValidators(mergeValidators({}, parts), { ...parts, comments: 'W/"6"' })).toBe(false);
  });
});

describe('pullRequestChanges', () => {
  const stored = { number: 95, state: 'open', head_sha: HEAD } as const;
  const read = { state: 'open', head_sha: HEAD } as const;
  const NEXT = 'c'.repeat(40);

  it('reports nothing when the same pull request was read as it was', () => {
    expect(pullRequestChanges(stored, 95, read)).toEqual([]);
    expect(
      pullRequestChanges({ ...stored, state: 'draft' }, 95, { ...read, state: 'draft' }),
    ).toEqual([]);
    // Back to a draft is not something anyone acts upon.
    expect(pullRequestChanges(stored, 95, { ...read, state: 'draft' })).toEqual([]);
  });

  it('reports a link, also to another pull request than the one stored', () => {
    const none = { number: null, state: null, head_sha: null };
    expect(pullRequestChanges(none, 95, read)).toEqual(['linked']);
    expect(pullRequestChanges(none, 95, { ...read, state: 'draft' })).toEqual(['linked']);
    // Another pull request: its head and state are not compared with the old one's.
    expect(
      pullRequestChanges({ ...stored, state: 'closed' }, 96, { ...read, head_sha: NEXT }),
    ).toEqual(['linked']);
    expect(pullRequestChanges(none, 95, { ...read, state: 'merged' })).toEqual([
      'linked',
      'merged',
    ]);
    expect(
      pullRequestChanges({ ...stored, state: 'closed' }, 96, { ...read, state: 'closed' }),
    ).toEqual(['linked', 'closed']);
  });

  it('reports ready, a new head commit, closed and merged, each when it happens', () => {
    expect(pullRequestChanges({ ...stored, state: 'draft' }, 95, read)).toEqual(['ready']);
    expect(pullRequestChanges(stored, 95, { ...read, head_sha: NEXT })).toEqual(['head_changed']);
    expect(
      pullRequestChanges({ ...stored, state: 'draft' }, 95, { ...read, head_sha: NEXT }),
    ).toEqual(['ready', 'head_changed']);
    expect(pullRequestChanges(stored, 95, { ...read, state: 'closed' })).toEqual(['closed']);
    expect(pullRequestChanges(stored, 95, { ...read, state: 'merged' })).toEqual(['merged']);
    expect(
      pullRequestChanges({ ...stored, state: 'draft' }, 95, { state: 'merged', head_sha: NEXT }),
    ).toEqual(['head_changed', 'merged']);
    // Already known: not told again.
    expect(
      pullRequestChanges({ ...stored, state: 'closed' }, 95, { ...read, state: 'closed' }),
    ).toEqual([]);
    expect(
      pullRequestChanges({ ...stored, state: 'merged' }, 95, { ...read, state: 'merged' }),
    ).toEqual([]);
    // Closed, then merged after all (reopened and merged between two readings).
    expect(
      pullRequestChanges({ ...stored, state: 'closed' }, 95, { ...read, state: 'merged' }),
    ).toEqual(['merged']);
  });
});

describe('sameCopy', () => {
  it('compares dates by time and JSON whatever the key order', () => {
    const input = snapshot({
      checkRuns: [run('build')],
      reviews: [review('1', 'approved')],
    });
    const copy = toPullRequestCopy(input);
    const row = rowOf(input, {
      // As Postgres returns jsonb: other key order, new Date objects.
      checks: [
        { url: 'https://github.example/acme/widgets/runs/build', state: 'passing', name: 'build' },
      ],
      host_created_at: new Date(copy.host_created_at.getTime()),
    });
    expect(sameCopy(row, copy)).toBe(true);
    expect(sameCopy(row, { ...copy, title: 'another title' })).toBe(false);
    expect(sameCopy(row, { ...copy, checks: [] })).toBe(false);
    expect(sameCopy(row, { ...copy, host_updated_at: new Date(0) })).toBe(false);
    expect(sameCopy({ ...row, closed_at: null }, { ...copy, closed_at: new Date(0) })).toBe(false);
  });
});

describe('withFirstSeenTimes', () => {
  const review = (
    id: string,
    state: 'approved' | 'changes_requested' | 'pending',
    submittedAt: string | null,
  ) => ({
    id,
    source: 'host' as const,
    author: id,
    state,
    summary: '',
    commitSha: null,
    submittedAt,
    url: null,
  });
  const now = new Date('2026-12-13T10:00:00.000Z');

  it('dates an undated review when first seen, then keeps that time', () => {
    const first = withFirstSeenTimes([review('reviewer:1', 'changes_requested', null)], [], now);
    expect(first[0]?.submittedAt).toBe(now.toISOString());
    const later = withFirstSeenTimes(
      [review('reviewer:1', 'changes_requested', null)],
      first,
      new Date('2026-12-13T11:00:00.000Z'),
    );
    expect(later[0]?.submittedAt).toBe(now.toISOString());
  });

  it('dates it anew when its state changed, and leaves dated and pending reviews alone', () => {
    const previous = [review('reviewer:1', 'changes_requested', '2026-12-01T00:00:00.000Z')];
    const reviews = withFirstSeenTimes(
      [
        review('reviewer:1', 'approved', null),
        review('reviewer:2', 'approved', '2026-12-02T00:00:00.000Z'),
        review('reviewer:3', 'pending', null),
      ],
      previous,
      now,
    );
    expect(reviews.map((item) => item.submittedAt)).toEqual([
      now.toISOString(),
      '2026-12-02T00:00:00.000Z',
      null,
    ]);
  });
});
