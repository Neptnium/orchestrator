import { createHash } from 'node:crypto';
import type {
  AutomationEventKind,
  ChecksState,
  PullRequestCheck,
  PullRequestReview,
  PullRequestState,
} from '@app/protocol';
import type { CheckRun, CombinedStatus } from '../git-host/git-host-provider.js';

/*
 * The automation events a reading of a session's pull request shows
 * (docs/protocol.md, "Automations", "Event triggers"). Pure: decided on the
 * stored copy before the reading is written and the copy built from it, so
 * a reading that changes nothing shows nothing, and each event carries the
 * key that names it.
 */

/** What the stored row held before the reading, as far as events are concerned. */
export interface PullRequestEventsBefore {
  /** Number of the pull request linked before, or null. */
  number: number | null;
  /** Its board state, or null before its first copy. */
  state: PullRequestState | null;
  /** Its head commit, or null. */
  head_sha: string | null;
  /** Combined state of its checks, or null. */
  checks_state: ChecksState | null;
  /** Its checks, as stored (at most `MAX_PULL_REQUEST_CHECKS`). */
  checks: readonly PullRequestCheck[];
  /**
   * Whether some check of the head commit had not finished at the last
   * reading, from every check read; null before the first such reading.
   */
  checks_pending: boolean | null;
  /** The last completed CI occurrence ({@link ciOccurrence}); null before the first. */
  ci_occurrence: string | null;
  /** Its reviews, as stored. */
  reviews: readonly PullRequestReview[];
}

/** The reading, as far as events are concerned. */
export interface PullRequestEventsAfter {
  /** Number of the pull request read. */
  number: number;
  /** Its board state. */
  state: PullRequestState;
  /** Its head commit, or null. */
  head_sha: string | null;
  /** Combined state of the checks of its head commit. */
  checks_state: ChecksState;
  /** Whether some check of the head commit has not finished; null when checks were not read. */
  checksPending: boolean | null;
  /** Names the checks as read ({@link checksOccurrence}); null when checks were not read. */
  checksKey: string | null;
  /** Last change on the host (ISO 8601), or null. */
  updatedAt: string | null;
  /** Its reviews. */
  reviews: readonly PullRequestReview[];
}

/** An event a reading shows, before the server fills in its details. */
export interface PullRequestEventSpec {
  /** Its kind. */
  kind: AutomationEventKind;
  /**
   * What names this occurrence within the pull request, the same at every
   * reading of it: the head commit and the checks that ran of CI events, the
   * head commit and the host's update time of a review request; empty for
   * events a pull request has once (opened, merged). A change request's
   * key here (the review and its submission time) only tells it from the
   * session's earlier readings: the server names it by the review and its
   * episode, kept at the project's level (`automation_review_states`).
   */
  key: string;
  /** The review that requested changes, for `pull_request.changes_requested`. */
  review: { id: string; author: string | null } | null;
}

/**
 * Names the checks of a head commit as read: a digest of the check runs'
 * ids and of each commit status's context and report time.
 *
 * @remarks
 * The same checks read again give the same name; a rerun (new check runs,
 * a new pipeline's jobs, a status reported again) gives another, so the
 * same head commit can fail, pass and fail again as three events.
 *
 * @param checkRuns - The check runs read, or null.
 * @param status - The combined commit status read, or null.
 * @returns 16 hexadecimal characters.
 */
