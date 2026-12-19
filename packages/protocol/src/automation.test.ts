import { describe, expect, it } from 'vitest';
import {
  activeAutoFix,
  applyAutomationPatch,
  AUTO_FIX_SOURCE_KINDS,
  DEFAULT_WORKER_AUTOMATION,
  type EventBody,
  isAutoFixSource,
  MAX_AUTO_FIX_ATTEMPTS,
  MAX_PROMPT_SOURCE_CHECKS,
  ORCHESTRATOR_PROMPT_SOURCE_KINDS,
  PROMPT_SOURCE_KINDS,
  type PromptSource,
  promptSourceLabel,
  PromptSourceSchema,
  SESSION_AUTOMATION_INFO,
  SESSION_AUTOMATION_OFF,
  SessionAutomationPatchSchema,
  SessionAutomationSchema,
  SessionDetailSchema,
  type SessionEvent,
  UpdateSessionRequestSchema,
  WORKER_WAITING_REASONS,
} from './index.js';

const A = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5a';
const B = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5b';
const C = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5c';
const SHA = '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d';

const ciFailure: PromptSource = {
  kind: 'ci_failure',
  pullRequestNumber: 90,
  headCommit: SHA,
  attempt: 1,
  checks: ['build', 'test (node 24)'],
};
const mergeConflict: PromptSource = {
  kind: 'merge_conflict',
  pullRequestNumber: 90,
  baseRef: 'main',
  attempt: 2,
};
const reviewComments: PromptSource = {
  kind: 'review_comments',
  pullRequestNumber: 95,
  origin: 'built_in',
  reviewId: C,
  commentCount: 2,
};
const reviewRequest: PromptSource = {
  kind: 'review_request',
  reviewId: C,
  pullRequestNumber: 94,
  headCommit: SHA,
};
const orchestratorMessage: PromptSource = { kind: 'orchestrator', sessionId: A };
const workerWaiting: PromptSource = {
  kind: 'worker_waiting',
  sessionId: B,
  title: 'speed-trap',
  reason: 'needs_input',
  notificationId: C,
};
const automationRun = {
  kind: 'automation',
  automationId: C,
  runId: C,
  name: 'Nightly triage',
};
const everySource = [
  ciFailure,
  mergeConflict,
  reviewComments,
  reviewRequest,
  orchestratorMessage,
  workerWaiting,
  { kind: 'worker_report', deliveryId: A },
  automationRun,
];

