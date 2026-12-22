import { z } from 'zod';
import type { SessionSummary } from './api.js';
import { AgentDriverIdSchema, IdSchema, TimestampSchema } from './common.js';
import { sessionDisplayTitle, type SessionActivity, type SessionRole } from './session-meta.js';
import { WorkerReportSchema } from './worker-reports.js';

/*
 * The project board: worker sessions as cards in four stages, and the
 * minimal pull-request state the board needs. The full GitHub DTOs come in a
 * later protocol change and reuse these enums.
 */

/** States of a pull request. */
export const PULL_REQUEST_STATES = ['draft', 'open', 'closed', 'merged'] as const;

/** Schema of a pull request state. */
export const PullRequestStateSchema = z.enum(PULL_REQUEST_STATES);

/** State of a pull request, see {@link PULL_REQUEST_STATES}. `closed` means closed without merge. */
export type PullRequestState = z.infer<typeof PullRequestStateSchema>;

/**
 * Combined state of a pull request's checks (CI) on its head commit.
 *
 * @remarks
 * `none`: no check reported. `pending`: at least one running and none
 * failed. `passing`: all finished and none failed. `failing`: at least one
 * failed.
 */
export const CHECKS_STATES = ['none', 'pending', 'passing', 'failing'] as const;

/** Schema of a checks state. */
export const ChecksStateSchema = z.enum(CHECKS_STATES);

/** Combined checks state, see {@link CHECKS_STATES}. */
export type ChecksState = z.infer<typeof ChecksStateSchema>;

/**
 * Review state of a pull request.
 *
 * @remarks
 * `none`: no review is needed (the project does not require one).
 * `required`: a review is needed and none decided yet. `approved` and
 * `changes_requested`: the latest decisive review. The server maps the
 * provider's review decision and the project's settings to these.
 */
export const REVIEW_STATES = ['none', 'required', 'approved', 'changes_requested'] as const;

/** Schema of a review state. */
export const ReviewStateSchema = z.enum(REVIEW_STATES);

/** Review state, see {@link REVIEW_STATES}. */
export type ReviewState = z.infer<typeof ReviewStateSchema>;

/**
 * Whether a pull request can merge into its base.
 *
 * @remarks
 * `unknown`: not computed yet. `conflicting`: merge conflicts. Blocks from
 * branch protection are expressed by the checks and review states instead.
 */
export const MERGEABILITIES = ['unknown', 'mergeable', 'conflicting'] as const;

/** Schema of a mergeability. */
export const MergeabilitySchema = z.enum(MERGEABILITIES);

/** Mergeability, see {@link MERGEABILITIES}. */
export type Mergeability = z.infer<typeof MergeabilitySchema>;

/**
 * Schema of the web page of a pull request: an `https` URL of at most 500
 * characters.
 *
 * @remarks
 * The one schema for that page wherever a DTO carries it (the session's
 * summary, the full pull request, a notification), so a value copied from
 * one to another is always valid there.
 */
export const PullRequestUrlSchema = z.url({ protocol: /^https$/ }).max(500);

/** Schema of the pull request of a session, as the sidebar and the board need it. */
export const SessionPullRequestSchema = z.object({
  /** Pull request number in its repository. */
  number: z.int().min(1),
  /** Web page of the pull request. */
  url: PullRequestUrlSchema,
  state: PullRequestStateSchema,
  checks: ChecksStateSchema,
  review: ReviewStateSchema,
  mergeable: MergeabilitySchema,
  /** True while an automatic fix (failing checks, conflicts or review comments) is running. */
  autoFixInProgress: z.boolean().default(false),
});

/** The pull request of a session. */
export type SessionPullRequest = z.infer<typeof SessionPullRequestSchema>;

/** Pull request inputs of {@link deriveBoardPlacement}. */
export type BoardPullRequestInput = Pick<
  SessionPullRequest,
  'state' | 'checks' | 'review' | 'mergeable' | 'autoFixInProgress'
>;

/** Board stages, left to right. */
export const BOARD_STAGES = ['building', 'validating', 'in_review', 'ready'] as const;

/** Schema of a board stage. */
export const BoardStageSchema = z.enum(BOARD_STAGES);

/**
 * Stage (column) of a card.
 *
 * @remarks
 * `building`: no pull request yet (or a draft, or closed unmerged).
 * `validating`: the pull request has a problem to fix first (failing checks,
 * conflicts). `in_review`: waiting for checks or a review. `ready`: can be
 * merged, or merged.
 */
