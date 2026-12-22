import { describe, expect, it } from 'vitest';
import {
  BOARD_STAGE_LABELS,
  BOARD_STAGES,
  BOARD_STATE_INFO,
  BOARD_STATES,
  type BoardPullRequestInput,
  BoardSchema,
  type BoardSessionSource,
  type BoardStage,
  type BoardState,
  boardStageOf,
  buildBoard,
  CHECKS_STATES,
  type ChecksState,
  deriveBoardPlacement,
  MERGEABILITIES,
  type Mergeability,
  PULL_REQUEST_STATES,
  pullRequestBoardState,
  REVIEW_STATES,
  SESSION_ACTIVITIES,
  SESSION_ROLES,
  type SessionActivity,
  SessionPullRequestSchema,
} from './index.js';

const pr = (fields: Partial<BoardPullRequestInput> = {}): BoardPullRequestInput => ({
  state: 'open',
  checks: 'passing',
  review: 'required',
  mergeable: 'mergeable',
  autoFixInProgress: false,
  ...fields,
});

/** Every pull request input (state × checks × review × mergeability × auto-fix). */
const ALL_PRS: BoardPullRequestInput[] = PULL_REQUEST_STATES.flatMap((state) =>
  CHECKS_STATES.flatMap((checks) =>
    REVIEW_STATES.flatMap((review) =>
      MERGEABILITIES.flatMap((mergeable) =>
        [false, true].map((autoFixInProgress) => ({
          state,
          checks,
          review,
          mergeable,
          autoFixInProgress,
        })),
      ),
    ),
  ),
);

/**
 * Open pull requests: [checks, mergeable, then one value per review state in
 * REVIEW_STATES order (none, required, approved, changes_requested)].
 */
type OpenRow<T> = [ChecksState, Mergeability, T, T, T, T];

const OPEN_STAGES: OpenRow<BoardStage>[] = [
  ['none', 'unknown', 'ready', 'in_review', 'ready', 'in_review'],
  ['none', 'mergeable', 'ready', 'in_review', 'ready', 'in_review'],
  ['none', 'conflicting', 'validating', 'validating', 'validating', 'validating'],
  ['pending', 'unknown', 'in_review', 'in_review', 'in_review', 'in_review'],
  ['pending', 'mergeable', 'in_review', 'in_review', 'in_review', 'in_review'],
  ['pending', 'conflicting', 'validating', 'validating', 'validating', 'validating'],
  ['passing', 'unknown', 'ready', 'in_review', 'ready', 'in_review'],
  ['passing', 'mergeable', 'ready', 'in_review', 'ready', 'in_review'],
  ['passing', 'conflicting', 'validating', 'validating', 'validating', 'validating'],
  ['failing', 'unknown', 'validating', 'validating', 'validating', 'validating'],
  ['failing', 'mergeable', 'validating', 'validating', 'validating', 'validating'],
  ['failing', 'conflicting', 'validating', 'validating', 'validating', 'validating'],
];

const OPEN_STATES: OpenRow<BoardState>[] = [
  ['none', 'unknown', 'ready_to_merge', 'awaiting_review', 'approved', 'changes_requested'],
  ['none', 'mergeable', 'ready_to_merge', 'awaiting_review', 'approved', 'changes_requested'],
  ['none', 'conflicting', 'not_mergeable', 'not_mergeable', 'not_mergeable', 'not_mergeable'],
  ['pending', 'unknown', 'checks_running', 'checks_running', 'checks_running', 'checks_running'],
  ['pending', 'mergeable', 'checks_running', 'checks_running', 'checks_running', 'checks_running'],
  ['pending', 'conflicting', 'not_mergeable', 'not_mergeable', 'not_mergeable', 'not_mergeable'],
  ['passing', 'unknown', 'checks_passing', 'awaiting_review', 'approved', 'changes_requested'],
  ['passing', 'mergeable', 'checks_passing', 'awaiting_review', 'approved', 'changes_requested'],
  ['passing', 'conflicting', 'not_mergeable', 'not_mergeable', 'not_mergeable', 'not_mergeable'],
  ['failing', 'unknown', 'checks_failed', 'checks_failed', 'checks_failed', 'checks_failed'],
  ['failing', 'mergeable', 'checks_failed', 'checks_failed', 'checks_failed', 'checks_failed'],
  ['failing', 'conflicting', 'checks_failed', 'checks_failed', 'checks_failed', 'checks_failed'],
];