describe('session automation toggles', () => {
  it('default to off, field by field', () => {
    expect(SessionAutomationSchema.parse({})).toEqual(SESSION_AUTOMATION_OFF);
    expect(SessionAutomationSchema.parse({ autoReview: true })).toEqual({
      ...SESSION_AUTOMATION_OFF,
      autoReview: true,
    });
    expect(SESSION_AUTOMATION_OFF).toEqual({
      fixCiFailures: false,
      fixReviewComments: false,
      archiveOnMerge: false,
      autoReview: false,
    });
  });

  it('start a new worker with the fixes on and the rest off', () => {
    expect(DEFAULT_WORKER_AUTOMATION).toEqual({
      fixCiFailures: true,
      fixReviewComments: true,
      archiveOnMerge: false,
      autoReview: false,
    });
    expect(SessionAutomationSchema.parse(DEFAULT_WORKER_AUTOMATION)).toEqual(
      DEFAULT_WORKER_AUTOMATION,
    );
  });

  it('reject values that are not booleans', () => {
    expect(SessionAutomationSchema.safeParse({ fixCiFailures: 'yes' }).success).toBe(false);
    expect(SessionAutomationSchema.safeParse({ archiveOnMerge: 1 }).success).toBe(false);
    expect(SessionAutomationSchema.safeParse(null).success).toBe(false);
  });

  it('have a label and a tooltip each', () => {
    expect(Object.keys(SESSION_AUTOMATION_INFO).sort()).toEqual(
      Object.keys(SESSION_AUTOMATION_OFF).sort(),
    );
    expect(SESSION_AUTOMATION_INFO.fixCiFailures).toEqual({
      label: 'Automatically fix CI failures',
      description: 'Pushes a fix when a check fails, up to 3 tries.',
    });
    expect(SESSION_AUTOMATION_INFO.fixReviewComments.label).toBe(
      'Automatically fix review comments',
    );
    expect(SESSION_AUTOMATION_INFO.archiveOnMerge.label).toBe('Archive on merge');
    expect(SESSION_AUTOMATION_INFO.autoReview.label).toBe('Auto review');
    expect(MAX_AUTO_FIX_ATTEMPTS).toBe(3);
  });

  it('are patched one at a time', () => {
    expect(SessionAutomationPatchSchema.parse({ archiveOnMerge: true })).toEqual({
      archiveOnMerge: true,
    });
    expect(SessionAutomationPatchSchema.safeParse({}).success).toBe(false);
    expect(SessionAutomationPatchSchema.safeParse({ archiveOnMerge: undefined }).success).toBe(
      false,
    );
    expect(SessionAutomationPatchSchema.safeParse({ archiveOnMerge: null }).success).toBe(false);
    expect(applyAutomationPatch(DEFAULT_WORKER_AUTOMATION, { archiveOnMerge: true })).toEqual({
      ...DEFAULT_WORKER_AUTOMATION,
      archiveOnMerge: true,
    });
    expect(
      applyAutomationPatch(DEFAULT_WORKER_AUTOMATION, { fixCiFailures: false, autoReview: true }),
    ).toEqual({
      fixCiFailures: false,
      fixReviewComments: true,
      archiveOnMerge: false,
      autoReview: true,
    });
    expect(applyAutomationPatch(DEFAULT_WORKER_AUTOMATION, {})).toEqual(DEFAULT_WORKER_AUTOMATION);
  });

  it('travel in PATCH /api/sessions/:id', () => {
    expect(UpdateSessionRequestSchema.parse({ automation: { fixCiFailures: false } })).toEqual({
      automation: { fixCiFailures: false },
    });
    expect(
      UpdateSessionRequestSchema.parse({ pinned: true, automation: { autoReview: true } }),
    ).toEqual({ pinned: true, automation: { autoReview: true } });
    expect(UpdateSessionRequestSchema.safeParse({ automation: {} }).success).toBe(false);
    expect(UpdateSessionRequestSchema.safeParse({ automation: { unknown: true } }).success).toBe(
      false,
    );
    expect(UpdateSessionRequestSchema.safeParse({}).success).toBe(false);
  });

  it('are part of a session, all off when an older server omits them', () => {
    const session = {
      id: A,
      name: 'elf-run',
      status: 'ready',
      driver: 'fake',
      repoUrl: null,
      sandboxId: null,
      lastSeq: 3,
      createdAt: '2026-12-10T22:00:00.000Z',
      updatedAt: '2026-12-10T22:00:00.000Z',
      sandbox: null,
    };
    expect(SessionDetailSchema.parse(session).automation).toEqual(SESSION_AUTOMATION_OFF);
    expect(
      SessionDetailSchema.parse({ ...session, automation: DEFAULT_WORKER_AUTOMATION }).automation,
    ).toEqual(DEFAULT_WORKER_AUTOMATION);
    expect(
      SessionDetailSchema.parse({ ...session, automation: { fixCiFailures: true } }).automation,
    ).toEqual({ ...SESSION_AUTOMATION_OFF, fixCiFailures: true });
  });
});

