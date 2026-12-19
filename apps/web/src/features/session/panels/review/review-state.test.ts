import {
  REVIEW_ERROR_CODES,
  ReviewRunSchema,
  type ReviewComment,
  type ReviewRun,
  type SessionPullRequest,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { drivers } from '../../../../../test/fixtures/v2';
import {
  HEAD_COMMIT,
  UNDELIVERED_COMMENTS,
  reviewScenario,
} from '../../../../../test/fixtures/v2/session/panels/review/data';
import { fixtureId, fixtureTime } from '../../../../../test/fixtures/v2/shared/ids';
import { workerBySlug } from '../../../../../test/fixtures/v2/shared/sessions';
import {
  REVIEW_ERROR_MESSAGES,
  archivePermission,
  cancelPermission,
  deliverPermission,
  deliveryLine,
  groupCommentsByFile,
  layoutRuns,
  reviewLoopOf,
  reviewPullRequestOf,
  reviewerAgentLabel,
  reviewerChoices,
  runAgeLabel,
  runFacts,
  triggerActionOf,
  type ReviewPullRequest,
} from './review-state';

/** Another head commit than the pull request's. */
const OLD_HEAD = `9c41d7a${HEAD_COMMIT.slice(7)}`;

/** An open pull request at {@link HEAD_COMMIT}. */
const OPEN: ReviewPullRequest = { number: 95, state: 'open', headCommit: HEAD_COMMIT, title: 'T' };

/**
 * A review run with a status, for a head commit.
 *
 * @param n - Id number; also orders the runs (a higher number was requested later).
 * @param status - Status.
 * @param extra - Other fields.
 * @returns The run, parsed.
 */
function runOf(n: number, status: ReviewRun['status'], extra: Partial<ReviewRun> = {}): ReviewRun {
  const completed = status === 'completed';
  return ReviewRunSchema.parse({
    id: fixtureId(7, n),
    sessionId: fixtureId(2, 5),
    reviewerSessionId: null,
    pullRequestNumber: 95,
    pullRequestTitle: 'T',
    headCommit: HEAD_COMMIT,
    agent: { driver: 'codex', model: null, effort: null },
    trigger: 'manual',
    status,
    verdict: completed ? 'approved' : null,
    summary: completed ? '' : null,
    comments: [],
    delivery: null,
    reason: null,
    requestedAt: fixtureTime(n),
    startedAt: status === 'requested' ? null : fixtureTime(n, 10),
    endedAt: ['completed', 'cancelled', 'failed'].includes(status) ? fixtureTime(n + 5) : null,
    archivedAt: null,
    ...extra,
  });
}

describe('reviewLoopOf', () => {
  it('has no pull request, or a closed one', () => {
    expect(reviewLoopOf(null, [])).toEqual({ kind: 'no_pull_request' });
    expect(reviewLoopOf({ ...OPEN, state: 'merged' }, [runOf(1, 'running')])).toEqual({
      kind: 'closed',
      state: 'merged',
    });
    expect(reviewLoopOf({ ...OPEN, state: 'closed' }, [])).toEqual({
      kind: 'closed',
      state: 'closed',
    });
  });

  it('is ready when nothing reviewed the head commit', () => {
    expect(reviewLoopOf(OPEN, [])).toEqual({
      kind: 'ready',
      headCommit: HEAD_COMMIT,
      draft: false,
      reviewedBefore: false,
    });
    expect(
      reviewLoopOf({ ...OPEN, state: 'draft' }, [runOf(1, 'completed', { headCommit: OLD_HEAD })]),
    ).toEqual({ kind: 'ready', headCommit: HEAD_COMMIT, draft: true, reviewedBefore: true });
  });

  it.each(['requested', 'running', 'completed', 'cancelled', 'failed'] as const)(
    'is at the head commit run when it is %s',
    (status) => {
      const run = runOf(2, status);
      expect(reviewLoopOf(OPEN, [runOf(1, 'completed'), run])).toEqual({ kind: 'run', run });
    },
  );

  it('follows a run in progress even for an older head commit', () => {
    const running = runOf(1, 'running', { headCommit: OLD_HEAD });
    expect(reviewLoopOf(OPEN, [runOf(2, 'failed'), running])).toEqual({
      kind: 'run',
      run: running,
    });
  });

  it('uses the newest run when the head commit is unknown', () => {
    const newest = runOf(3, 'completed', { headCommit: OLD_HEAD });
    expect(reviewLoopOf({ ...OPEN, headCommit: null }, [runOf(1, 'failed'), newest])).toEqual({
      kind: 'run',
      run: newest,
    });
  });
});

describe('triggerActionOf', () => {
  it('cancels the run in progress', () => {
    const run = runOf(1, 'requested');
    expect(triggerActionOf(OPEN, [run])).toEqual({ kind: 'cancel', run });
  });

  it('triggers a first review, and one after a cancelled or failed run', () => {
    const allowed = { kind: 'request', rerun: false, refusal: null };
    expect(triggerActionOf(OPEN, [])).toEqual(allowed);
    expect(triggerActionOf(OPEN, [runOf(1, 'cancelled'), runOf(2, 'failed')])).toEqual(allowed);
    expect(triggerActionOf({ ...OPEN, state: 'draft' }, [])).toEqual(allowed);
  });

  it('re-runs a head commit that has a completed run', () => {
    expect(triggerActionOf(OPEN, [runOf(1, 'completed')])).toEqual({
      kind: 'request',
      rerun: true,
      refusal: null,
    });
    // An older head commit's review does not count.
    expect(triggerActionOf(OPEN, [runOf(1, 'completed', { headCommit: OLD_HEAD })])).toEqual({
      kind: 'request',
      rerun: false,
      refusal: null,
    });
  });

  it('offers a re-run after the server said the unknown head was reviewed', () => {
    const unknown = { ...OPEN, headCommit: null };
    expect(triggerActionOf(unknown, [runOf(1, 'completed')])).toMatchObject({ rerun: false });
    expect(triggerActionOf(unknown, [runOf(1, 'completed')], true)).toMatchObject({ rerun: true });
  });

  it('is refused without a pull request, or when it is closed or merged', () => {
    expect(triggerActionOf(null, [])).toEqual({
      kind: 'request',
      rerun: false,
      refusal: 'no_pull_request',
    });
    for (const state of ['closed', 'merged'] as const) {
      expect(triggerActionOf({ ...OPEN, state }, [])).toMatchObject({
        refusal: 'pull_request_closed',
      });
    }
  });
});

describe('run permissions', () => {
  it('cancels only a run that is not final, archives only a final one', () => {
    for (const status of ['requested', 'running'] as const) {
      expect(cancelPermission({ status })).toEqual({ allowed: true });
      expect(archivePermission({ status })).toEqual({ allowed: false, code: 'not_finished' });
    }
    for (const status of ['completed', 'cancelled', 'failed'] as const) {
      expect(cancelPermission({ status })).toEqual({ allowed: false, code: 'already_finished' });
      expect(archivePermission({ status })).toEqual({ allowed: true });
    }
  });

  it('delivers the comments of a completed run once, to a session that has not ended', () => {
    const comments = UNDELIVERED_COMMENTS;
    const delivery = { commandId: fixtureId(4, 1), deliveredAt: fixtureTime(1) };
    expect(deliverPermission({ status: 'completed', comments, delivery: null }, false)).toEqual({
      allowed: true,
    });
    expect(deliverPermission({ status: 'running', comments: [], delivery: null }, false)).toEqual({
      allowed: false,
      code: 'not_completed',
    });
    expect(deliverPermission({ status: 'completed', comments: [], delivery: null }, false)).toEqual(
      {
        allowed: false,
        code: 'not_completed',
      },
    );
    expect(deliverPermission({ status: 'completed', comments, delivery }, false)).toEqual({
      allowed: false,
      code: 'already_delivered',
    });
    expect(deliverPermission({ status: 'completed', comments, delivery: null }, true)).toEqual({
      allowed: false,
      code: 'session_closed',
    });
  });

  it('has its own short message for every refusal code', () => {
    const messages = REVIEW_ERROR_CODES.map((code) => REVIEW_ERROR_MESSAGES[code]);
    expect(messages.every((message) => message.length > 0 && message.length <= 80)).toBe(true);
    expect(new Set(messages).size).toBe(REVIEW_ERROR_CODES.length);
  });
});

describe('groupCommentsByFile', () => {
  it('keeps files in the order first mentioned, then whole-file comments and lines in order', () => {
    const comment = (path: string, line: number | null, body: string): ReviewComment => ({
      path,
      line,
      body,
      severity: 'nit',
    });
    const groups = groupCommentsByFile([
      comment('b.py', 30, 'b30'),
      comment('a.md', 4, 'a4'),
      comment('b.py', 12, 'b12'),
      comment('b.py', null, 'b-file'),
      comment('b.py', 12, 'b12-second'),
      comment('a.md', null, 'a-file'),
    ]);
    expect(groups.map((group) => group.path)).toEqual(['b.py', 'a.md']);
    expect(groups[0]!.comments.map((c) => c.body)).toEqual(['b-file', 'b12', 'b12-second', 'b30']);
    expect(groups[1]!.comments.map((c) => c.body)).toEqual(['a-file', 'a4']);
  });

  it('groups the sample review by its three files', () => {
    expect(groupCommentsByFile(UNDELIVERED_COMMENTS).map((group) => group.comments.length)).toEqual(
      [2, 1, 1],
    );
  });
});

describe('layoutRuns', () => {
  it('shows the newest run not archived, the others below, the archived ones apart', () => {
    const archived = runOf(5, 'completed', { archivedAt: fixtureTime(9) });
    const runs = [runOf(1, 'failed'), archived, runOf(3, 'completed'), runOf(2, 'cancelled')];
    const layout = layoutRuns(runs);
    expect(layout.latest?.id).toBe(fixtureId(7, 3));
    expect(layout.history.map((run) => run.id)).toEqual([fixtureId(7, 2), fixtureId(7, 1)]);
    expect(layout.archived).toEqual([archived]);
  });

  it('lays out the twelve-entry history scenario', () => {
    const { reviews } = reviewScenario('history', workerBySlug('speed-trap'));
    const layout = layoutRuns('runs' in reviews ? reviews.runs : []);
    expect(layout.latest?.trigger).toBe('rerun');
    expect(layout.history).toHaveLength(12);
    expect(layout.archived).toHaveLength(2);
  });
});

describe('labels', () => {
  it('reads the delivery line', () => {
    const delivery = { commandId: fixtureId(4, 1), deliveredAt: fixtureTime(1) };
    const two = UNDELIVERED_COMMENTS.slice(0, 2);
    expect(deliveryLine({ status: 'running', comments: [], delivery: null })).toBeNull();
    expect(deliveryLine({ status: 'completed', comments: [], delivery: null })).toBe(
      'No comments.',
    );
    expect(deliveryLine({ status: 'completed', comments: two, delivery })).toBe(
      '2 comments, sent to the agent.',
    );
    expect(deliveryLine({ status: 'completed', comments: [two[0]!], delivery: null })).toBe(
      '1 comment, not sent to the agent yet.',
    );
  });

  it('says when a run happened and how long it took', () => {
    const now = Date.parse(fixtureTime(120));
    expect(runAgeLabel(runOf(119, 'requested'), now)).toBe('queued 1m ago');
    expect(runAgeLabel(runOf(110, 'running'), now)).toBe('started 9m ago');
    expect(runAgeLabel(runOf(55, 'completed'), now)).toBe('1h ago');
    expect(runAgeLabel({ ...runOf(119, 'requested'), requestedAt: fixtureTime(120) }, now)).toBe(
      'queued just now',
    );
    expect(runFacts({ ...runOf(10, 'completed'), trigger: 'auto' }, now)).toEqual({
      trigger: 'Auto review',
      commit: '065ae1e',
      duration: '4m 50s',
    });
    // A run still going counts to now.
    expect(runFacts(runOf(100, 'running'), now).duration).toBe('19m');
  });

  it('names the reviewer agent from the driver catalog', () => {
    expect(reviewerAgentLabel({ driver: 'codex', model: null, effort: null }, drivers)).toEqual({
      driver: 'Codex',
      model: 'GPT-6.2-Astra',
      text: 'GPT-6.2-Astra',
    });
    expect(
      reviewerAgentLabel({ driver: 'claude-code', model: 'opus-5.5-1m', effort: 'high' }, drivers)
        .text,
    ).toBe('Opus 5.5 (1M context) · High');
    expect(
      reviewerAgentLabel({ driver: 'codex', model: 'gpt-x', effort: null }, undefined).model,
    ).toBe('gpt-x');
    expect(
      reviewerAgentLabel({ driver: 'codex', model: null, effort: null }, undefined).model,
    ).toBe('Default model');
  });

  it('lists the session reviewer first, then every available model but its own', () => {
    const choices = reviewerChoices({ driver: 'claude-code', model: null, effort: null }, drivers);
    expect(choices[0]).toMatchObject({ key: 'default', agent: null, label: 'Opus 5.5' });
    expect(choices.map((choice) => choice.key)).not.toContain('claude-code:opus-5.5');
    expect(choices.find((choice) => choice.key === 'codex:gpt-6.2-sol')?.agent).toEqual({
      driver: 'codex',
      model: 'gpt-6.2-sol',
      effort: null,
    });
    expect(reviewerChoices({ driver: 'codex', model: null, effort: null }, undefined)).toHaveLength(
      1,
    );
  });

  it("falls back to the legacy reviewer, and says why, when the session's driver is not connected (QA3)", () => {
    const offline = drivers.map((driver) =>
      driver.id === 'claude-code'
        ? { ...driver, available: false, reason: 'Claude Code has no account' }
        : driver,
    );
    const [first] = reviewerChoices({ driver: 'claude-code', model: null, effort: null }, offline);
    expect(first).toMatchObject({
      key: 'default',
      agent: { driver: 'fake', model: null, effort: null },
      driver: 'fake',
      unavailable: { driver: 'Claude Code', reason: 'Claude Code has no account' },
    });
    // Connected: the session's own driver, sent as the server's default.
    const [own] = reviewerChoices({ driver: 'claude-code', model: null, effort: null }, drivers);
    expect(own).toMatchObject({ agent: null, driver: 'claude-code', unavailable: null });
  });

  it('offers no Fake fallback the server cannot start (QA3 review)', () => {
    const offline = drivers.flatMap((driver) =>
      driver.id === 'fake'
        ? [] // a deployment with Fake disabled lists no Fake
        : driver.id === 'claude-code'
          ? [{ ...driver, available: false, reason: 'Claude Code has no account' }]
          : [driver],
    );
    const [first] = reviewerChoices({ driver: 'claude-code', model: null, effort: null }, offline);
    expect(first).toMatchObject({
      key: 'default',
      agent: null,
      driver: 'claude-code',
      unavailable: { driver: 'Claude Code', reason: 'Claude Code has no account', instead: null },
    });
  });

  it('combines the pull request of the summary and of the detail route', () => {
    const summary: SessionPullRequest = workerBySlug('speed-trap').summary.pullRequest!;
    const detail = reviewScenario('ready', workerBySlug('speed-trap')).pullRequest!;
    expect(reviewPullRequestOf(null, null)).toBeNull();
    expect(reviewPullRequestOf(summary, null)).toEqual({
      number: 95,
      state: 'open',
      headCommit: null,
      title: null,
    });
    expect(reviewPullRequestOf(summary, undefined)?.headCommit).toBeNull();
    expect(reviewPullRequestOf(summary, { ...detail, state: 'merged' })).toMatchObject({
      state: 'merged',
      headCommit: HEAD_COMMIT,
    });
  });
});
