import {
  AGENT_DRIVER_LABELS,
  AGENT_EFFORT_LABELS,
  DEFAULT_SETTING_LABEL,
  FALLBACK_ROLE_AGENT,
  decideReviewRequest,
  isTerminalReviewRunStatus,
  type BoardTone,
  type DriverInfo,
  type PullRequestDetail,
  type PullRequestState,
  type ReviewComment,
  type ReviewCommentSeverity,
  type ReviewErrorCode,
  type ReviewRun,
  type ReviewTrigger,
  type ReviewerAgent,
  type SessionPullRequest,
} from '@app/protocol';
import { formatAge, formatDuration } from '../../../../lib/format';
import type { StatusTone } from '../../../../ui/tone';

/*
 * What the Review panel shows and allows, computed from the session's pull
 * request and review runs. The protocol decides (decideReviewRequest,
 * reviewRunLabel, isTerminalReviewRunStatus); this module turns its answers
 * into the panel's states, labels and refusal messages. Pure: the
 * components and the tests share it.
 */

/** Short message of each refusal code, shown after a refused request and as a disabled button's tooltip. */
export const REVIEW_ERROR_MESSAGES: Readonly<Record<ReviewErrorCode, string>> = {
  no_pull_request: 'This session has no pull request yet.',
  pull_request_closed: 'The pull request is closed or merged.',
  pull_request_draft: 'Auto review skips draft pull requests.',
  review_in_progress: 'A review is already in progress.',
  already_reviewed: 'This commit was already reviewed. Re-run the review to review it again.',
  not_finished: 'The review is still in progress.',
  already_finished: 'The review has already finished.',
  not_completed: 'This review has no comments to send.',
  already_delivered: 'The comments were already sent to the agent.',
  session_closed: 'The session has ended: the agent cannot take the comments.',
};

/** How each trigger reads in a run's facts ("Manual", "Re-run", "Auto review"). */
export const REVIEW_TRIGGER_LABELS: Readonly<Record<ReviewTrigger, string>> = {
  manual: 'Manual',
  rerun: 'Re-run',
  auto: 'Auto review',
};

/** Name of each comment severity, as its mark reads. */
export const REVIEW_SEVERITY_LABELS: Readonly<Record<ReviewCommentSeverity, string>> = {
  blocking: 'Blocking',
  suggestion: 'Suggestion',
  nit: 'Nit',
};

/** Hue of each severity mark: red must be fixed, blue may be declined, grey is a detail. */
export const REVIEW_SEVERITY_TONES: Readonly<Record<ReviewCommentSeverity, StatusTone>> = {
  blocking: 'red',
  suggestion: 'blue',
  nit: 'idle',
};

/** Hue of each of the protocol's colour families (`reviewRunLabel(...).tone`), as on the board. */
export const REVIEW_TONE_HUES: Readonly<Record<BoardTone, StatusTone>> = {
  progress: 'blue',
  fixing: 'pink',
  attention: 'orange',
  success: 'green',
  danger: 'red',
  neutral: 'idle',
};

/**
 * Short form of a commit id, as git prints it.
 *
 * @param sha - Full commit id.
 * @returns Its first 7 characters.
 */
export function shortCommit(sha: string): string {
  return sha.slice(0, 7);
}

/**
 * Counts comments in words.
 *
 * @param count - Number of comments.
 * @returns "1 comment", "2 comments".
 */
export function commentCount(count: number): string {
  return count === 1 ? '1 comment' : `${String(count)} comments`;
}

/** What the panel knows about the session's pull request. */
export interface ReviewPullRequest {
  /** Number in its repository. */
  number: number;
  /** Draft, open, closed or merged. */
  state: PullRequestState;
  /** Head commit, or null when only the session summary is known (no detail route). */
  headCommit: string | null;
  /** Title, or null when only the summary is known. */
  title: string | null;
}

