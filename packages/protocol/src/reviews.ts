import { z } from 'zod';
import { AgentEffortSchema, ModelIdSchema } from './agent.js';
import type { BoardTone, PullRequestState } from './board.js';
import { AgentDriverIdSchema, IdSchema, TimestampSchema } from './common.js';
import { GitShaSchema } from './git.js';
import { WorkspaceEntryPathSchema } from './workspace.js';

/*
 * Built-in review: a reviewer session (role `reviewer`) reviews the head
 * commit of a worker's pull request and submits a verdict, a summary and
 * comments. One such pass is a review run. Runs are rows the server owns;
 * the reviewer's submission reaches it as a `review.submitted` event of the
 * reviewer session, and the comments reach the worker as a prompt whose
 * source is `review_comments`. See docs/protocol.md, "Review".
 */

/** Verdicts of a review. */
export const REVIEW_VERDICTS = ['approved', 'changes_requested'] as const;

/** Schema of a review verdict. */
export const ReviewVerdictSchema = z.enum(REVIEW_VERDICTS);

/** Verdict of a review, see {@link REVIEW_VERDICTS}. */
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

/**
 * How much a review comment weighs.
 *
 * @remarks
 * `blocking`: must be fixed before the pull request merges; an approval has
 * none. `suggestion`: an improvement the author may decline. `nit`: a detail
 * of style or wording.
 */
export const REVIEW_COMMENT_SEVERITIES = ['blocking', 'suggestion', 'nit'] as const;

/** Schema of a review comment severity. */
export const ReviewCommentSeveritySchema = z.enum(REVIEW_COMMENT_SEVERITIES);

/** Severity of a review comment, see {@link REVIEW_COMMENT_SEVERITIES}. */
export type ReviewCommentSeverity = z.infer<typeof ReviewCommentSeveritySchema>;

/** Most comments one review carries. */
export const MAX_REVIEW_COMMENTS = 100;

/** Longest review comment, in characters. */
export const MAX_REVIEW_COMMENT_LENGTH = 4000;

/** Longest review summary, in characters. */
export const MAX_REVIEW_SUMMARY_LENGTH = 10_000;

/** Schema of one comment of a review, on a file of the pull request. */
export const ReviewCommentSchema = z.object({
  /** File the comment is about, relative to the repository root. */
  path: WorkspaceEntryPathSchema,
  /** 1-based line in the reviewed version of the file, or null for the whole file. */
  line: z.int().min(1).nullable(),
  /** The comment (Markdown). */
  body: z.string().min(1).max(MAX_REVIEW_COMMENT_LENGTH),
  severity: ReviewCommentSeveritySchema,
});

/** One comment of a review. */
export type ReviewComment = z.infer<typeof ReviewCommentSchema>;

/**
 * Fields of a review's result: shared by the `review.submitted` event and by
 * a completed {@link ReviewRunSchema}.
 */
export const reviewResultShape = {
  verdict: ReviewVerdictSchema,
  /** What the reviewer concluded (Markdown); may be empty. */
  summary: z.string().max(MAX_REVIEW_SUMMARY_LENGTH),
  /** Comments, in the reviewer's order. */
  comments: z.array(ReviewCommentSchema).max(MAX_REVIEW_COMMENTS),
};

/**
 * Checks that a review's verdict agrees with its comments: an approval has
 * no `blocking` comment.
 *
 * @remarks
 * The only cross-field rule, and one that removing comments cannot break:
 * event redaction leaves out a comment whose path holds a secret, and the
 * event must stay valid.
 *
 * @param result - Verdict and comments.
 * @returns True when consistent.
 */
export function consistentReviewResult(result: {
  verdict: ReviewVerdict;
  comments: readonly Pick<ReviewComment, 'severity'>[];
}): boolean {
  return (
    result.verdict !== 'approved' ||
    result.comments.every((comment) => comment.severity !== 'blocking')
  );
}

/**
 * Schema of the agent a review runs with.
 *
 * @remarks
 * `model` and `effort` are null for the driver's defaults, as on a session.
 */
export const ReviewerAgentSchema = z.object({
  driver: AgentDriverIdSchema,
  model: ModelIdSchema.nullable(),
  effort: AgentEffortSchema.nullable(),
});

/** The agent a review runs with. */
export type ReviewerAgent = z.infer<typeof ReviewerAgentSchema>;