/**
 * Expands an open-PR table into one case per (checks, mergeable, review,
 * auto-fix), the auto-fix flag having no effect on these functions.
 *
 * @param rows - Table rows.
 * @returns The cases.
 */
function openCases<T>(rows: OpenRow<T>[]): { input: BoardPullRequestInput; expected: T }[] {
  return rows.flatMap(([checks, mergeable, ...byReview]) =>
    REVIEW_STATES.flatMap((review, index) =>
      [false, true].map((autoFixInProgress) => ({
        input: pr({ checks, mergeable, review, autoFixInProgress }),
        expected: byReview[index] as T,
      })),
    ),
  );
}

describe('board stage of a pull request', () => {
  it('tables cover every open combination', () => {
    expect(OPEN_STAGES).toHaveLength(CHECKS_STATES.length * MERGEABILITIES.length);
    expect(OPEN_STATES).toHaveLength(CHECKS_STATES.length * MERGEABILITIES.length);
  });

  it('is building without a pull request', () => {
    expect(boardStageOf(null)).toBe('building');
  });

  it('follows the open table', () => {
    for (const { input, expected } of openCases(OPEN_STAGES)) {
      expect(boardStageOf(input), JSON.stringify(input)).toBe(expected);
    }
  });

  it('ignores checks, review and conflicts when not open', () => {
    const expected = { merged: 'ready', draft: 'building', closed: 'building' } as const;
    for (const input of ALL_PRS.filter((p) => p.state !== 'open')) {
      expect(boardStageOf(input)).toBe(expected[input.state as keyof typeof expected]);
    }
  });
});

describe('board state of a pull request alone', () => {
  it('says nothing without a pull request, or for a draft', () => {
    expect(pullRequestBoardState(null)).toBeNull();
    for (const input of ALL_PRS.filter((p) => p.state === 'draft')) {
      expect(pullRequestBoardState(input)).toBeNull();
    }
  });

  it('is merged or closed whatever the rest', () => {
    for (const input of ALL_PRS.filter((p) => p.state === 'merged')) {
      expect(pullRequestBoardState(input)).toBe('merged');
    }
    for (const input of ALL_PRS.filter((p) => p.state === 'closed')) {
      expect(pullRequestBoardState(input)).toBe('closed');
    }
  });

  it('follows the open table', () => {
    for (const { input, expected } of openCases(OPEN_STATES)) {
      expect(pullRequestBoardState(input), JSON.stringify(input)).toBe(expected);
    }
  });
});

/** Pull request situations that change the card state, by name. */
const SITUATIONS: Record<string, BoardPullRequestInput | null> = {
  'no PR': null,
  draft: pr({ state: 'draft', checks: 'failing' }),
  'draft, fixing': pr({ state: 'draft', checks: 'failing', autoFixInProgress: true }),
  'awaiting review': pr(),
  'fixing checks': pr({ checks: 'failing', mergeable: 'conflicting', autoFixInProgress: true }),
  'fixing conflicts': pr({
    mergeable: 'conflicting',
    review: 'changes_requested',
    autoFixInProgress: true,
  }),
  'fixing review': pr({ review: 'changes_requested', autoFixInProgress: true }),
  'fixing, nothing shown': pr({ review: 'approved', autoFixInProgress: true }),
  merged: pr({ state: 'merged', autoFixInProgress: true }),
  closed: pr({ state: 'closed', checks: 'failing', autoFixInProgress: true }),
};