/**
 * Combines what the session summary and the pull request route say.
 *
 * @remarks
 * The detail (`GET .../pull-request` and the `pull-request` frame) is the
 * fresher one and alone carries the head commit. It is null both when the
 * session has no pull request and when the server does not serve the route,
 * so the summary still counts then: the head commit stays unknown.
 *
 * @param summary - `SessionSummary.pullRequest`.
 * @param detail - The detail: undefined while loading, null when absent.
 * @returns The pull request, or null when the session has none.
 */
export function reviewPullRequestOf(
  summary: SessionPullRequest | null,
  detail: PullRequestDetail | null | undefined,
): ReviewPullRequest | null {
  if (detail !== null && detail !== undefined) {
    return {
      number: detail.number,
      state: detail.state,
      headCommit: detail.head.sha,
      title: detail.title,
    };
  }
  if (summary === null) return null;
  return { number: summary.number, state: summary.state, headCommit: null, title: null };
}

/**
 * Sorts runs newest first (by request time), as the API lists them.
 *
 * @param runs - Runs, any order.
 * @returns A new array, newest first; ties keep their order.
 */
export function newestFirst(runs: readonly ReviewRun[]): ReviewRun[] {
  return [...runs].sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt));
}

/**
 * State of the review loop of a worker's pull request, as the "Trigger
 * review" row describes it.
 *
 * @remarks
 * `ready`: nothing reviews the head commit yet (`reviewedBefore`: an older
 * head commit was reviewed, so new commits came since). `run`: the run the
 * loop is at, labelled with `reviewRunLabel`.
 */
export type ReviewLoop =
  | { kind: 'no_pull_request' }
  | { kind: 'closed'; state: 'closed' | 'merged' }
  | { kind: 'ready'; headCommit: string | null; draft: boolean; reviewedBefore: boolean }
  | { kind: 'run'; run: ReviewRun };

/**
 * Finds where the review loop stands.
 *
 * @remarks
 * A run in progress always counts. Otherwise, the newest run of the head
 * commit when the head commit is known; when it is not (no detail route),
 * the newest run.
 *
 * @param pullRequest - The pull request, or null.
 * @param runs - The session's runs, any order (archived ones included).
 * @returns The loop state.
 */
export function reviewLoopOf(
  pullRequest: ReviewPullRequest | null,
  runs: readonly ReviewRun[],
): ReviewLoop {
  if (pullRequest === null) return { kind: 'no_pull_request' };
  if (pullRequest.state === 'closed' || pullRequest.state === 'merged') {
    return { kind: 'closed', state: pullRequest.state };
  }
  const sorted = newestFirst(runs);
  const inProgress = sorted.find((run) => !isTerminalReviewRunStatus(run.status));
  if (inProgress !== undefined) return { kind: 'run', run: inProgress };
  const current =
    pullRequest.headCommit === null
      ? sorted[0]
      : sorted.find((run) => run.headCommit === pullRequest.headCommit);
  if (current !== undefined) return { kind: 'run', run: current };
  return {
    kind: 'ready',
    headCommit: pullRequest.headCommit,
    draft: pullRequest.state === 'draft',
    reviewedBefore: sorted.length > 0,
  };
}

/**
 * The main button of the "Trigger review" row.
 *
 * @remarks
 * `cancel` while a run is in progress. Otherwise `request`: "Trigger
 * review", or "Re-run review" (`rerun`) when the head commit already has a
 * completed run; `refusal` is set when the protocol says the server would
 * refuse (the button is then disabled, its message as the tooltip).
 */
export type TriggerAction =
  | { kind: 'cancel'; run: ReviewRun }
  | { kind: 'request'; rerun: boolean; refusal: ReviewErrorCode | null };

/**
 * Decides what the "Trigger review" row's button does, with the protocol's
 * `decideReviewRequest` (as the user asks).
 *
 * @param pullRequest - The pull request, or null.
 * @param runs - The session's runs, any order.
 * @param rerunOffered - True after the server answered `already_reviewed` to
 *   a request the panel could not foresee (head commit unknown): offer a re-run.
 * @returns The action.
 */
