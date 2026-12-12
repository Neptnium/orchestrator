import {
  BOARD_STATE_INFO,
  decidingReviews,
  deriveBoardPlacement,
  mergeReadiness,
  type BoardPullRequestInput,
  type BoardState,
  type BoardTone,
  type PullRequestCheck,
  type PullRequestDetail,
  type PullRequestReview,
} from '@app/protocol';
import type { StatusTone } from '../../../../ui/tone';
import { agoLabel, counted, listNames } from './format';

/*
 * The status rows of the pull request card (SPEC.md "Side panel sections",
 * V2Panels.html "Pull request card"): checks, review, then mergeability.
 * Labels, colour families and the order of the automatic fixes come from the
 * protocol (BOARD_STATE_INFO, deriveBoardPlacement, mergeReadiness,
 * decidingReviews); this file picks the rows, maps the colours to the
 * design's hues and writes the explanation under each label from the DTO.
 */

/** The design's hue of each of the protocol's colour families (SPEC.md "Status colours"). */
export const BOARD_TONE_HUES: Readonly<Record<BoardTone, StatusTone>> = {
  progress: 'blue',
  fixing: 'pink',
  attention: 'orange',
  success: 'green',
  danger: 'red',
  neutral: 'idle',
};

/** One status row: dot (or spinner), coloured label, explanation. */
export interface StatusRow {
  /** Which row. */
  id: 'checks' | 'review' | 'merge';
  /** Coloured label ("Checks running"). */
  label: string;
  /** Hue of the dot and label. */
  hue: StatusTone;
  /** True when something runs: a spinner replaces the dot. */
  inProgress: boolean;
  /** Muted line under the label, or null. */
  explanation: string | null;
  /** Page the label links to (a check run), or null. */
  href: string | null;
  /**
   * True for the merge row while the answer is not known yet (`mergeReadiness`
   * state `checking`): the phone sheet leaves it out when other rows show.
   */
  checking: boolean;
}

/** The rows of a card: the checks and review rows, then the merge row after a hairline. */
export interface PullRequestStatusRows {
  /** Checks then review, each absent when it does not apply. */
  checks: StatusRow | null;
  /** Review row, absent when no review is needed or the pull request is not open. */
  review: StatusRow | null;
  /** Mergeability (or merged, closed, draft). */
  merge: StatusRow;
}

/** The automatic fixes a row can show. */
const FIXING_STATES = new Set<BoardState>(['fixing_ci', 'fixing_conflicts', 'fixing_review']);

/**
 * Which problem an automatic fix addresses, in the board's order.
 *
 * @param pr - The pull request's board inputs.
 * @returns `fixing_ci`, `fixing_conflicts`, `fixing_review`, or null when no
 *   fix runs or it addresses none of them.
 */
export function runningFix(pr: BoardPullRequestInput): BoardState | null {
  const state =
    deriveBoardPlacement({ role: 'worker', archived: false, activity: 'idle', pullRequest: pr })
      ?.state ?? null;
  return state !== null && FIXING_STATES.has(state) ? state : null;
}

/**
 * A row drawn as a board state of the protocol.
 *
 * @param id - Which row.
 * @param state - Board state giving its label, colour family and spinner.
 * @param explanation - Line under it.
 * @param href - Link of the label.
 * @returns The row.
 */
function boardRow(
  id: StatusRow['id'],
  state: BoardState,
  explanation: string | null,
  href: string | null = null,
): StatusRow {
  const info = BOARD_STATE_INFO[state];
  return {
    id,
    label: info.label,
    hue: BOARD_TONE_HUES[info.tone],
    inProgress: info.inProgress,
    explanation,
    href,
    checking: false,
  };
}

/**
 * Says what the checks of the head commit are doing.
 *
 * @param items - The listed checks.
 * @returns "6 of 9 checks passed · build, e2e and lint running",
 *   "e2e and lint failed", "9 checks passed"..., or null without a list.
 */
export function checksExplanation(items: readonly PullRequestCheck[]): string | null {
  if (items.length === 0) return null;
  const named = (state: PullRequestCheck['state']): string[] =>
    items.filter((check) => check.state === state).map((check) => check.name);
  const passing = named('passing');
  const failing = named('failing');
  const pending = named('pending');
  const skipped = named('skipped');
  if (failing.length > 0) {
    const running = pending.length > 0 ? ` · ${String(pending.length)} still running` : '';
    return `${listNames(failing)} failed${running}`;
  }
  if (pending.length > 0) {
    return `${String(passing.length)} of ${String(items.length)} checks passed · ${listNames(pending)} running`;
  }
  const passed = `${counted(passing.length, 'check')} passed`;
  return skipped.length > 0 ? `${passed}, ${String(skipped.length)} skipped` : passed;
}

