import { parseEventPayload, type EventBody, type PromptSource } from '@app/protocol';
import { errorMessage, type Logger } from '../log.js';
import { secrets } from '../secrets.js';
import { TOOL_EXIT_USAGE, type ToolResponse } from '../tools/tool-protocol.js';
import { checkoutReviewCommit } from './review-checkout.js';
import { checkCommentLocations, parseReviewDocument } from './review-document.js';

/*
 * The reviewer's side of a built-in review, for one session: the checkout
 * before a review turn, and the `submit_review` command during it. See
 * docs/protocol.md, "Review".
 */

/** What {@link ReviewTurns} needs from its session. */
export interface ReviewTurnsDeps {
  /** Writes an event to the session's log; false when it could not be written. */
  emit: (body: EventBody) => Promise<boolean>;
  /** The clone of the session's repository, or null when there is none. */
  gitDir: () => string | null;
  /** Repository assigned to the session by the server. */
  repoUrl: () => string | null;
  /**
   * True when the session has a branch of its own: a worker. The protocol
   * gives the runner no session role; a reviewer session never has a branch.
   */
  hasBranch: () => boolean;
  /** Turns whose `review.submitted` is in the session's log (kept current by the store). */
  submittedTurnIds: ReadonlySet<string>;
  /**
   * Largest serialized event payload the runner can record and deliver, in
   * UTF-8 bytes: the smaller of the session's event budget (below the
   * server's chunk limit) and what one line of the event log can hold.
   */
  payloadBudget: number;
  /** Logger bound to the session. */
  log: Logger;
}

/** The review turn running, if any. */
interface ActiveReview {
  turnId: string;
  reviewId: string;
  headCommit: string;
  /** `submitting` while a submission is checked and written. */
  state: 'open' | 'submitting' | 'submitted';
}

/**
 * Review turns of one session.
 *
 * @remarks
 * A review turn is the turn of a prompt whose source is `review_request`,
 * which the server sends only to reviewer sessions. Before it, the runner
 * checks out the commit to review ({@link ReviewTurns.begin}); during it,
 * the agent's `submit_review` writes `review.submitted` with the turn's
 * `reviewId`, once ({@link ReviewTurns.submit}). The tool socket is open to
 * every process of the sandbox, so this class, not the caller, decides: no
 * submission outside a review turn, in a session with a branch, or a second
 * time in a turn (also after a restart: the store reads submitted turns back
 * from the log).
 */
export class ReviewTurns {
  private active: ActiveReview | null = null;

  /**
   * Creates the review turns of a session.
   *
   * @param deps - Event writer, clone, branch and the submitted turns.
   */
  constructor(private readonly deps: ReviewTurnsDeps) {}

  /**
   * Starts a turn: for a review turn, checks out the commit to review.
   *
   * @param turnId - The turn.
   * @param source - Source of the turn's prompt.
   * @param signal - Aborts the checkout (turn cancelled, session stopping).
   * @returns Null when the turn may run; else why it may not, for an
   *   `agent.error` (the turn then ends without running the agent).
   */
  async begin(
    turnId: string,
    source: PromptSource | undefined,
    signal: AbortSignal,
  ): Promise<string | null> {
    this.active = null;
    if (source?.kind !== 'review_request') return null;
    if (this.deps.hasBranch()) {
      return 'A review turn runs only in a reviewer session; this session has a branch of its own.';
    }
    const dir = this.deps.gitDir();
    const repoUrl = this.deps.repoUrl();
    if (dir === null || repoUrl === null)
      return 'The workspace has no clone of the repository to review.';
    try {
      await checkoutReviewCommit(dir, source.headCommit, repoUrl, signal);
    } catch (error) {
      this.deps.log.warn('Review checkout failed', { error: errorMessage(error) });
      return `Could not check out the commit to review, ${source.headCommit}: ${errorMessage(error)}`;
    }
    this.active = {
      turnId,
      reviewId: source.reviewId,
      headCommit: source.headCommit,
      state: this.deps.submittedTurnIds.has(turnId) ? 'submitted' : 'open',
    };
    return null;
  }

  /**
   * Ends a turn: no submission is accepted for it any more.
   *
   * @param turnId - The turn.
   */
  end(turnId: string): void {
    if (this.active?.turnId === turnId) this.active = null;
  }

  /**
   * The `submit_review` command: checks the review and writes
   * `review.submitted`.
   *
   * @param document - The review, a JSON document as the agent wrote it.
   * @returns What the command prints, and its exit code: 0 submitted, 1
   *   refused, 2 an invalid review (the problems found are listed).
   */
  async submit(document: string): Promise<ToolResponse> {
    const refuse = (exitCode: number, message: string): ToolResponse => ({
      exitCode,
      stdout: '',
      stderr: `${message}\n`,
    });
    if (this.deps.hasBranch()) {
      return refuse(
        1,
        'A worker session does not submit reviews: submit_review is for reviewer sessions.',
      );
    }
    const active = this.active;
    if (active === null) {
      return refuse(
        1,
        'There is no review to submit now: submit_review works during the turn of a review request, in a reviewer session.',
      );
    }
    if (active.state === 'submitted') {
      return refuse(1, 'This review was already submitted; a review is submitted once.');
    }
    if (active.state === 'submitting') {
      return refuse(1, 'This review is being submitted by another call.');
    }
    active.state = 'submitting';
    let submitted = false;
    try {
      const parsed = parseReviewDocument(document);
      if (!parsed.ok) return refuse(TOOL_EXIT_USAGE, invalid(parsed.problems));
      const dir = this.deps.gitDir();
      const problems =
        dir === null
          ? ['The workspace has no clone of the repository to check the comments against.']
          : await checkCommentLocations(dir, active.headCommit, parsed.review.comments);
      if (problems.length > 0) return refuse(TOOL_EXIT_USAGE, invalid(problems));
      if (this.active !== active)
        return refuse(1, 'The review turn ended before the review was submitted.');
      const payload = parseEventPayload('review.submitted', {
        reviewId: active.reviewId,
        turnId: active.turnId,
        ...parsed.review,
      });
      // Measured as it is delivered (redacted): an event the server cannot
      // take would be resent forever, never acknowledged.
      const size = Buffer.byteLength(
        JSON.stringify(secrets.redactEventPayload('review.submitted', payload)),
      );
      if (size > this.deps.payloadBudget) {
        return refuse(
          TOOL_EXIT_USAGE,
          `The review is too large to record: ${String(size)} bytes once encoded, and the limit is ${String(this.deps.payloadBudget)}. Shorten the summary or the comments, or send fewer comments, and run submit_review again.`,
        );
      }
      const written = await this.deps.emit({ type: 'review.submitted', payload });
      if (!written) return refuse(1, 'The review could not be recorded.');
      submitted = true;
      const { verdict, comments } = parsed.review;
      return {
        exitCode: 0,
        stdout: `Review submitted: ${verdict === 'approved' ? 'approved' : 'changes requested'}, ${String(comments.length)} comment${comments.length === 1 ? '' : 's'}.\n`,
        stderr: '',
      };
    } finally {
      active.state = submitted ? 'submitted' : 'open';
    }
  }
}

/**
 * Formats the problems of an invalid review.
 *
 * @param problems - One line per problem.
 * @returns The message, which tells the agent to fix and submit again.
 */
function invalid(problems: string[]): string {
  return [
    'The review was not submitted. Fix these problems and run submit_review again (see submit_review --help):',
    ...problems.map((problem) => `- ${problem}`),
  ].join('\n');
}