export function triggerActionOf(
  pullRequest: ReviewPullRequest | null,
  runs: readonly ReviewRun[],
  rerunOffered = false,
): TriggerAction {
  const inProgress = newestFirst(runs).find((run) => !isTerminalReviewRunStatus(run.status));
  if (inProgress !== undefined) return { kind: 'cancel', run: inProgress };
  const decision = decideReviewRequest({
    pullRequest:
      pullRequest === null
        ? null
        : { state: pullRequest.state, headCommit: pullRequest.headCommit ?? '' },
    runs,
    requestedBy: 'user',
    rerun: false,
  });
  if (decision.allowed) return { kind: 'request', rerun: rerunOffered, refusal: null };
  if (decision.code === 'already_reviewed') return { kind: 'request', rerun: true, refusal: null };
  return { kind: 'request', rerun: false, refusal: decision.code };
}

/** Whether an action on a run may be sent, or the refusal the server would answer. */
export type RunPermission = { allowed: true } | { allowed: false; code: ReviewErrorCode };

/**
 * Whether a run can be cancelled (`POST /api/reviews/:id/cancel`).
 *
 * @param run - The run.
 * @returns Allowed while it is not final, else `already_finished`.
 */
export function cancelPermission(run: Pick<ReviewRun, 'status'>): RunPermission {
  return isTerminalReviewRunStatus(run.status)
    ? { allowed: false, code: 'already_finished' }
    : { allowed: true };
}

/**
 * Whether a run can be archived or brought back (`PATCH /api/reviews/:id`).
 *
 * @param run - The run.
 * @returns Allowed once it is final, else `not_finished`.
 */
export function archivePermission(run: Pick<ReviewRun, 'status'>): RunPermission {
  return isTerminalReviewRunStatus(run.status)
    ? { allowed: true }
    : { allowed: false, code: 'not_finished' };
}

/**
 * Whether a run's comments can be sent to the worker now
 * (`POST /api/reviews/:id/deliver`).
 *
 * @param run - The run.
 * @param workerEnded - True when the worker session has ended.
 * @returns Allowed for a completed run with comments not sent yet, to a
 *   session that has not ended; else the refusal the server would answer.
 */
export function deliverPermission(
  run: Pick<ReviewRun, 'status' | 'comments' | 'delivery'>,
  workerEnded: boolean,
): RunPermission {
  if (run.status !== 'completed' || run.comments.length === 0) {
    return { allowed: false, code: 'not_completed' };
  }
  if (run.delivery !== null) return { allowed: false, code: 'already_delivered' };
  if (workerEnded) return { allowed: false, code: 'session_closed' };
  return { allowed: true };
}

/** The runs as the panel lays them out. */
export interface ReviewRunsLayout {
  /** The newest run not archived: the "Review summary" card. */
  latest: ReviewRun | null;
  /** The other runs not archived, newest first: "Review history". */
  history: ReviewRun[];
  /** Archived runs, newest first, listed on demand under the history. */
  archived: ReviewRun[];
}

/**
 * Splits the runs into the latest one, the history and the archived ones.
 *
 * @param runs - Runs, any order.
 * @returns The layout.
 */
export function layoutRuns(runs: readonly ReviewRun[]): ReviewRunsLayout {
  const sorted = newestFirst(runs);
  const shown = sorted.filter((run) => run.archivedAt === null);
  return {
    latest: shown[0] ?? null,
    history: shown.slice(1),
    archived: sorted.filter((run) => run.archivedAt !== null),
  };
}

/** The comments of a review on one file. */
export interface ReviewFileComments {
  /** File, relative to the repository root. */
  path: string;
  /** Its comments: whole-file ones first, then by line; equal lines keep the reviewer's order. */
  comments: ReviewComment[];
}

/**
 * Groups a review's comments by file.
 *
 * @remarks
 * Files come in the order the reviewer first mentions them (a reviewer
 * usually starts with what matters most); inside a file, comments follow
 * the file from top to bottom.
 *
 * @param comments - Comments, in the reviewer's order.
 * @returns One group per file.
 */
