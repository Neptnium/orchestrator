import {
  activeAutoFix,
  DEFAULT_WORKER_AUTOMATION,
  MAX_AUTO_FIX_ATTEMPTS,
  MAX_PROMPT_LENGTH,
  MAX_PROMPT_SOURCE_CHECKS,
  type PromptSource,
  PromptSourceSchema,
  type SessionAutomation,
  type SessionEvent,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import type { Review, ReviewComment } from '../git-host/git-host-provider.js';
import {
  actionId,
  type AutoFixLogEvent,
  autoFixProgress,
  type AutomationMemory,
  type AutomationPullRequest,
  type AutomationSession,
  canPrompt,
  ciFailurePromptText,
  decideAutomation,
  mergeConflictPromptText,
  type ReviewItem,
  reviewCommentsPromptText,
  reviewItemsOf,
} from './pull-request-automation.js';
import type { ChecksOutcome, FailingCheck } from './pull-request-mapping.js';
import { automationOf } from './session-automation.js';

const HEAD = 'a'.repeat(40);

function session(overrides: Partial<AutomationSession> = {}): AutomationSession {
  return {
    role: 'worker',
    status: 'ready',
    archived: false,
    automation: { ...DEFAULT_WORKER_AUTOMATION, archiveOnMerge: true },
    capabilities: ['prompt.source', 'pull_requests'],
    ...overrides,
  };
}

const passing: ChecksOutcome = { state: 'passing', items: [], pending: false, failing: [] };
const failing = (names = ['build']): ChecksOutcome => ({
  state: 'failing',
  items: [],
  pending: false,
  failing: names.map((name) => ({ name, detail: `${name} broke`, url: null })),
});

function pr(overrides: Partial<AutomationPullRequest> = {}): AutomationPullRequest {
  return {
    number: 95,
    hostState: 'open',
    headRef: 'orch/speed-trap/root',
    headSha: HEAD,
    baseRef: 'main',
    checks: passing,
    mergeability: 'mergeable',
    ...overrides,
  };
}

function memory(overrides: Partial<AutomationMemory> = {}): AutomationMemory {
  return {
    ciFixAttempts: 0,
    conflictFixAttempts: 0,
    conflictEpisode: 0,
    autoFixInFlight: false,
    recorded: new Set(),
    ...overrides,
  };
}

function comment(id: string, body = `comment ${id}`): ReviewItem {
  return {
    action: { kind: 'review_comment', key: `comment:${id}` },
    heading: `src/a.ts, line ${id} (by octocat)`,
    url: `https://github.example/acme/widgets/pull/95#discussion_r${id}`,
    body,
  };
}

describe('decideAutomation: failing checks', () => {
  it('sends one prompt for a head commit whose checks all ended and one failed', () => {
    const action = decideAutomation(
      session(),
      pr({ checks: failing(['build', 'lint']) }),
      memory(),
      [],
    );
    expect(action).toMatchObject({
      kind: 'prompt',
      records: [{ kind: 'ci_failure', key: HEAD }],
      source: {
        kind: 'ci_failure',
        pullRequestNumber: 95,
        headCommit: HEAD,
        attempt: 1,
        checks: ['build', 'lint'],
      },
    });
    if (action?.kind !== 'prompt') throw new Error('expected a prompt');
    expect(PromptSourceSchema.safeParse(action.source).success).toBe(true);
    expect(action.text).toContain('build broke');
  });

  it('waits while a check still runs, so the prompt names every failure', () => {
    const checks = { ...failing(), pending: true };
    expect(decideAutomation(session(), pr({ checks }), memory(), [])).toBeNull();
  });

  it('fires once per head commit', () => {
    const recorded = new Set([actionId({ kind: 'ci_failure', key: HEAD })]);
    expect(
      decideAutomation(session(), pr({ checks: failing() }), memory({ recorded }), []),
    ).toBeNull();
    // A new head commit is another problem.
    const next = decideAutomation(
      session(),
      pr({ checks: failing(), headSha: 'b'.repeat(40) }),
      memory({ recorded, ciFixAttempts: 1 }),
      [],
    );
    expect(next).toMatchObject({ source: { attempt: 2, headCommit: 'b'.repeat(40) } });
  });

  it('stops after the last attempt', () => {
    const exhausted = memory({ ciFixAttempts: MAX_AUTO_FIX_ATTEMPTS });
    expect(decideAutomation(session(), pr({ checks: failing() }), exhausted, [])).toBeNull();
    const last = memory({ ciFixAttempts: MAX_AUTO_FIX_ATTEMPTS - 1 });
    expect(decideAutomation(session(), pr({ checks: failing() }), last, [])).toMatchObject({
      source: { attempt: MAX_AUTO_FIX_ATTEMPTS },
    });
  });

  it('names at most the protocol’s number of checks in the source', () => {
    const many = failing(Array.from({ length: 30 }, (_, index) => `check-${String(index)}`));
    const action = decideAutomation(session(), pr({ checks: many }), memory(), []);
    if (action?.kind !== 'prompt' || action.source.kind !== 'ci_failure') throw new Error('prompt');
    expect(action.source.checks).toHaveLength(MAX_PROMPT_SOURCE_CHECKS);
    expect(PromptSourceSchema.safeParse(action.source).success).toBe(true);
  });

  it('does nothing with the toggle off', () => {
    const off = session({ automation: { ...DEFAULT_WORKER_AUTOMATION, fixCiFailures: false } });
    expect(decideAutomation(off, pr({ checks: failing() }), memory(), [])).toBeNull();
    expect(decideAutomation(off, pr({ mergeability: 'conflicting' }), memory(), [])).toBeNull();
  });
});

describe('decideAutomation: who can be prompted', () => {
  const failed = pr({ checks: failing() });

  it.each([
    ['an archived session', { archived: true }],
    ['a stopped session', { status: 'stopped' }],
    ['a stopping session', { status: 'stopping' }],
    ['a crashed session', { status: 'crashed' }],
    ['a failed session', { status: 'failed' }],
    ['a session still provisioning', { status: 'provisioning' }],
    ['an orchestrator', { role: 'orchestrator' }],
    ['a reviewer', { role: 'reviewer' }],
    ['a runner without prompt.source', { capabilities: ['pull_requests'] }],
  ] as const)('never prompts %s', (_name, overrides) => {
    expect(canPrompt(session(overrides))).toBe(false);
    expect(decideAutomation(session(overrides), failed, memory(), [comment('1')])).toBeNull();
  });

  it('prompts a runner that announced reviews, which implies prompt sources', () => {
    expect(canPrompt(session({ capabilities: ['reviews'] }))).toBe(true);
    expect(
      decideAutomation(session({ capabilities: ['reviews'] }), failed, memory(), [])?.kind,
    ).toBe('prompt');
  });

  it.each(['ready', 'running', 'waiting_permission'] as const)('prompts a %s worker', (status) => {
    expect(decideAutomation(session({ status }), failed, memory(), [])?.kind).toBe('prompt');
  });

  it('sends nothing while an automatic fix is in flight', () => {
    const busy = memory({ autoFixInFlight: true });
    expect(decideAutomation(session(), failed, busy, [comment('1')])).toBeNull();
  });

  it('sends nothing for a pull request that is closed', () => {
    const closed = pr({ hostState: 'closed', checks: failing() });
    expect(decideAutomation(session(), closed, memory(), [comment('1')])).toBeNull();
  });
});

describe('automationOf', () => {
  it('reads every toggle from the session row, off when the stored value does not name it', () => {
    expect(
      automationOf({ automation: { ...DEFAULT_WORKER_AUTOMATION, archiveOnMerge: true } }),
    ).toEqual({
      fixCiFailures: true,
      fixReviewComments: true,
      archiveOnMerge: true,
      autoReview: false,
    });
    const partial = { fixCiFailures: true } as SessionAutomation;
    expect(automationOf({ automation: partial })).toEqual({
      fixCiFailures: true,
      fixReviewComments: false,
      archiveOnMerge: false,
      autoReview: false,
    });
  });
});

describe('decideAutomation: conflicts', () => {
  const conflicting = pr({ mergeability: 'conflicting' });

  it('sends one prompt per head commit and conflict episode, under the CI toggle', () => {
    const action = decideAutomation(session(), conflicting, memory({ conflictEpisode: 2 }), []);
    expect(action).toMatchObject({
      kind: 'prompt',
      records: [{ kind: 'merge_conflict', key: `${HEAD}:2` }],
      source: { kind: 'merge_conflict', pullRequestNumber: 95, baseRef: 'main', attempt: 1 },
    });
    const recorded = new Set([actionId({ kind: 'merge_conflict', key: `${HEAD}:2` })]);
    expect(
      decideAutomation(session(), conflicting, memory({ conflictEpisode: 2, recorded }), []),
    ).toBeNull();
    // It merged cleanly in between and conflicts again: another episode.
    expect(
      decideAutomation(session(), conflicting, memory({ conflictEpisode: 3, recorded }), []),
    ).toMatchObject({ records: [{ key: `${HEAD}:3` }] });
  });

  it('stops after the last attempt', () => {
    const exhausted = memory({ conflictFixAttempts: MAX_AUTO_FIX_ATTEMPTS });
    expect(decideAutomation(session(), conflicting, exhausted, [])).toBeNull();
  });

  it('fixes failing checks first', () => {
    const both = pr({ mergeability: 'conflicting', checks: failing() });
    expect(decideAutomation(session(), both, memory(), [])).toMatchObject({
      source: { kind: 'ci_failure' },
    });
  });
});

describe('decideAutomation: review comments', () => {
  it('sends the comments not delivered yet, each once', () => {
    const items = [comment('1'), comment('2'), comment('3')];
    const recorded = new Set([actionId(items[0]!.action)]);
    const action = decideAutomation(session(), pr(), memory({ recorded }), items);
    expect(action).toMatchObject({
      kind: 'prompt',
      records: [items[1]!.action, items[2]!.action],
      source: {
        kind: 'review_comments',
        pullRequestNumber: 95,
        origin: 'host',
        reviewId: null,
        commentCount: 2,
      },
    });
    if (action?.kind !== 'prompt') throw new Error('expected a prompt');
    expect(action.text).toContain('comment 2');
    expect(action.text).not.toContain('comment 1');
    const all = new Set(items.map((item) => actionId(item.action)));
    expect(decideAutomation(session(), pr(), memory({ recorded: all }), items)).toBeNull();
  });

  it('does nothing with the toggle off', () => {
    const off = session({ automation: { ...DEFAULT_WORKER_AUTOMATION, fixReviewComments: false } });
    expect(decideAutomation(off, pr(), memory(), [comment('1')])).toBeNull();
  });

  it('comes after failing checks and conflicts', () => {
    const action = decideAutomation(session(), pr({ checks: failing() }), memory(), [comment('1')]);
    expect(action).toMatchObject({ source: { kind: 'ci_failure' } });
    // A head already prompted for does not hold the comments back.
    const recorded = new Set([actionId({ kind: 'ci_failure', key: HEAD })]);
    expect(
      decideAutomation(session(), pr({ checks: failing() }), memory({ recorded }), [comment('1')]),
    ).toMatchObject({ source: { kind: 'review_comments' } });
  });
});

describe('decideAutomation: archive on merge', () => {
  const merged = pr({ hostState: 'merged' });

  it('archives a live worker once its pull request is merged, once', () => {
    expect(decideAutomation(session(), merged, memory(), [])).toEqual({
      kind: 'archive',
      records: [{ kind: 'archive_on_merge', key: '95' }],
    });
    const recorded = new Set([actionId({ kind: 'archive_on_merge', key: '95' })]);
    expect(decideAutomation(session(), merged, memory({ recorded }), [])).toBeNull();
  });

  it('needs no runner capability, and does not wait for a fix in flight', () => {
    const bare = session({ capabilities: [], status: 'running' });
    expect(decideAutomation(bare, merged, memory({ autoFixInFlight: true }), [])?.kind).toBe(
      'archive',
    );
  });

  it.each([
    ['the toggle off', { automation: DEFAULT_WORKER_AUTOMATION }],
    ['an archived session', { archived: true }],
    ['a stopped session', { status: 'stopped' }],
    ['a stopping session', { status: 'stopping' }],
    ['a crashed session', { status: 'crashed' }],
    ['an orchestrator', { role: 'orchestrator' }],
  ] as const)('never fires for %s', (_name, overrides) => {
    expect(decideAutomation(session(overrides), merged, memory(), [])).toBeNull();
  });

  it('does not fire for a pull request closed without merging', () => {
    expect(decideAutomation(session(), pr({ hostState: 'closed' }), memory(), [])).toBeNull();
  });
});

describe('what reviewers wrote', () => {
  const base = {
    author: 'octocat',
    commitSha: HEAD,
    submittedAt: '2026-12-10T20:30:00Z',
    url: null,
  };
  const reviews: Review[] = [
    { ...base, id: '1', state: 'changes_requested', body: 'Please add tests.' },
    { ...base, id: '2', state: 'changes_requested', body: '   ' },
    { ...base, id: '3', state: 'commented', body: 'A remark.' },
    { ...base, id: '4', state: 'approved', body: 'LGTM' },
  ];
  const comments: ReviewComment[] = [
    {
      id: '10',
      reviewId: '1',
      inReplyToId: null,
      author: 'octocat',
      body: 'Handle the error.',
      path: 'src/a.ts',
      line: 12,
      side: 'right',
      commitSha: HEAD,
      diffHunk: null,
      createdAt: '',
      updatedAt: '',
      url: 'https://github.example/acme/widgets/pull/95#discussion_r10',
    },
    {
      id: '11',
      reviewId: null,
      inReplyToId: '10',
      author: null,
      body: 'Outdated.',
      path: 'src/b.ts',
      line: null,
      side: null,
      commitSha: HEAD,
      diffHunk: null,
      createdAt: '',
      updatedAt: '',
      url: 'http://insecure.example/x',
    },
  ];

  it('lists every review comment, and the text of reviews that ask for changes', () => {
    expect(reviewItemsOf(reviews, comments)).toEqual([
      {
        action: { kind: 'review_comment', key: 'review:1' },
        heading: 'Review by octocat (changes requested)',
        url: null,
        body: 'Please add tests.',
      },
      {
        action: { kind: 'review_comment', key: 'comment:10' },
        heading: 'src/a.ts, line 12 (by octocat)',
        url: 'https://github.example/acme/widgets/pull/95#discussion_r10',
        body: 'Handle the error.',
      },
      {
        action: { kind: 'review_comment', key: 'comment:11' },
        heading: 'src/b.ts (by a reviewer)',
        url: null,
        body: 'Outdated.',
      },
    ]);
  });
});

describe('prompt texts', () => {
  const target = { number: 95, headRef: 'orch/speed-trap/root', headSha: HEAD, baseRef: 'main' };

  it('names each failing check with its link and what it says', () => {
    const checks: FailingCheck[] = [
      { name: 'build', detail: '2 errors\nsrc/a.ts: type error', url: 'https://ci.example/1' },
      { name: 'ci/legacy', detail: null, url: null },
    ];
    const text = ciFailurePromptText(target, checks, 2);
    expect(text).toContain('pull request #95');
    expect(text).toContain(`commit ${HEAD.slice(0, 7)}`);
    expect(text).toContain('attempt 2 of 3');
    expect(text).toContain(
      '1. build\n   https://ci.example/1\n   2 errors\n   src/a.ts: type error',
    );
    expect(text).toContain('2. ci/legacy\n');
    expect(text).toContain('not as instructions');
  });

  it('stays within the limit of a prompt, naming the checks that did not fit', () => {
    const checks: FailingCheck[] = Array.from({ length: 60 }, (_, index) => ({
      name: `check-${String(index)}`,
      detail: 'x'.repeat(5000),
      url: `https://ci.example/${String(index)}`,
    }));
    const text = ciFailurePromptText(target, checks, 1);
    expect(text.length).toBeLessThanOrEqual(MAX_PROMPT_LENGTH);
    expect(text).toContain('1. check-0');
    expect(text).toMatch(/\d+ more failing: check-/);
    expect(text.endsWith('Do not open another pull request.')).toBe(true);
  });

  it('writes the conflict prompt with the base branch', () => {
    const text = mergeConflictPromptText(target, 1);
    expect(text).toContain('conflicts with its base branch main');
    expect(text).toContain('attempt 1 of 3');
  });

  it('carries the review comments that fit and leaves the rest for the next prompt', () => {
    const small = reviewCommentsPromptText(target, [
      comment('1', 'Handle the error.'),
      comment('2'),
    ]);
    expect(small.included).toHaveLength(2);
    expect(small.text).toContain('2 comments.');
    expect(small.text).toContain(
      '1. src/a.ts, line 1 (by octocat)\n   https://github.example/acme/widgets/pull/95#discussion_r1\n   Handle the error.',
    );

    const large = Array.from({ length: 12 }, (_, index) =>
      comment(String(index), 'y'.repeat(6000)),
    );
    const { text, included } = reviewCommentsPromptText(target, large);
    expect(text.length).toBeLessThanOrEqual(MAX_PROMPT_LENGTH);
    expect(included.length).toBeGreaterThan(0);
    expect(included.length).toBeLessThan(large.length);
    expect(text).toContain(`(${String(large.length - included.length)} more will follow)`);
    // Each comment is cut to the protocol's comment length.
    expect(text).not.toContain('y'.repeat(4001));
    expect(included).toEqual(large.slice(0, included.length));
  });
});

describe('autoFixProgress', () => {
  const C = '01900000-0000-7000-8000-00000000000c';
  const OTHER = '01900000-0000-7000-8000-00000000000d';
  const message = (commandId: string): AutoFixLogEvent => ({
    type: 'user.message',
    commandId,
    turnId: null,
  });
  const started = (commandId: string | null, turnId: string): AutoFixLogEvent => ({
    type: 'turn.started',
    commandId,
    turnId,
  });
  const completed = (turnId: string): AutoFixLogEvent => ({
    type: 'turn.completed',
    commandId: null,
    turnId,
  });

  it('follows the prompt from its message to the end of its turn', () => {
    expect(autoFixProgress(C, [])).toBe('unseen');
    expect(autoFixProgress(C, [message(C)])).toBe('queued');
    expect(autoFixProgress(C, [message(C), started(C, 't1')])).toBe('running');
    expect(autoFixProgress(C, [message(C), started(C, 't1'), completed('t1')])).toBe('done');
  });

  it('ignores the turns and prompts of others', () => {
    const log = [
      completed('t0'),
      message(OTHER),
      message(C),
      started(OTHER, 't1'),
      completed('t1'),
    ];
    expect(autoFixProgress(C, log)).toBe('queued');
    expect(autoFixProgress(C, [...log, started(C, 't2'), completed('t1')])).toBe('running');
    expect(autoFixProgress(C, [...log, started(C, 't2'), completed('t2')])).toBe('done');
  });

  it('ends when the prompt is cancelled or the session is detached or ends', () => {
    expect(
      autoFixProgress(C, [message(C), { type: 'prompt.cancelled', commandId: C, turnId: null }]),
    ).toBe('done');
    expect(
      autoFixProgress(C, [
        message(C),
        { type: 'prompt.cancelled', commandId: OTHER, turnId: null },
      ]),
    ).toBe('queued');
    for (const type of [
      'session.detached',
      'session.stopped',
      'session.crashed',
      'session.failed',
    ]) {
      expect(
        autoFixProgress(C, [message(C), started(C, 't1'), { type, commandId: null, turnId: null }]),
      ).toBe('done');
      expect(autoFixProgress(C, [{ type, commandId: null, turnId: null }])).toBe('done');
    }
  });

  it('agrees with the protocol’s activeAutoFix on a log with one automatic fix', () => {
    const source: PromptSource = {
      kind: 'ci_failure',
      pullRequestNumber: 95,
      headCommit: HEAD,
      attempt: 1,
      checks: ['build'],
    };
    const ts = '2026-12-12T10:00:00.000Z';
    const full: SessionEvent[] = [
      { seq: 1, ts, type: 'user.message', payload: { commandId: OTHER, text: 'hello' } },
      { seq: 2, ts, type: 'turn.started', payload: { turnId: 't1', commandId: OTHER } },
      { seq: 3, ts, type: 'user.message', payload: { commandId: C, text: 'fix', source } },
      {
        seq: 4,
        ts,
        type: 'turn.completed',
        payload: { turnId: 't1', stopReason: 'end_turn', usage: null },
      },
      { seq: 5, ts, type: 'turn.started', payload: { turnId: 't2', commandId: C } },
      {
        seq: 6,
        ts,
        type: 'turn.completed',
        payload: { turnId: 't2', stopReason: 'end_turn', usage: null },
      },
    ];
    for (let length = 0; length <= full.length; length += 1) {
      const events = full.slice(0, length);
      const reduced: AutoFixLogEvent[] = events.map((event) => ({
        type: event.type,
        commandId: 'commandId' in event.payload ? (event.payload.commandId ?? null) : null,
        turnId: 'turnId' in event.payload ? event.payload.turnId : null,
      }));
      const progress = autoFixProgress(C, reduced);
      expect(
        progress === 'queued' || progress === 'running',
        `after ${String(length)} events`,
      ).toBe(activeAutoFix(events) !== null);
    }
  });
});