export type BoardStage = z.infer<typeof BoardStageSchema>;

/** Column titles, as the board shows them. */
export const BOARD_STAGE_LABELS: Readonly<Record<BoardStage, string>> = {
  building: 'Building',
  validating: 'Validating',
  in_review: 'In review',
  ready: 'Ready',
};

/** Every state a card can show. */
export const BOARD_STATES = [
  'starting',
  'working',
  'needs_input',
  'blocked',
  'disconnected',
  'idle',
  'stopped',
  'failed',
  'fixing_ci',
  'fixing_conflicts',
  'fixing_review',
  'checks_failed',
  'not_mergeable',
  'checks_running',
  'changes_requested',
  'awaiting_review',
  'approved',
  'checks_passing',
  'ready_to_merge',
  'merged',
  'closed',
] as const;

/** Schema of a card state. */
export const BoardStateSchema = z.enum(BOARD_STATES);

/** State of a card, see {@link BOARD_STATES} and {@link BOARD_STATE_INFO}. */
export type BoardState = z.infer<typeof BoardStateSchema>;

/**
 * Colour families of the card states (the design's status colours).
 *
 * @remarks
 * `progress`: blue (Building, Working). `fixing`: pink (Validating, Fixing
 * CI failures). `attention`: orange (In review, Awaiting review, Needs your
 * input). `success`: green (Ready, Approved, Checks passing). `danger`: red
 * (Failed, Not mergeable). `neutral`: grey (Idle, Checks running).
 */
export const BOARD_TONES = [
  'progress',
  'fixing',
  'attention',
  'success',
  'danger',
  'neutral',
] as const;

/** Colour family of a card state, see {@link BOARD_TONES}. */
export type BoardTone = (typeof BOARD_TONES)[number];

/** How a card state is shown: label, colour family, and whether it spins. */
export interface BoardStateInfo {
  /** Text shown on the card and in hover cards. */
  label: string;
  /** Colour family. */
  tone: BoardTone;
  /** True when something is running (spinner instead of a static icon). */
  inProgress: boolean;
}

/** Label, colour family and spinner of every card state. */
export const BOARD_STATE_INFO: Readonly<Record<BoardState, BoardStateInfo>> = {
  starting: { label: 'Starting', tone: 'progress', inProgress: true },
  working: { label: 'Working', tone: 'progress', inProgress: true },
  needs_input: { label: 'Needs your input', tone: 'attention', inProgress: false },
  blocked: { label: 'Permission needed', tone: 'attention', inProgress: false },
  disconnected: { label: 'Sandbox offline', tone: 'neutral', inProgress: false },
  idle: { label: 'Idle', tone: 'neutral', inProgress: false },
  stopped: { label: 'Stopped', tone: 'neutral', inProgress: false },
  failed: { label: 'Failed', tone: 'danger', inProgress: false },
  fixing_ci: { label: 'Fixing CI failures', tone: 'fixing', inProgress: true },
  fixing_conflicts: { label: 'Resolving conflicts', tone: 'fixing', inProgress: true },
  fixing_review: { label: 'Addressing review', tone: 'attention', inProgress: true },
  checks_failed: { label: 'Checks failed', tone: 'danger', inProgress: false },
  not_mergeable: { label: 'Not mergeable', tone: 'danger', inProgress: false },
  checks_running: { label: 'Checks running', tone: 'neutral', inProgress: true },
  changes_requested: { label: 'Changes requested', tone: 'attention', inProgress: false },
  awaiting_review: { label: 'Awaiting review', tone: 'attention', inProgress: false },
  approved: { label: 'Approved', tone: 'success', inProgress: false },
  checks_passing: { label: 'Checks passing', tone: 'success', inProgress: false },
  ready_to_merge: { label: 'Ready to merge', tone: 'success', inProgress: false },
  merged: { label: 'Merged', tone: 'success', inProgress: false },
  closed: { label: 'Closed', tone: 'neutral', inProgress: false },
};

/** Session inputs of {@link deriveBoardPlacement}. */
export interface BoardSessionInput {
  /** Role; only workers are on the board. */
  role: SessionRole;
  /** True when the session is archived. */
  archived: boolean;
  /** Activity state (status, running turn and pending permission, see `nextSessionActivity`). */
  activity: SessionActivity;
  /** The session's pull request, or null when it has none. */
  pullRequest: BoardPullRequestInput | null;
}