/**
 * Lifecycle of a review run.
 *
 * @remarks
 * - `requested`: the run exists; its reviewer session is being created or
 *   has not started the review prompt yet.
 * - `running`: the reviewer session started the turn of the review prompt.
 * - `completed`: the reviewer submitted its result (`review.submitted`).
 * - `cancelled`: stopped on request, or replaced because the pull request
 *   got a new head commit, was closed or was merged.
 * - `failed`: the reviewer's turn ended without a submission, or the
 *   reviewer session could not start, crashed or failed.
 *
 * The last three are final ({@link canTransitionReviewRun}).
 */
export const REVIEW_RUN_STATUSES = [
  'requested',
  'running',
  'completed',
  'cancelled',
  'failed',
] as const;

/** Schema of a review run status. */
export const ReviewRunStatusSchema = z.enum(REVIEW_RUN_STATUSES);

/** Status of a review run, see {@link REVIEW_RUN_STATUSES}. */
export type ReviewRunStatus = z.infer<typeof ReviewRunStatusSchema>;

/**
 * Tells whether a review run status is final.
 *
 * @param status - Review run status.
 * @returns True for `completed`, `cancelled` and `failed`.
 */
export function isTerminalReviewRunStatus(status: ReviewRunStatus): boolean {
  return status === 'completed' || status === 'cancelled' || status === 'failed';
}

/**
 * Tells whether a review run may go from one status to another.
 *
 * @remarks
 * `requested` goes to `running` or to any final status (a submission is
 * accepted even when the server did not see the turn start); `running` goes
 * to a final status; a final status never changes.
 *
 * @param from - Current status.
 * @param to - Next status.
 * @returns True when the change is allowed.
 */
export function canTransitionReviewRun(from: ReviewRunStatus, to: ReviewRunStatus): boolean {
  if (isTerminalReviewRunStatus(from) || from === to) return false;
  return from === 'requested' || isTerminalReviewRunStatus(to);
}

/**
 * Why a review run started.
 *
 * @remarks
 * `manual`: the user asked ("Trigger review"). `rerun`: the user asked
 * again for a head commit that already has a completed run ("Re-run
 * review"). `auto`: the session's "Auto review" toggle.
 */
export const REVIEW_TRIGGERS = ['manual', 'rerun', 'auto'] as const;

/** Schema of a review trigger. */
export const ReviewTriggerSchema = z.enum(REVIEW_TRIGGERS);

/** Why a review run started, see {@link REVIEW_TRIGGERS}. */
export type ReviewTrigger = z.infer<typeof ReviewTriggerSchema>;

/**
 * Checks that a review run has a result exactly when it is completed, and
 * that the result is consistent.
 *
 * @param run - Parsed review run.
 * @returns True when consistent.
 */
function consistentReviewRun(run: {
  status: ReviewRunStatus;
  verdict: ReviewVerdict | null;
  summary: string | null;
  comments: readonly Pick<ReviewComment, 'severity'>[];
}): boolean {
  if (run.status !== 'completed') {
    return run.verdict === null && run.summary === null && run.comments.length === 0;
  }
  return (
    run.verdict !== null &&
    run.summary !== null &&
    consistentReviewResult({ verdict: run.verdict, comments: run.comments })
  );
}

/**
 * Schema of a review run: one review of one head commit of a worker's pull
 * request.
 *
 * @remarks
 * `verdict`, `summary` and `comments` are set exactly when the run is
 * `completed`. `delivery` tells that the comments were sent to the worker
 * session ("2 comments, sent to the agent"), by the prompt it names.
 */
export const ReviewRunSchema = z
  .object({
    id: IdSchema,
    /** Worker session whose pull request is reviewed. */
    sessionId: IdSchema,
    /** Reviewer session doing the review (role `reviewer`), or null until it exists. */
    reviewerSessionId: IdSchema.nullable(),
    /** Number of the pull request. */
    pullRequestNumber: z.int().min(1),
    /** Title of the pull request when the review was requested. */
    pullRequestTitle: z.string(),
    /** Head commit reviewed. */
    headCommit: GitShaSchema,
    /** Agent the review runs with. */
    agent: ReviewerAgentSchema,
    trigger: ReviewTriggerSchema,
    status: ReviewRunStatusSchema,
    verdict: ReviewVerdictSchema.nullable(),
    summary: z.string().max(MAX_REVIEW_SUMMARY_LENGTH).nullable(),
    comments: z.array(ReviewCommentSchema).max(MAX_REVIEW_COMMENTS),
    /** The `session.prompt` that carried the comments to the worker, or null when not sent. */
    delivery: z.object({ commandId: IdSchema, deliveredAt: TimestampSchema }).nullable(),
    /** Why the run was cancelled or failed, for the user; null otherwise. */
    reason: z.string().max(1000).nullable(),
    requestedAt: TimestampSchema,
    /** When the reviewer started, or null. */
    startedAt: TimestampSchema.nullable(),
    /** When the run reached a final status, or null. */
    endedAt: TimestampSchema.nullable(),
    /** When the user archived the run ("Archive review"), or null. */
    archivedAt: TimestampSchema.nullable(),
  })
  .refine(consistentReviewRun, 'A review run has a result exactly when it is completed');

