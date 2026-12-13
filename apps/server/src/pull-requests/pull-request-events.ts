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
  /** Its checks, as stored. */
  checks: readonly PullRequestCheck[];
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
   * head commit and the host's update time of a review request, the review
   * and its submission time of a change request; empty for events a pull
   * request has once (opened, merged).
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
 * Tells which automation events a reading of a session's pull request shows.
 *
 * @remarks
 * A reading of another pull request than the stored one (a new link) is
 * compared with nothing. `ci.failed` and `ci.passed` need every check of
 * the head commit finished, and are shown again only for another head
 * commit or after the checks changed state on it (a rerun that passed).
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

  if (after.checksPending === false && after.head_sha !== null) {
    const wasComplete = !before.checks.some((check) => check.state === 'pending');
    const settled = (state: ChecksState) =>
      sameHead && before.checks_state === state && wasComplete;
    const checks = `${head}:${after.checksKey ?? ''}`;
    if (after.checks_state === 'failing' && !settled('failing')) event('ci.failed', checks);
    if (after.checks_state === 'passing' && !settled('passing')) event('ci.passed', checks);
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