/** Where a card goes and what it says. */
export interface BoardPlacement {
  /** Column. */
  stage: BoardStage;
  /** State shown on the card. */
  state: BoardState;
}

/**
 * Computes the stage of a worker from its pull request alone.
 *
 * @remarks
 * No pull request, a draft or a closed one: `building`. Merged: `ready`.
 * Open: `validating` when checks fail or it conflicts, `in_review` while
 * checks run or a review is required or asked changes, `ready` once
 * approved (or no review is needed) with no check failing or running.
 *
 * @param pr - The pull request, or null.
 * @returns The stage.
 */
export function boardStageOf(pr: BoardPullRequestInput | null): BoardStage {
  if (pr === null) return 'building';
  switch (pr.state) {
    case 'merged':
      return 'ready';
    case 'draft':
    case 'closed':
      return 'building';
    case 'open':
      break;
  }
  if (pr.checks === 'failing' || pr.mergeable === 'conflicting') return 'validating';
  if (pr.checks === 'pending') return 'in_review';
  switch (pr.review) {
    case 'required':
    case 'changes_requested':
      return 'in_review';
    case 'approved':
    case 'none':
      return 'ready';
  }
}

/**
 * Computes the state a pull request shows by itself, when the session has
 * nothing more pressing to show.
 *
 * @param pr - The pull request, or null.
 * @returns The state, or null when the pull request says nothing (none, or a draft).
 */
export function pullRequestBoardState(pr: BoardPullRequestInput | null): BoardState | null {
  if (pr === null) return null;
  switch (pr.state) {
    case 'merged':
      return 'merged';
    case 'closed':
      return 'closed';
    case 'draft':
      return null;
    case 'open':
      break;
  }
  if (pr.checks === 'failing') return 'checks_failed';
  if (pr.mergeable === 'conflicting') return 'not_mergeable';
  if (pr.checks === 'pending') return 'checks_running';
  switch (pr.review) {
    case 'changes_requested':
      return 'changes_requested';
    case 'required':
      return 'awaiting_review';
    case 'approved':
      return 'approved';
    case 'none':
      return pr.checks === 'passing' ? 'checks_passing' : 'ready_to_merge';
  }
}

/**
 * Computes the state of a running automatic fix.
 *
 * @param pr - The pull request, or null.
 * @returns What the fix addresses (failing checks first, then conflicts,
 *   then review comments; `working` when the pull request shows none of
 *   them), or null when no fix runs on an open or draft pull request.
 */
function autoFixBoardState(pr: BoardPullRequestInput | null): BoardState | null {
  if (pr?.autoFixInProgress !== true || (pr.state !== 'open' && pr.state !== 'draft')) return null;
  if (pr.checks === 'failing') return 'fixing_ci';
  if (pr.mergeable === 'conflicting') return 'fixing_conflicts';
  if (pr.review === 'changes_requested') return 'fixing_review';
  return 'working';
}

/**
 * Places a session on the board: its column and the state its card shows.
 *
 * @remarks
 * Only workers that are not archived are on the board; orchestrator and
 * reviewer sessions, and archived sessions, give null. Stopped workers stay,
 * so their pull requests remain visible.
 *
 * The stage comes from the pull request alone ({@link boardStageOf}). The
 * state is the first that applies, most pressing first:
 * 1. `needs_input`: a permission request waits for the user;
 * 2. `failed`: the session or its last turn failed;
 * 3. a running automatic fix (`fixing_ci`, `fixing_conflicts`,
 *    `fixing_review`, or `working`);
 * 4. `working` or `starting`;
 * 5. the pull request's own state ({@link pullRequestBoardState});
 * 6. `stopped` (stopping or stopped), else `idle`.
 *
 * @param input - Role, archive flag, activity and pull request of the session.
 * @returns The placement, or null when the session is not on the board.
 */