/** A review run, see {@link ReviewRunSchema}. */
export type ReviewRun = z.infer<typeof ReviewRunSchema>;

/** Most review runs `GET /api/sessions/:id/reviews` returns (the newest ones). */
export const MAX_SESSION_REVIEW_RUNS = 50;

/**
 * Schema of `GET /api/sessions/:id/reviews` and of the `reviews` frame of
 * the session stream: what the Review panel shows.
 *
 * @remarks
 * For a worker session, the runs of its pull request; for a reviewer
 * session, the runs it performs; newest first. `reviewer` is the agent the
 * next run uses when the request names none: the driver, model and effort
 * of the project's reviewer agent (`settings.agents.reviewer`), and for a
 * session without project the worker session's own driver with its
 * default model and effort. The reviewer session runs with the reviewer
 * agent's approval mode.
 */
export const SessionReviewsSchema = z.object({
  reviewer: ReviewerAgentSchema,
  runs: z.array(ReviewRunSchema).max(MAX_SESSION_REVIEW_RUNS),
});

/** The reviews of a session. */
export type SessionReviews = z.infer<typeof SessionReviewsSchema>;

/**
 * Schema of `POST /api/sessions/:id/reviews`: starts a review of the head
 * commit of the session's pull request ("Trigger review", "Re-run review").
 *
 * @remarks
 * Answered with the new {@link ReviewRunSchema} (201), or refused with a
 * code of {@link REVIEW_ERROR_CODES} ({@link decideReviewRequest}). `rerun`
 * asks for another pass on a head commit that already has a completed run.
 * `agent` chooses the reviewer for this run only; null or absent: the
 * session's reviewer (`SessionReviews.reviewer`).
 */
export const RequestReviewRequestSchema = z.object({
  accountId: IdSchema.nullable().optional(),
  rerun: z.boolean().default(false),
  agent: ReviewerAgentSchema.nullish().transform((value) => value ?? null),
});

/** Body of `POST /api/sessions/:id/reviews`. */
export type RequestReviewRequest = z.input<typeof RequestReviewRequestSchema>;

/**
 * Schema of `PATCH /api/reviews/:id`: archives a finished run ("Archive
 * review"), or brings it back. Answered with the {@link ReviewRunSchema}.
 */
export const UpdateReviewRequestSchema = z.object({ archived: z.boolean() });

/** Body of `PATCH /api/reviews/:id`. */
export type UpdateReviewRequest = z.infer<typeof UpdateReviewRequestSchema>;

/**
 * Codes of a refused review request, cancellation, delivery or update.
 *
 * @remarks
 * - `no_pull_request`: the session has no pull request.
 * - `pull_request_closed`: it is closed or merged.
 * - `pull_request_draft`: it is a draft, which "Auto review" does not
 *   review (the user still can).
 * - `review_in_progress`: a run of this session is `requested` or `running`.
 * - `already_reviewed`: the head commit has a completed run and the request
 *   does not ask for a rerun.
 * - `not_finished`: the run is not final yet (it cannot be archived).
 * - `already_finished`: the run is final (it cannot be cancelled).
 * - `not_completed`: the run has nothing to send: it is not completed, or
 *   it is an approval without comments.
 * - `already_delivered`: its comments were sent already.
 * - `session_closed`: the worker session ended, or its runner cannot take
 *   the prompt.
 */
export const REVIEW_ERROR_CODES = [
  'no_pull_request',
  'pull_request_closed',
  'pull_request_draft',
  'review_in_progress',
  'already_reviewed',
  'not_finished',
  'already_finished',
  'not_completed',
  'already_delivered',
  'session_closed',
] as const;

/** Schema of a review error code. */
export const ReviewErrorCodeSchema = z.enum(REVIEW_ERROR_CODES);

/** A review error code, see {@link REVIEW_ERROR_CODES}. */
export type ReviewErrorCode = z.infer<typeof ReviewErrorCodeSchema>;