/** Card state by situation (columns) and activity (rows). */
const STATE_TABLE: Record<SessionActivity, Record<keyof typeof SITUATIONS, BoardState>> = {
  blocked: {
    'no PR': 'blocked',
    draft: 'blocked',
    'draft, fixing': 'blocked',
    'awaiting review': 'blocked',
    'fixing checks': 'blocked',
    'fixing conflicts': 'blocked',
    'fixing review': 'blocked',
    'fixing, nothing shown': 'blocked',
    merged: 'blocked',
    closed: 'blocked',
  },
  disconnected: {
    'no PR': 'disconnected',
    draft: 'disconnected',
    'draft, fixing': 'disconnected',
    'awaiting review': 'disconnected',
    'fixing checks': 'disconnected',
    'fixing conflicts': 'disconnected',
    'fixing review': 'disconnected',
    'fixing, nothing shown': 'disconnected',
    merged: 'disconnected',
    closed: 'disconnected',
  },
  needs_input: {
    'no PR': 'needs_input',
    draft: 'needs_input',
    'draft, fixing': 'needs_input',
    'awaiting review': 'needs_input',
    'fixing checks': 'needs_input',
    'fixing conflicts': 'needs_input',
    'fixing review': 'needs_input',
    'fixing, nothing shown': 'needs_input',
    merged: 'needs_input',
    closed: 'needs_input',
  },
  failed: {
    'no PR': 'failed',
    draft: 'failed',
    'draft, fixing': 'failed',
    'awaiting review': 'failed',
    'fixing checks': 'failed',
    'fixing conflicts': 'failed',
    'fixing review': 'failed',
    'fixing, nothing shown': 'failed',
    merged: 'failed',
    closed: 'failed',
  },
  working: {
    'no PR': 'working',
    draft: 'working',
    'draft, fixing': 'fixing_ci',
    'awaiting review': 'working',
    'fixing checks': 'fixing_ci',
    'fixing conflicts': 'fixing_conflicts',
    'fixing review': 'fixing_review',
    'fixing, nothing shown': 'working',
    merged: 'working',
    closed: 'working',
  },
  starting: {
    'no PR': 'starting',
    draft: 'starting',
    'draft, fixing': 'fixing_ci',
    'awaiting review': 'starting',
    'fixing checks': 'fixing_ci',
    'fixing conflicts': 'fixing_conflicts',
    'fixing review': 'fixing_review',
    'fixing, nothing shown': 'working',
    merged: 'starting',
    closed: 'starting',
  },
  idle: {
    'no PR': 'idle',
    draft: 'idle',
    'draft, fixing': 'fixing_ci',
    'awaiting review': 'awaiting_review',
    'fixing checks': 'fixing_ci',
    'fixing conflicts': 'fixing_conflicts',
    'fixing review': 'fixing_review',
    'fixing, nothing shown': 'working',
    merged: 'merged',
    closed: 'closed',
  },
  stopping: {
    'no PR': 'stopped',
    draft: 'stopped',
    'draft, fixing': 'fixing_ci',
    'awaiting review': 'awaiting_review',
    'fixing checks': 'fixing_ci',
    'fixing conflicts': 'fixing_conflicts',
    'fixing review': 'fixing_review',
    'fixing, nothing shown': 'working',
    merged: 'merged',
    closed: 'closed',
  },
  stopped: {
    'no PR': 'stopped',
    draft: 'stopped',
    'draft, fixing': 'fixing_ci',
    'awaiting review': 'awaiting_review',
    'fixing checks': 'fixing_ci',
    'fixing conflicts': 'fixing_conflicts',
    'fixing review': 'fixing_review',
    'fixing, nothing shown': 'working',
    merged: 'merged',
    closed: 'closed',
  },
};