export function deriveBoardPlacement(input: BoardSessionInput): BoardPlacement | null {
  if (input.role !== 'worker' || input.archived) return null;
  const pr = input.pullRequest;
  const stage = boardStageOf(pr);
  const state: BoardState = ((): BoardState => {
    switch (input.activity) {
      case 'needs_input':
      case 'blocked':
      case 'disconnected':
        return input.activity;
      case 'failed':
        return 'failed';
      default:
        break;
    }
    const fixing = autoFixBoardState(pr);
    if (fixing !== null) return fixing;
    switch (input.activity) {
      case 'working':
        return 'working';
      case 'starting':
        return 'starting';
      default:
        break;
    }
    const fromPr = pullRequestBoardState(pr);
    if (fromPr !== null) return fromPr;
    return input.activity === 'idle' ? 'idle' : 'stopped';
  })();
  return { stage, state };
}

/** Schema of a card on the board. */
export const BoardCardSchema = z.object({
  sessionId: IdSchema,
  /** Display title (the session's title, or its name). */
  title: z.string(),
  driver: AgentDriverIdSchema,
  /** Worker branch, or null when it has none yet. */
  branch: z.string().nullable(),
  /**
   * Number and page of the pull request, or null; its state for the card's
   * icon (optional: absent from older servers).
   */
  pullRequest: z
    .object({ number: z.int().min(1), url: z.string(), state: PullRequestStateSchema.optional() })
    .nullable(),
  stage: BoardStageSchema,
  state: BoardStateSchema,
  latestWorkerReport: WorkerReportSchema.optional(),
  /** Last activity of the session ("4m ago"). */
  updatedAt: TimestampSchema,
});

/** A card on the board. */
export type BoardCard = z.infer<typeof BoardCardSchema>;

/** Schema of a board column. */
export const BoardColumnSchema = z.object({
  stage: BoardStageSchema,
  /** Cards, oldest session first (positions stay stable while sessions work). */
  cards: z.array(BoardCardSchema),
});

/** A board column. */
export type BoardColumn = z.infer<typeof BoardColumnSchema>;

/** Schema of `GET /api/projects/:id/board`: the four columns, in {@link BOARD_STAGES} order. */
export const BoardSchema = z.object({
  projectId: IdSchema,
  columns: z
    .array(BoardColumnSchema)
    .refine(
      (columns) =>
        columns.length === BOARD_STAGES.length &&
        columns.every((column, index) => column.stage === BOARD_STAGES[index]),
      'A board has one column per stage, in stage order',
    ),
});

/** The board of a project. */
export type Board = z.infer<typeof BoardSchema>;

/** The fields of a session the board reads. */
export type BoardSessionSource = Pick<
  SessionSummary,
  | 'id'
  | 'name'
  | 'title'
  | 'driver'
  | 'branch'
  | 'projectId'
  | 'role'
  | 'archivedAt'
  | 'activity'
  | 'latestWorkerReport'
  | 'pullRequest'
  | 'lastActivityAt'
  | 'updatedAt'
  | 'createdAt'
>;

/**
 * Builds a project's board from its sessions.
 *
 * @remarks
 * Shared by the server (`GET /api/projects/:id/board`) and the web app
 * (which rebuilds it from the project stream), so both place cards alike.
 * Sessions of other projects and sessions off the board
 * ({@link deriveBoardPlacement}) are left out. Cards are sorted by session
 * creation time, then id.
 *
 * @param projectId - Project of the board.
 * @param sessions - Sessions; any order.
 * @returns The board.
 */
export function buildBoard(projectId: string, sessions: readonly BoardSessionSource[]): Board {
  const ordered = sessions
    .filter((session) => session.projectId === projectId)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id));
  const cards = new Map<BoardStage, BoardCard[]>(BOARD_STAGES.map((stage) => [stage, []]));
  for (const session of ordered) {
    const placement = deriveBoardPlacement({
      role: session.role,
      archived: session.archivedAt !== null,
      activity: session.activity,
      pullRequest: session.pullRequest,
    });
    if (placement === null) continue;
    cards.get(placement.stage)?.push({
      sessionId: session.id,
      title: sessionDisplayTitle(session),
      driver: session.driver,
      branch: session.branch,
      pullRequest:
        session.pullRequest === null
          ? null
          : {
              number: session.pullRequest.number,
              url: session.pullRequest.url,
              state: session.pullRequest.state,
            },
      stage: placement.stage,
      state: placement.state,
      ...(session.latestWorkerReport === undefined
        ? {}
        : { latestWorkerReport: session.latestWorkerReport }),
      updatedAt: session.lastActivityAt ?? session.updatedAt,
    });
  }
  return {
    projectId,
    columns: BOARD_STAGES.map((stage) => ({ stage, cards: cards.get(stage) ?? [] })),
  };
}