/** HTTP status of every review error: the request conflicts with the state of the review. */
export const REVIEW_ERROR_HTTP_STATUS = 409;

/** What {@link decideReviewRequest} looks at. */
export interface ReviewRequestInput {
  /** State and head commit of the session's pull request, or null when it has none. */
  pullRequest: { state: PullRequestState; headCommit: string } | null;
  /** The session's review runs, any order. */
  runs: readonly Pick<ReviewRun, 'status' | 'headCommit'>[];
  /** `user` for a request from the Review panel, `auto` for the "Auto review" toggle. */
  requestedBy: 'user' | 'auto';
  /** The request's `rerun`; ignored for `auto`. */
  rerun: boolean;
}

/** Outcome of {@link decideReviewRequest}: the trigger of the new run, or the refusal. */
export type ReviewRequestDecision =
  | {
      /** A run may start. */
      allowed: true;
      /** Trigger to record on it. */
      trigger: ReviewTrigger;
    }
  | {
      /** No run. */
      allowed: false;
      /** Why. */
      code: ReviewErrorCode;
    };

/**
 * Decides whether a review of a session's pull request may start now.
 *
 * @remarks
 * The first rule that applies:
 * 1. no pull request: `no_pull_request`; closed or merged:
 *    `pull_request_closed`;
 * 2. "Auto review" skips a draft: `pull_request_draft`;
 * 3. one run at a time per session: `review_in_progress`. When the pull
 *    request got a new head commit, the server first cancels the run of the
 *    older one, then asks again;
 * 4. "Auto review" tries a head commit once: any earlier run of it, even
 *    cancelled or failed, gives `already_reviewed`, so a review that keeps
 *    failing is not started again and again;
 * 5. for the user, a head commit with a completed run is reviewed again
 *    only with `rerun` (trigger `rerun`), else `already_reviewed`; a
 *    cancelled or failed run does not count;
 * 6. otherwise the run starts, with the trigger `auto` or `manual`.
 *
 * @param input - Pull request, existing runs and who asks.
 * @returns The decision.
 */
export function decideReviewRequest(input: ReviewRequestInput): ReviewRequestDecision {
  const { pullRequest, runs, requestedBy } = input;
  if (pullRequest === null) return { allowed: false, code: 'no_pull_request' };
  if (pullRequest.state === 'closed' || pullRequest.state === 'merged') {
    return { allowed: false, code: 'pull_request_closed' };
  }
  if (requestedBy === 'auto' && pullRequest.state === 'draft') {
    return { allowed: false, code: 'pull_request_draft' };
  }
  if (runs.some((run) => !isTerminalReviewRunStatus(run.status))) {
    return { allowed: false, code: 'review_in_progress' };
  }
  const ofHead = runs.filter((run) => run.headCommit === pullRequest.headCommit);
  if (requestedBy === 'auto') {
    return ofHead.length > 0
      ? { allowed: false, code: 'already_reviewed' }
      : { allowed: true, trigger: 'auto' };
  }
  if (!ofHead.some((run) => run.status === 'completed')) {
    return { allowed: true, trigger: 'manual' };
  }
  return input.rerun
    ? { allowed: true, trigger: 'rerun' }
    : { allowed: false, code: 'already_reviewed' };
}

/** How a review run is shown on its summary card. */
export interface ReviewRunLabel {
  /** Text of the card's state ("Approved", "Reviewing"). */
  label: string;
  /** Colour family, as for board states. */
  tone: BoardTone;
  /** True while the review is not final (spinner). */
  inProgress: boolean;
}

/**
 * Returns the state a review summary card shows.
 *
 * @param run - Status and verdict of the run.
 * @returns Label, colour family and spinner.
 */
export function reviewRunLabel(run: Pick<ReviewRun, 'status' | 'verdict'>): ReviewRunLabel {
  switch (run.status) {
    case 'requested':
      return { label: 'Queued', tone: 'neutral', inProgress: true };
    case 'running':
      return { label: 'Reviewing', tone: 'progress', inProgress: true };
    case 'completed':
      return run.verdict === 'approved'
        ? { label: 'Approved', tone: 'success', inProgress: false }
        : { label: 'Changes requested', tone: 'attention', inProgress: false };
    case 'cancelled':
      return { label: 'Cancelled', tone: 'neutral', inProgress: false };
    case 'failed':
      return { label: 'Failed', tone: 'danger', inProgress: false };
  }
}