export function checksOccurrence(
  checkRuns: readonly CheckRun[] | null,
  status: CombinedStatus | null,
): string {
  const parts = [
    ...(checkRuns ?? []).map((run) => `run:${run.id}`),
    ...(status?.statuses ?? []).map((item) => `status:${item.context}@${item.updatedAt}`),
  ].sort();
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

/**
 * Tells whether a reading changed the state of a review, removed one, or
 * linked another pull request: the server then updates what it keeps about
 * its reviews.
 *
 * @param before - The stored row.
 * @param after - The reading.
 * @returns True when a review appeared, changed state or left, or the pull request is another.
 */
export function reviewStatesChanged(
  before: PullRequestEventsBefore,
  after: PullRequestEventsAfter,
): boolean {
  if (before.number !== after.number) return after.reviews.length > 0;
  const states = new Map(before.reviews.map((review) => [review.id, review.state]));
  const listed = new Set(after.reviews.map((review) => review.id));
  return (
    after.reviews.some((review) => states.get(review.id) !== review.state) ||
    before.reviews.some((review) => !listed.has(review.id))
  );
}

/**
 * Names the CI result of a reading once every check of its head commit has
 * finished: the result, the head commit and the checks that ran.
 *
 * @param after - The reading.
 * @returns `ci.failed:<head>:<checks>` or `ci.passed:…`; null while a check
 *   runs, when checks were not read, or when there is no result (no check).
 */
export function ciOccurrence(after: PullRequestEventsAfter): string | null {
  if (after.checksPending !== false || after.head_sha === null) return null;
  const kind =
    after.checks_state === 'failing'
      ? 'ci.failed'
      : after.checks_state === 'passing'
        ? 'ci.passed'
        : null;
  return kind === null ? null : `${kind}:${after.head_sha}:${after.checksKey ?? ''}`;
}

/**
 * Tells which automation events a reading of a session's pull request shows.
 *
 * @remarks
 * A reading of another pull request than the stored one (a new link) is
 * compared with nothing. `ci.failed` and `ci.passed` need every check of
 * the head commit finished, and are shown for each completed occurrence
 * ({@link ciOccurrence}) other than the stored one: a resync reads the same
 * one, a rerun that finished between two readings is another. A row without
 * a stored occurrence (stored before occurrences were) shows one only when
 * the result changed since its last reading, which was complete by its
 * stored pending flag, else by its stored checks.
 * `pull_request.changes_requested` is shown once per review that requests
 * changes, and again when the same reviewer requests changes again (GitLab
 * keeps one review per reviewer: a new request has a new first-seen time).
 *
 * @param before - The stored row.
 * @param after - The reading.
 * @returns The events, in the order of `AUTOMATION_EVENT_KINDS`.
 */
export function pullRequestEvents(
  before: PullRequestEventsBefore,
  after: PullRequestEventsAfter,
): PullRequestEventSpec[] {
  const linked = before.number !== after.number;
  const sameHead = !linked && before.head_sha !== null && before.head_sha === after.head_sha;
  const head = after.head_sha ?? '';
  const events: PullRequestEventSpec[] = [];
  const event = (kind: AutomationEventKind, key: string) => {
    events.push({ kind, key, review: null });
  };

  const ci = ciOccurrence(after);
  if (ci !== null) {
    const kind = after.checks_state === 'failing' ? 'ci.failed' : 'ci.passed';
    let shown: boolean;
    if (linked) {
      shown = true;
    } else if (before.ci_occurrence !== null) {
      shown = ci !== before.ci_occurrence;
    } else {
      const wasComplete =
        before.checks_pending === null
          ? !before.checks.some((check) => check.state === 'pending')
          : !before.checks_pending;
      shown = !(sameHead && before.checks_state === after.checks_state && wasComplete);
    }
    if (shown) event(kind, `${head}:${after.checksKey ?? ''}`);
  }
  const open = after.state === 'open' || after.state === 'draft';
  if (linked && open) event('pull_request.opened', '');
  if (after.state === 'open' && (linked || before.state === 'draft')) {
    event('pull_request.review_requested', `${head}:${after.updatedAt ?? ''}`);
  }
  const occurrence = (review: PullRequestReview) => `${review.id}@${review.submittedAt ?? ''}`;
  const requested = new Set(
    linked
      ? []
      : before.reviews.filter((review) => review.state === 'changes_requested').map(occurrence),
  );
  for (const review of after.reviews) {
    if (review.state === 'changes_requested' && !requested.has(occurrence(review))) {
      events.push({
        kind: 'pull_request.changes_requested',
        key: occurrence(review),
        review: { id: review.id, author: review.author },
      });
    }
  }
  if (after.state === 'merged' && (linked || before.state !== 'merged')) {
    event('pull_request.merged', '');
  }
  return events;
}
