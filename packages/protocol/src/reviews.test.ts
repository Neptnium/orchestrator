import { describe, expect, it } from 'vitest';
import {
  canTransitionReviewRun,
  consistentReviewResult,
  decideReviewRequest,
  isTerminalReviewRunStatus,
  MAX_REVIEW_COMMENT_LENGTH,
  MAX_REVIEW_COMMENTS,
  MAX_REVIEW_SUMMARY_LENGTH,
  MAX_SESSION_REVIEW_RUNS,
  RequestReviewRequestSchema,
  REVIEW_COMMENT_SEVERITIES,
  REVIEW_ERROR_CODES,
  REVIEW_ERROR_HTTP_STATUS,
  REVIEW_RUN_STATUSES,
  REVIEW_TRIGGERS,
  REVIEW_VERDICTS,
  ReviewApiErrorSchema,
  ReviewCommentSchema,
  ReviewerAgentSchema,
  type ReviewRequestInput,
  type ReviewRun,
  reviewRunLabel,
  ReviewRunSchema,
  type ReviewRunStatus,
  SessionReviewsSchema,
  UpdateReviewRequestSchema,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const WORKER = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5a';
const REVIEWER = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5b';
const COMMAND = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5c';
const SHA = '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d';
const OLDER = `065ae1e${'0'.repeat(33)}`;
const TS = '2026-12-10T22:00:00.000Z';

const comment = {
  path: 'osint_multi_speed-trap_qr/README.2.md',
  line: 14,
  body: 'The flag format line still says 5 attempts; the challenge allows 3.',
  severity: 'blocking',
} as const;

const requested: ReviewRun = {
  id: ID,
  sessionId: WORKER,
  reviewerSessionId: null,
  pullRequestNumber: 95,
  pullRequestTitle: 'feat(osint_multi_speed-trap_qr): add Speed Trap motion-blur challenge',
  headCommit: SHA,
  agent: { driver: 'claude-code', model: 'opus', effort: null },
  trigger: 'manual',
  status: 'requested',
  verdict: null,
  summary: null,
  comments: [],
  delivery: null,
  reason: null,
  requestedAt: TS,
  startedAt: null,
  endedAt: null,
  archivedAt: null,
};
const changesRequested: ReviewRun = {
  ...requested,
  reviewerSessionId: REVIEWER,
  status: 'completed',
  verdict: 'changes_requested',
  summary: 'Two things to fix before merging.',
  comments: [
    comment,
    {
      path: 'osint_multi_speed-trap_qr/challenge.toml',
      line: 41,
      body: 'Say in the comment why only block 2 gets a limit.',
      severity: 'suggestion',
    },
  ],
  delivery: { commandId: COMMAND, deliveredAt: TS },
  startedAt: TS,
  endedAt: TS,
};
const approved: ReviewRun = {
  ...changesRequested,
  verdict: 'approved',
  summary: '',
  comments: [{ ...comment, severity: 'nit' }],
  delivery: null,
};

describe('review comments', () => {
  it('parse a comment on a line and on a whole file', () => {
    expect(ReviewCommentSchema.parse(comment)).toEqual(comment);
    expect(ReviewCommentSchema.parse({ ...comment, line: null }).line).toBeNull();
    expect(REVIEW_COMMENT_SEVERITIES).toEqual(['blocking', 'suggestion', 'nit']);
  });

  it.each([
    ['an absolute path', { ...comment, path: '/etc/passwd' }],
    ['a path leaving the repository', { ...comment, path: '../secrets.txt' }],
    ['a path inside .git', { ...comment, path: '.git/config' }],
    ['an empty path', { ...comment, path: '' }],
    ['line 0', { ...comment, line: 0 }],
    ['a fractional line', { ...comment, line: 1.5 }],
    ['an empty body', { ...comment, body: '' }],
    ['a body past the limit', { ...comment, body: 'x'.repeat(MAX_REVIEW_COMMENT_LENGTH + 1) }],
    ['an unknown severity', { ...comment, severity: 'critical' }],
    ['no severity', { path: comment.path, line: 1, body: 'b' }],
  ])('reject %s', (_name, value) => {
    expect(ReviewCommentSchema.safeParse(value).success).toBe(false);
  });

  it('agree with the verdict: an approval has no blocking comment', () => {
    expect(REVIEW_VERDICTS).toEqual(['approved', 'changes_requested']);
    expect(consistentReviewResult({ verdict: 'approved', comments: [] })).toBe(true);
    expect(
      consistentReviewResult({
        verdict: 'approved',
        comments: [{ severity: 'nit' }, { severity: 'suggestion' }],
      }),
    ).toBe(true);
    expect(
      consistentReviewResult({ verdict: 'approved', comments: [{ severity: 'blocking' }] }),
    ).toBe(false);
    expect(consistentReviewResult({ verdict: 'changes_requested', comments: [] })).toBe(true);
    expect(
      consistentReviewResult({
        verdict: 'changes_requested',
        comments: [{ severity: 'blocking' }],
      }),
    ).toBe(true);
  });
});

describe('reviewer agent', () => {
  it('names a driver, and a model and effort or their defaults', () => {
    expect(ReviewerAgentSchema.parse({ driver: 'codex', model: null, effort: null })).toEqual({
      driver: 'codex',
      model: null,
      effort: null,
    });
    expect(
      ReviewerAgentSchema.parse({ driver: 'claude-code', model: 'opus', effort: 'xhigh' }),
    ).toEqual({ driver: 'claude-code', model: 'opus', effort: 'xhigh' });
    expect(
      ReviewerAgentSchema.safeParse({ driver: 'gemini', model: null, effort: null }).success,
    ).toBe(false);
    expect(
      ReviewerAgentSchema.safeParse({ driver: 'codex', model: '', effort: null }).success,
    ).toBe(false);
    expect(
      ReviewerAgentSchema.safeParse({ driver: 'codex', model: null, effort: 'max' }).success,
    ).toBe(false);
    expect(ReviewerAgentSchema.safeParse({ driver: 'codex' }).success).toBe(false);
  });
});

describe('review run lifecycle', () => {
  it('has three final statuses', () => {
    expect(REVIEW_RUN_STATUSES).toEqual([
      'requested',
      'running',
      'completed',
      'cancelled',
      'failed',
    ]);
    expect(REVIEW_RUN_STATUSES.filter(isTerminalReviewRunStatus)).toEqual([
      'completed',
      'cancelled',
      'failed',
    ]);
  });

  it('allows exactly the forward transitions', () => {
    const allowed = new Set([
      'requested>running',
      'requested>completed',
      'requested>cancelled',
      'requested>failed',
      'running>completed',
      'running>cancelled',
      'running>failed',
    ]);
    for (const from of REVIEW_RUN_STATUSES) {
      for (const to of REVIEW_RUN_STATUSES) {
        expect([from, to, canTransitionReviewRun(from, to)]).toEqual([
          from,
          to,
          allowed.has(`${from}>${to}`),
        ]);
      }
    }
  });

  it('labels each state of a summary card', () => {
    const label = (status: ReviewRunStatus, verdict: ReviewRun['verdict'] = null) =>
      reviewRunLabel({ status, verdict });
    expect(label('requested')).toEqual({ label: 'Queued', tone: 'neutral', inProgress: true });
    expect(label('running')).toEqual({ label: 'Reviewing', tone: 'progress', inProgress: true });
    expect(label('completed', 'approved')).toEqual({
      label: 'Approved',
      tone: 'success',
      inProgress: false,
    });
    expect(label('completed', 'changes_requested')).toEqual({
      label: 'Changes requested',
      tone: 'attention',
      inProgress: false,
    });
    expect(label('cancelled')).toEqual({ label: 'Cancelled', tone: 'neutral', inProgress: false });
    expect(label('failed')).toEqual({ label: 'Failed', tone: 'danger', inProgress: false });
  });
});

describe('review runs', () => {
  it('parse a requested, a running and both completed runs unchanged', () => {
    const running = { ...requested, reviewerSessionId: REVIEWER, status: 'running', startedAt: TS };
    for (const run of [requested, running, changesRequested, approved]) {
      expect(ReviewRunSchema.parse(run)).toEqual(run);
    }
    expect(REVIEW_TRIGGERS).toEqual(['manual', 'rerun', 'auto']);
  });

  it('parse a cancelled and a failed run with their reason', () => {
    const cancelled = {
      ...requested,
      status: 'cancelled',
      reason: 'Replaced by a review of a newer commit.',
      endedAt: TS,
      archivedAt: TS,
    };
    expect(ReviewRunSchema.parse(cancelled)).toEqual(cancelled);
    const failed = {
      ...cancelled,
      status: 'failed',
      reason: 'The reviewer ended without a result.',
    };
    expect(ReviewRunSchema.parse(failed)).toEqual(failed);
  });

  it.each([
    ['a completed run without verdict', { ...changesRequested, verdict: null }],
    ['a completed run without summary', { ...changesRequested, summary: null }],
    ['a verdict on a run that is not completed', { ...requested, verdict: 'approved' }],
    ['a summary on a run that is not completed', { ...requested, summary: 's' }],
    ['comments on a run that is not completed', { ...requested, comments: [comment] }],
    ['an approval with a blocking comment', { ...approved, comments: [comment] }],
    ['an unknown status', { ...requested, status: 'queued' }],
    ['an unknown trigger', { ...requested, trigger: 'webhook' }],
    ['a short head commit', { ...requested, headCommit: '065ae1e' }],
    ['a pull request number of 0', { ...requested, pullRequestNumber: 0 }],
    [
      'a summary past the limit',
      { ...approved, summary: 's'.repeat(MAX_REVIEW_SUMMARY_LENGTH + 1) },
    ],
    [
      'too many comments',
      {
        ...changesRequested,
        comments: Array.from({ length: MAX_REVIEW_COMMENTS + 1 }, () => comment),
      },
    ],
    ['a delivery without command', { ...changesRequested, delivery: { deliveredAt: TS } }],
    ['a missing agent', { ...requested, agent: undefined }],
  ])('reject %s', (_name, run) => {
    expect(ReviewRunSchema.safeParse(run).success).toBe(false);
  });

  it('list the reviews of a session with the agent of the next run', () => {
    const reviews = {
      reviewer: { driver: 'codex', model: null, effort: null },
      runs: [changesRequested, requested],
    };
    expect(SessionReviewsSchema.parse(reviews)).toEqual(reviews);
    expect(SessionReviewsSchema.parse({ ...reviews, runs: [] }).runs).toEqual([]);
    expect(SessionReviewsSchema.safeParse({ runs: [] }).success).toBe(false);
    expect(
      SessionReviewsSchema.safeParse({
        ...reviews,
        runs: Array.from({ length: MAX_SESSION_REVIEW_RUNS + 1 }, () => requested),
      }).success,
    ).toBe(false);
  });
});

describe('review requests', () => {
  it('default to a first pass with the session reviewer', () => {
    expect(RequestReviewRequestSchema.parse({})).toEqual({ rerun: false, agent: null });
    expect(RequestReviewRequestSchema.parse({ rerun: true, agent: null })).toEqual({
      rerun: true,
      agent: null,
    });
    expect(
      RequestReviewRequestSchema.parse({ agent: { driver: 'codex', model: null, effort: 'high' } }),
    ).toEqual({ rerun: false, agent: { driver: 'codex', model: null, effort: 'high' } });
    expect(RequestReviewRequestSchema.safeParse({ rerun: 'yes' }).success).toBe(false);
    expect(RequestReviewRequestSchema.safeParse({ agent: { driver: 'codex' } }).success).toBe(
      false,
    );
  });

  it('archive or restore a run', () => {
    expect(UpdateReviewRequestSchema.parse({ archived: true })).toEqual({ archived: true });
    expect(UpdateReviewRequestSchema.safeParse({}).success).toBe(false);
    expect(UpdateReviewRequestSchema.safeParse({ archived: 'true' }).success).toBe(false);
  });

  it('answer every refusal with 409 and a code', () => {
    expect(REVIEW_ERROR_HTTP_STATUS).toBe(409);
    for (const code of REVIEW_ERROR_CODES) {
      const body = { statusCode: 409, error: 'Conflict', message: 'Refused', code };
      expect(ReviewApiErrorSchema.parse(body)).toEqual(body);
    }
    expect(
      ReviewApiErrorSchema.safeParse({
        statusCode: 409,
        error: 'Conflict',
        message: 'm',
        code: 'x',
      }).success,
    ).toBe(false);
  });
});

describe('decideReviewRequest', () => {
  const open = { state: 'open', headCommit: SHA } as const;
  const base: ReviewRequestInput = {
    pullRequest: open,
    runs: [],
    requestedBy: 'user',
    rerun: false,
  };
  const run = (status: ReviewRunStatus, headCommit = SHA) => ({ status, headCommit });

  it('starts a first review, manual or automatic', () => {
    expect(decideReviewRequest(base)).toEqual({ allowed: true, trigger: 'manual' });
    expect(decideReviewRequest({ ...base, requestedBy: 'auto' })).toEqual({
      allowed: true,
      trigger: 'auto',
    });
    expect(decideReviewRequest({ ...base, rerun: true })).toEqual({
      allowed: true,
      trigger: 'manual',
    });
  });

  it('needs an open pull request', () => {
    expect(decideReviewRequest({ ...base, pullRequest: null })).toEqual({
      allowed: false,
      code: 'no_pull_request',
    });
    for (const state of ['closed', 'merged'] as const) {
      expect(decideReviewRequest({ ...base, pullRequest: { state, headCommit: SHA } })).toEqual({
        allowed: false,
        code: 'pull_request_closed',
      });
    }
  });

  it('lets the user review a draft, not the automation', () => {
    const draft = { state: 'draft', headCommit: SHA } as const;
    expect(decideReviewRequest({ ...base, pullRequest: draft })).toEqual({
      allowed: true,
      trigger: 'manual',
    });
    expect(decideReviewRequest({ ...base, pullRequest: draft, requestedBy: 'auto' })).toEqual({
      allowed: false,
      code: 'pull_request_draft',
    });
  });

  it('runs one review at a time, even of another commit and even on rerun', () => {
    for (const status of ['requested', 'running'] as const) {
      for (const headCommit of [SHA, OLDER]) {
        expect(
          decideReviewRequest({ ...base, runs: [run(status, headCommit)], rerun: true }),
        ).toEqual({ allowed: false, code: 'review_in_progress' });
      }
    }
  });

  it('reviews a head commit again only on a rerun asked by the user', () => {
    const reviewed = { ...base, runs: [run('completed')] };
    expect(decideReviewRequest(reviewed)).toEqual({ allowed: false, code: 'already_reviewed' });
    expect(decideReviewRequest({ ...reviewed, rerun: true })).toEqual({
      allowed: true,
      trigger: 'rerun',
    });
    expect(decideReviewRequest({ ...reviewed, requestedBy: 'auto', rerun: true })).toEqual({
      allowed: false,
      code: 'already_reviewed',
    });
  });

  it('reviews a new head commit after a completed review of an older one', () => {
    const runs = [run('completed', OLDER)];
    expect(decideReviewRequest({ ...base, runs })).toEqual({ allowed: true, trigger: 'manual' });
    expect(decideReviewRequest({ ...base, runs, requestedBy: 'auto' })).toEqual({
      allowed: true,
      trigger: 'auto',
    });
  });

  it('lets the user ask again after a cancelled or failed run of the commit', () => {
    const runs = [run('cancelled'), run('failed')];
    expect(decideReviewRequest({ ...base, runs })).toEqual({ allowed: true, trigger: 'manual' });
    expect(decideReviewRequest({ ...base, runs, rerun: true })).toEqual({
      allowed: true,
      trigger: 'manual',
    });
  });

  it('never lets the automation try a head commit twice, so a failing review does not loop', () => {
    for (const status of ['completed', 'cancelled', 'failed'] as const) {
      expect(decideReviewRequest({ ...base, runs: [run(status)], requestedBy: 'auto' })).toEqual({
        allowed: false,
        code: 'already_reviewed',
      });
    }
    expect(
      decideReviewRequest({ ...base, runs: [run('failed', OLDER)], requestedBy: 'auto' }),
    ).toEqual({ allowed: true, trigger: 'auto' });
  });
});