/**
 * The check a checks row links to: the first failing one, else the first
 * running one, else the first with a page.
 *
 * @param items - The listed checks.
 * @returns Its page, or null.
 */
function checkLink(items: readonly PullRequestCheck[]): string | null {
  const withPage = items.filter((check) => check.url !== null);
  const first =
    withPage.find((check) => check.state === 'failing') ??
    withPage.find((check) => check.state === 'pending') ??
    withPage[0];
  return first?.url ?? null;
}

/**
 * Says who decided the review and when ("Approved by octocat, 12m ago.").
 *
 * @param verb - "Approved" or "Changes requested".
 * @param reviews - The deciding reviews of that kind.
 * @param now - Current time, for the age.
 * @returns The sentence, or null without a review.
 */
function decidedBy(
  verb: string,
  reviews: readonly PullRequestReview[],
  now: number,
): string | null {
  if (reviews.length === 0) return null;
  const authors = [
    ...new Set(reviews.flatMap((review) => (review.author === null ? [] : [review.author]))),
  ];
  const latest = reviews
    .flatMap((review) => (review.submittedAt === null ? [] : [review.submittedAt]))
    .sort()
    .at(-1);
  const who = authors.length === 0 ? verb : `${verb} by ${listNames(authors)}`;
  return latest === undefined ? `${who}.` : `${who}, ${agoLabel(latest, now)}.`;
}

/**
 * Says where the review of a pull request stands.
 *
 * @param review - Its review state.
 * @param detail - The full pull request, for who decided; null when unknown.
 * @param now - Current time.
 * @returns The explanation, or null.
 */
function reviewExplanation(
  review: BoardPullRequestInput['review'],
  detail: PullRequestDetail | null,
  now: number,
): string | null {
  if (review === 'required') return 'Required review not submitted.';
  if (detail === null || review === 'none') return null;
  const deciding = decidingReviews(detail.reviews.items, detail.head.sha);
  return review === 'approved'
    ? decidedBy(
        'Approved',
        deciding.filter((item) => item.state === 'approved'),
        now,
      )
    : decidedBy(
        'Changes requested',
        deciding.filter((item) => item.state === 'changes_requested'),
        now,
      );
}

/**
 * Computes the status rows of a pull request card.
 *
 * @remarks
 * Open: the checks row (unless it has none), the review row (unless no
 * review is needed) and the merge row. Draft: checks and merge. Merged or
 * closed: the merge row only. A running automatic fix shows on the row of
 * the problem it addresses, in the board's order (failing checks, then
 * conflicts, then review comments).
 *
 * @param pr - The board inputs (`toSessionPullRequest`, or the session's summary).
 * @param detail - The full pull request when known, for the explanations, links and merge reason.
 * @param now - Current time, for review ages.
 * @returns The rows.
 */
export function pullRequestStatusRows(
  pr: BoardPullRequestInput,
  detail: PullRequestDetail | null,
  now: number,
): PullRequestStatusRows {
  const fix = runningFix(pr);
  const live = pr.state === 'open' || pr.state === 'draft';
  const items = detail?.checks.items ?? [];
  let checks: StatusRow | null = null;
  if (live && pr.checks !== 'none') {
    const state: BoardState =
      fix === 'fixing_ci'
        ? 'fixing_ci'
        : pr.checks === 'failing'
          ? 'checks_failed'
          : pr.checks === 'pending'
            ? 'checks_running'
            : 'checks_passing';
    checks = boardRow('checks', state, checksExplanation(items), checkLink(items));
  }
  let review: StatusRow | null = null;
  if (pr.state === 'open' && pr.review !== 'none') {
    const state: BoardState =
      fix === 'fixing_review'
        ? 'fixing_review'
        : pr.review === 'changes_requested'
          ? 'changes_requested'
          : pr.review === 'required'
            ? 'awaiting_review'
            : 'approved';
    review = boardRow('review', state, reviewExplanation(pr.review, detail, now));
  }
  const readiness = mergeReadiness(pr, detail?.mergeability.hostState ?? 'unknown');
  const merge: StatusRow =
    fix === 'fixing_conflicts'
      ? boardRow('merge', 'fixing_conflicts', readiness.explanation)
      : {
          id: 'merge',
          label: readiness.label,
          hue: BOARD_TONE_HUES[readiness.tone],
          inProgress: false,
          explanation: readiness.explanation,
          href: null,
          checking: readiness.state === 'checking',
        };
  return { checks, review, merge };
}