describe('prompt sources', () => {
  it('parse every kind unchanged', () => {
    for (const source of everySource) {
      expect(PromptSourceSchema.parse(source)).toEqual(source);
    }
    expect(everySource.map((source) => source.kind)).toEqual([...PROMPT_SOURCE_KINDS]);
    expect(
      PromptSourceSchema.parse({ ...reviewComments, origin: 'host', reviewId: null }),
    ).toMatchObject({ origin: 'host', reviewId: null });
  });

  it.each([
    ['an unknown kind', { kind: 'user' }],
    ['no kind', { pullRequestNumber: 90 }],
    ['a pull request number of 0', { ...ciFailure, pullRequestNumber: 0 }],
    ['a short commit id', { ...ciFailure, headCommit: '065ae1e' }],
    ['attempt 0', { ...ciFailure, attempt: 0 }],
    ['an attempt past the limit', { ...ciFailure, attempt: MAX_AUTO_FIX_ATTEMPTS + 1 }],
    ['an empty check name', { ...ciFailure, checks: [''] }],
    [
      'too many checks',
      { ...ciFailure, checks: Array.from({ length: MAX_PROMPT_SOURCE_CHECKS + 1 }, () => 'c') },
    ],
    ['a conflict without base', { kind: 'merge_conflict', pullRequestNumber: 90, attempt: 1 }],
    ['an empty base', { ...mergeConflict, baseRef: '' }],
    ['an unknown origin', { ...reviewComments, origin: 'human' }],
    [
      'a missing review id',
      { kind: 'review_comments', pullRequestNumber: 1, origin: 'host', commentCount: 0 },
    ],
    ['a negative comment count', { ...reviewComments, commentCount: -1 }],
    ['a review request without review', { ...reviewRequest, reviewId: null }],
    [
      'a review request without commit',
      { kind: 'review_request', reviewId: C, pullRequestNumber: 1 },
    ],
  ])('reject %s', (_name, source) => {
    expect(PromptSourceSchema.safeParse(source).success).toBe(false);
  });

  it('tell automatic fixes from the rest', () => {
    expect(AUTO_FIX_SOURCE_KINDS).toEqual(['ci_failure', 'merge_conflict', 'review_comments']);
    expect(isAutoFixSource(ciFailure)).toBe(true);
    expect(isAutoFixSource(mergeConflict)).toBe(true);
    expect(isAutoFixSource(reviewComments)).toBe(true);
    expect(isAutoFixSource(reviewRequest)).toBe(false);
    expect(isAutoFixSource(null)).toBe(false);
    expect(isAutoFixSource(undefined)).toBe(false);
  });

  it('have a line for the timeline', () => {
    expect(promptSourceLabel(ciFailure)).toBe('CI failed on PR #90');
    expect(promptSourceLabel(mergeConflict)).toBe('PR #90 conflicts with main');
    expect(promptSourceLabel(reviewComments)).toBe('Review comments on PR #95');
    expect(promptSourceLabel(reviewRequest)).toBe('Review requested for PR #94');
  });

  it('name the orchestrator as an author, and say why a worker waits', () => {
    expect(promptSourceLabel(orchestratorMessage)).toBe('Orchestrator');
    expect(promptSourceLabel(workerWaiting)).toBe('speed-trap needs your input');
    expect(promptSourceLabel({ ...workerWaiting, reason: 'idle', notificationId: null })).toBe(
      'speed-trap is waiting for instructions',
    );
    expect(promptSourceLabel({ ...workerWaiting, reason: 'failed', notificationId: null })).toBe(
      'speed-trap failed',
    );
    expect(WORKER_WAITING_REASONS).toEqual(['needs_input', 'idle', 'failed']);
    expect(ORCHESTRATOR_PROMPT_SOURCE_KINDS).toEqual([
      'orchestrator',
      'worker_waiting',
      'worker_report',
    ]);
  });

  it('are never an automatic fix when they come from or go to an orchestrator', () => {
    expect(isAutoFixSource(orchestratorMessage)).toBe(false);
    expect(isAutoFixSource(workerWaiting)).toBe(false);
  });

  it.each([
    ['an orchestrator message without its session', { kind: 'orchestrator' }],
    [
      'an orchestrator message from something that is not a session',
      { kind: 'orchestrator', sessionId: 'x' },
    ],
    ['a waiting worker without a title', { ...workerWaiting, title: '' }],
    ['a waiting worker with a title past the limit', { ...workerWaiting, title: 't'.repeat(201) }],
    ['a waiting worker for an unknown reason', { ...workerWaiting, reason: 'working' }],
    [
      'a waiting worker without the notification field',
      { ...workerWaiting, notificationId: undefined },
    ],
  ])('reject %s', (_name, source) => {
    expect(PromptSourceSchema.safeParse(source).success).toBe(false);
  });
});

/**
 * Numbers event bodies from seq 1.
 *
 * @param bodies - Event bodies.
 * @returns Numbered events.
 */
function log(...bodies: EventBody[]): SessionEvent[] {
  return bodies.map((body, index) => ({
    ...body,
    seq: index + 1,
    ts: `2026-12-10T22:00:${String(index).padStart(2, '0')}.000Z`,
  }));
}