describe('deriveBoardPlacement', () => {
  it('puts only workers that are not archived on the board', () => {
    for (const role of SESSION_ROLES) {
      for (const archived of [false, true]) {
        const placement = deriveBoardPlacement({
          role,
          archived,
          activity: 'working',
          pullRequest: null,
        });
        if (role === 'worker' && !archived) expect(placement).not.toBeNull();
        else expect(placement).toBeNull();
      }
    }
  });

  it('follows the state table (activity × pull request situation)', () => {
    expect(Object.keys(STATE_TABLE).sort()).toEqual([...SESSION_ACTIVITIES].sort());
    for (const activity of SESSION_ACTIVITIES) {
      for (const [name, pullRequest] of Object.entries(SITUATIONS)) {
        const placement = deriveBoardPlacement({
          role: 'worker',
          archived: false,
          activity,
          pullRequest,
        });
        expect(placement, `${activity}, ${name}`).toEqual({
          stage: boardStageOf(pullRequest),
          state: STATE_TABLE[activity][name],
        });
      }
    }
  });

  it('matches the mockups', () => {
    const place = (activity: SessionActivity, pullRequest: BoardPullRequestInput | null) =>
      deriveBoardPlacement({ role: 'worker', archived: false, activity, pullRequest });
    expect(place('working', null)).toEqual({ stage: 'building', state: 'working' });
    expect(place('needs_input', null)).toEqual({ stage: 'building', state: 'needs_input' });
    expect(place('failed', null)).toEqual({ stage: 'building', state: 'failed' });
    expect(place('idle', null)).toEqual({ stage: 'building', state: 'idle' });
    expect(place('working', pr({ checks: 'failing', autoFixInProgress: true }))).toEqual({
      stage: 'validating',
      state: 'fixing_ci',
    });
    expect(place('idle', pr({ checks: 'pending' }))).toEqual({
      stage: 'in_review',
      state: 'checks_running',
    });
    expect(place('idle', pr())).toEqual({ stage: 'in_review', state: 'awaiting_review' });
    expect(place('working', pr())).toEqual({ stage: 'in_review', state: 'working' });
    expect(place('idle', pr({ review: 'approved' }))).toEqual({
      stage: 'ready',
      state: 'approved',
    });
  });

  it('is total, keeps the stage of the pull request and reaches every state', () => {
    const reached = new Set<BoardState>();
    for (const activity of SESSION_ACTIVITIES) {
      for (const pullRequest of [null, ...ALL_PRS]) {
        const placement = deriveBoardPlacement({
          role: 'worker',
          archived: false,
          activity,
          pullRequest,
        });
        expect(placement).not.toBeNull();
        if (placement === null) continue;
        expect(placement.stage).toBe(boardStageOf(pullRequest));
        expect(BOARD_STATES).toContain(placement.state);
        reached.add(placement.state);
        // The documented precedence, checked on every input.
        const fixing =
          pullRequest?.autoFixInProgress === true &&
          (pullRequest.state === 'open' || pullRequest.state === 'draft');
        if (
          activity === 'needs_input' ||
          activity === 'blocked' ||
          activity === 'disconnected' ||
          activity === 'failed'
        ) {
          expect(placement.state).toBe(activity);
        } else if (fixing) {
          expect(['fixing_ci', 'fixing_conflicts', 'fixing_review', 'working']).toContain(
            placement.state,
          );
        } else if (activity === 'working' || activity === 'starting') {
          expect(placement.state).toBe(activity);
        } else {
          expect(placement.state).toBe(
            pullRequestBoardState(pullRequest) ?? (activity === 'idle' ? 'idle' : 'stopped'),
          );
        }
      }
    }
    expect([...reached].sort()).toEqual([...BOARD_STATES].sort());
  });
});

describe('board presentation constants', () => {
  it('has a label, tone and spinner flag for every state, and a label per stage', () => {
    expect(Object.keys(BOARD_STATE_INFO).sort()).toEqual([...BOARD_STATES].sort());
    expect(Object.keys(BOARD_STAGE_LABELS)).toEqual([...BOARD_STAGES]);
    expect(BOARD_STATE_INFO.needs_input.label).toBe('Needs your input');
    expect(BOARD_STATE_INFO.fixing_ci).toEqual({
      label: 'Fixing CI failures',
      tone: 'fixing',
      inProgress: true,
    });
  });
});