export function groupCommentsByFile(comments: readonly ReviewComment[]): ReviewFileComments[] {
  const groups = new Map<string, ReviewComment[]>();
  for (const comment of comments) {
    const group = groups.get(comment.path);
    if (group === undefined) groups.set(comment.path, [comment]);
    else group.push(comment);
  }
  return [...groups].map(([path, list]) => ({
    path,
    comments: list
      .map((comment, index) => ({ comment, index }))
      .sort((a, b) => (a.comment.line ?? 0) - (b.comment.line ?? 0) || a.index - b.index)
      .map(({ comment }) => comment),
  }));
}

/**
 * The delivery line of a completed run ("2 comments, sent to the agent.").
 *
 * @param run - The run.
 * @returns The line, or null for a run that is not completed.
 */
export function deliveryLine(
  run: Pick<ReviewRun, 'status' | 'comments' | 'delivery'>,
): string | null {
  if (run.status !== 'completed') return null;
  if (run.comments.length === 0) return 'No comments.';
  const count = commentCount(run.comments.length);
  return run.delivery === null
    ? `${count}, not sent to the agent yet.`
    : `${count}, sent to the agent.`;
}

/**
 * How long a run took, or has been going.
 *
 * @param run - The run.
 * @param now - Current time, in milliseconds.
 * @returns Milliseconds from its start (its request while queued) to its
 *   end, or to now while it is not final.
 */
export function runDuration(
  run: Pick<ReviewRun, 'requestedAt' | 'startedAt' | 'endedAt'>,
  now: number,
): number {
  const start = Date.parse(run.startedAt ?? run.requestedAt);
  const end = run.endedAt === null ? now : Date.parse(run.endedAt);
  return Math.max(0, end - start);
}

/**
 * How long ago something happened, in the compact form of the mockup
 * ("12m ago", "just now").
 *
 * @param iso - Timestamp.
 * @param now - Current time, in milliseconds.
 * @returns The age.
 */
function ago(iso: string, now: number): string {
  const age = formatAge(iso, now);
  return age === 'now' ? 'just now' : `${age} ago`;
}

/**
 * When a run happened, as its card's meta line says it: "queued 12s ago"
 * and "started 2m ago" while it runs, else when it ended ("1h ago").
 *
 * @param run - The run.
 * @param now - Current time, in milliseconds.
 * @returns The label.
 */
export function runAgeLabel(
  run: Pick<ReviewRun, 'status' | 'requestedAt' | 'startedAt' | 'endedAt'>,
  now: number,
): string {
  if (run.status === 'requested') return `queued ${ago(run.requestedAt, now)}`;
  if (run.status === 'running') return `started ${ago(run.startedAt ?? run.requestedAt, now)}`;
  return ago(run.endedAt ?? run.requestedAt, now);
}

/**
 * The facts of a run, in its details and its history row: why it started,
 * the commit and how long it took ("Auto review · 065ae1e · 27m").
 *
 * @param run - The run.
 * @param now - Current time, in milliseconds (for a run still going).
 * @returns The parts, to join with " · ".
 */
export function runFacts(
  run: Pick<ReviewRun, 'trigger' | 'headCommit' | 'requestedAt' | 'startedAt' | 'endedAt'>,
  now: number,
): { trigger: string; commit: string; duration: string } {
  return {
    trigger: REVIEW_TRIGGER_LABELS[run.trigger],
    commit: shortCommit(run.headCommit),
    duration: formatDuration(runDuration(run, now)),
  };
}

/** How a reviewer agent reads: its driver and model. */
export interface ReviewerAgentLabel {
  /** Driver name ("Claude Code"). */
  driver: string;
  /** Model name from the catalog ("Opus 5.5 (1M context)"), the default model's, or "Default model". */
  model: string;
  /** Model and a non-default effort ("Opus 5.5 · High"). */
  text: string;
}

/**
 * Names a reviewer agent with the driver catalog (`GET /api/drivers`).
 *
 * @param agent - Driver, model and effort.
 * @param drivers - The catalog, when loaded.
 * @returns Its labels.
 */