const prompt = (commandId: string, source?: PromptSource): EventBody => ({
  type: 'user.message',
  payload: source === undefined ? { commandId, text: 'p' } : { commandId, text: 'p', source },
});
const started = (turnId: string, commandId?: string): EventBody => ({
  type: 'turn.started',
  payload: commandId === undefined ? { turnId } : { turnId, commandId },
});
const completed = (turnId: string): EventBody => ({
  type: 'turn.completed',
  payload: { turnId, stopReason: 'end_turn', usage: null },
});

describe('activeAutoFix', () => {
  it('is null without events, and for prompts the user typed', () => {
    expect(activeAutoFix([])).toBeNull();
    expect(activeAutoFix(log(prompt(A), started('t1', A)))).toBeNull();
  });

  it('starts when the fix prompt is queued and names its turn once it runs', () => {
    const queued = log(prompt(A, ciFailure));
    expect(activeAutoFix(queued)).toEqual({
      commandId: A,
      source: ciFailure,
      turnId: null,
      seq: 1,
    });
    expect(activeAutoFix(log(prompt(A, ciFailure), started('t1', A)))).toEqual({
      commandId: A,
      source: ciFailure,
      turnId: 't1',
      seq: 1,
    });
  });

  it('ends when the turn of the fix completes, whatever its stop reason', () => {
    expect(activeAutoFix(log(prompt(A, ciFailure), started('t1', A), completed('t1')))).toBeNull();
    const errored = log(prompt(A, mergeConflict), started('t1', A), {
      type: 'turn.completed',
      payload: { turnId: 't1', stopReason: 'error', usage: null },
    });
    expect(activeAutoFix(errored)).toBeNull();
  });

  it('is not ended by the completion of another turn', () => {
    const events = log(prompt(A), prompt(B, reviewComments), started('t1', A), completed('t1'));
    expect(activeAutoFix(events)).toMatchObject({ commandId: B, turnId: null });
    expect(activeAutoFix([...events, ...log(completed('t0'))])).toMatchObject({ commandId: B });
  });

  it('stays queued behind a prompt of the user, then runs', () => {
    const events = log(
      prompt(A),
      prompt(B, ciFailure),
      started('t1', A),
      completed('t1'),
      started('t2', B),
    );
    expect(activeAutoFix(events.slice(0, 3))).toMatchObject({ commandId: B, turnId: null });
    expect(activeAutoFix(events)).toMatchObject({ commandId: B, turnId: 't2' });
  });

  it('prefers the fix that runs over one still queued', () => {
    const events = log(prompt(A, ciFailure), prompt(B, reviewComments), started('t1', A));
    expect(activeAutoFix(events)).toMatchObject({ commandId: A, turnId: 't1' });
    expect(activeAutoFix([...events, ...log(completed('t1'))])).toMatchObject({
      commandId: B,
      turnId: null,
    });
  });

  it('ends when the queued fix prompt is cancelled', () => {
    const events = log(prompt(A, ciFailure), {
      type: 'prompt.cancelled',
      payload: { commandId: A, reason: 'user' },
    });
    expect(activeAutoFix(events)).toBeNull();
  });

  it.each([
    ['session.detached', { reason: 'stop_requested' }],
    ['session.stopped', { reason: 'user' }],
    ['session.crashed', { reason: 'oom_killed', exitCode: 137, oomKilled: true, message: 'm' }],
    ['session.failed', { reason: 'protocol_error', message: 'm' }],
  ] as const)('ends with %s, running or queued', (type, payload) => {
    const end = { type, payload } as EventBody;
    expect(activeAutoFix(log(prompt(A, ciFailure), started('t1', A), end))).toBeNull();
    expect(activeAutoFix(log(prompt(A, ciFailure), end))).toBeNull();
  });

  it('starts the oldest queued prompt for a turn.started without commandId', () => {
    const events = log(prompt(A, ciFailure), prompt(B), started('t1'));
    expect(activeAutoFix(events)).toMatchObject({ commandId: A, turnId: 't1' });
    expect(activeAutoFix([...events, ...log(completed('t1'))])).toBeNull();
    expect(activeAutoFix(log(started('t1')))).toBeNull();
  });

  it('ignores a review request, which is not a fix', () => {
    expect(activeAutoFix(log(prompt(A, reviewRequest), started('t1', A)))).toBeNull();
  });
});