describe('board schemas', () => {
  it('validates a session pull request and defaults the auto-fix flag', () => {
    const parsed = SessionPullRequestSchema.parse({
      number: 95,
      url: 'https://github.com/octocat/Hello-World/pull/95',
      state: 'open',
      checks: 'pending',
      review: 'required',
      mergeable: 'unknown',
    });
    expect(parsed.autoFixInProgress).toBe(false);
    const bad = { ...parsed, number: 0 };
    expect(SessionPullRequestSchema.safeParse(bad).success).toBe(false);
    expect(
      SessionPullRequestSchema.safeParse({ ...parsed, url: 'http://example.com/pull/1' }).success,
    ).toBe(false);
    expect(SessionPullRequestSchema.safeParse({ ...parsed, review: 'commented' }).success).toBe(
      false,
    );
  });

  it('requires one column per stage, in order', () => {
    const projectId = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
    const columns = BOARD_STAGES.map((stage) => ({ stage, cards: [] }));
    expect(BoardSchema.safeParse({ projectId, columns }).success).toBe(true);
    expect(BoardSchema.safeParse({ projectId, columns: columns.slice(1) }).success).toBe(false);
    expect(BoardSchema.safeParse({ projectId, columns: [...columns].reverse() }).success).toBe(
      false,
    );
  });
});

describe('buildBoard', () => {
  const PROJECT = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
  const OTHER = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e60';
  let counter = 0;
  const session = (fields: Partial<BoardSessionSource>): BoardSessionSource => {
    counter += 1;
    return {
      id: `00000000-0000-4000-8000-${counter.toString().padStart(12, '0')}`,
      name: `s${String(counter)}`,
      title: null,
      driver: 'fake',
      branch: null,
      projectId: PROJECT,
      role: 'worker',
      archivedAt: null,
      activity: 'idle',
      pullRequest: null,
      lastActivityAt: null,
      createdAt: '2026-12-10T10:00:00.000Z',
      updatedAt: '2026-12-10T11:00:00.000Z',
      ...fields,
    };
  };

  it('places workers of the project, oldest first, with their card fields', () => {
    const late = session({ name: 'late', createdAt: '2026-12-10T12:00:00.000Z' });
    const early = session({
      title: 'Early task',
      branch: 'orch/early/root',
      activity: 'working',
      createdAt: '2026-12-10T09:00:00.000Z',
      lastActivityAt: '2026-12-10T11:30:00.000Z',
    });
    const reviewed = session({
      driver: 'codex',
      pullRequest: {
        number: 94,
        url: 'https://github.com/octocat/Hello-World/pull/94',
        state: 'open',
        checks: 'passing',
        review: 'approved',
        mergeable: 'mergeable',
        autoFixInProgress: false,
      },
    });
    const off = [
      session({ role: 'orchestrator' }),
      session({ role: 'reviewer' }),
      session({ archivedAt: '2026-12-10T12:00:00.000Z' }),
      session({ projectId: OTHER }),
      session({ projectId: null }),
    ];
    const board = buildBoard(PROJECT, [late, ...off, reviewed, early]);
    expect(BoardSchema.safeParse(board).success).toBe(true);
    expect(board.columns.map((column) => column.stage)).toEqual([...BOARD_STAGES]);
    const [building, validating, inReview, ready] = board.columns;
    expect(building?.cards.map((card) => card.sessionId)).toEqual([early.id, late.id]);
    expect(building?.cards[0]).toEqual({
      sessionId: early.id,
      title: 'Early task',
      driver: 'fake',
      branch: 'orch/early/root',
      pullRequest: null,
      stage: 'building',
      state: 'working',
      updatedAt: '2026-12-10T11:30:00.000Z',
    });
    expect(building?.cards[1]).toMatchObject({ title: 'late', updatedAt: late.updatedAt });
    expect(validating?.cards).toEqual([]);
    expect(inReview?.cards).toEqual([]);
    expect(ready?.cards).toEqual([
      expect.objectContaining({
        sessionId: reviewed.id,
        driver: 'codex',
        pullRequest: {
          number: 94,
          url: 'https://github.com/octocat/Hello-World/pull/94',
          state: 'open',
        },
        state: 'approved',
      }),
    ]);
  });

  it('breaks creation-time ties by id and does not reorder its input', () => {
    const b = session({ id: '00000000-0000-4000-8000-00000000000b' });
    const a = session({ id: '00000000-0000-4000-8000-00000000000a' });
    const input = [b, a];
    const cards = buildBoard(PROJECT, input).columns[0]?.cards ?? [];
    expect(cards.map((card) => card.sessionId)).toEqual([a.id, b.id]);
    expect(input).toEqual([b, a]);
  });
});