export function reviewerAgentLabel(
  agent: ReviewerAgent,
  drivers: readonly DriverInfo[] | undefined,
): ReviewerAgentLabel {
  const models = drivers?.find((driver) => driver.id === agent.driver)?.models ?? [];
  const model =
    agent.model === null
      ? (models.find((candidate) => candidate.isDefault)?.label ?? `${DEFAULT_SETTING_LABEL} model`)
      : (models.find((candidate) => candidate.id === agent.model)?.label ?? agent.model);
  const text = agent.effort === null ? model : `${model} · ${AGENT_EFFORT_LABELS[agent.effort]}`;
  return { driver: AGENT_DRIVER_LABELS[agent.driver], model, text };
}

/** An entry of the Reviewer menu. */
export interface ReviewerChoice {
  /** Menu value: `default`, or `<driver>:<model>`. */
  key: string;
  /** Agent sent with the request; null for the session's reviewer. */
  agent: ReviewerAgent | null;
  /** The agent's driver, for its badge. */
  driver: ReviewerAgent['driver'];
  /** Model name. */
  label: string;
  /** Line under it ("Default reviewer", "Codex"). */
  description: string;
  /**
   * For the default entry: the session's reviewer driver when it is not
   * available to the viewer (not connected), and why; the entry then runs the
   * legacy fallback reviewer, named in `instead`, or nothing can run
   * (`instead` null: no runnable fallback). Null otherwise.
   */
  unavailable: { driver: string; reason: string | null; instead: string | null } | null;
}

/** Menu value of the session's own reviewer. */
export const DEFAULT_REVIEWER_KEY = 'default';

/**
 * The entries of the Reviewer menu: the session's reviewer, then each model
 * of each available driver (the default reviewer's own model left out).
 *
 * @param reviewer - `SessionReviews.reviewer`.
 * @param drivers - The catalog, when loaded.
 * @returns The entries, the default first.
 */
export function reviewerChoices(
  reviewer: ReviewerAgent,
  drivers: readonly DriverInfo[] | undefined,
): [ReviewerChoice, ...ReviewerChoice[]] {
  const ownLabel = reviewerAgentLabel(reviewer, drivers);
  const own = drivers?.find((driver) => driver.id === reviewer.driver);
  // Not connected: run the legacy fallback reviewer, as before, and say why;
  // only when the server can start it (a deployment may disable Fake).
  const fallback: ReviewerAgent = { driver: FALLBACK_ROLE_AGENT.driver, model: null, effort: null };
  const offline = own !== undefined && !own.available && reviewer.driver !== fallback.driver;
  const runnable = drivers?.find((driver) => driver.id === fallback.driver)?.available === true;
  const fallbackLabel = reviewerAgentLabel(fallback, drivers);
  const choices: [ReviewerChoice, ...ReviewerChoice[]] = [
    offline && runnable
      ? {
          key: DEFAULT_REVIEWER_KEY,
          agent: fallback,
          driver: fallback.driver,
          label: fallbackLabel.text,
          description: `Default reviewer · ${fallbackLabel.driver}`,
          unavailable: {
            driver: ownLabel.driver,
            reason: own.reason,
            instead: `${fallbackLabel.text} (${fallbackLabel.driver})`,
          },
        }
      : {
          key: DEFAULT_REVIEWER_KEY,
          agent: null,
          driver: reviewer.driver,
          label: ownLabel.text,
          description: `Default reviewer · ${ownLabel.driver}`,
          unavailable: offline
            ? { driver: ownLabel.driver, reason: own.reason, instead: null }
            : null,
        },
  ];
  for (const driver of drivers ?? []) {
    if (!driver.available) continue;
    for (const model of driver.models) {
      const own =
        driver.id === reviewer.driver &&
        reviewer.effort === null &&
        (reviewer.model === model.id || (reviewer.model === null && model.isDefault));
      if (own) continue;
      choices.push({
        key: `${driver.id}:${model.id}`,
        agent: { driver: driver.id, model: model.id, effort: null },
        driver: driver.id,
        label: model.label,
        description: AGENT_DRIVER_LABELS[driver.id],
        unavailable: null,
      });
    }
  }
  return choices;
}
