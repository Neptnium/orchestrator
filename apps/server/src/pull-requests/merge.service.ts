import { randomUUID } from 'node:crypto';
import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  type ApprovalsSource,
  type ChecksState,
  DEFAULT_PROJECT_MERGE_SETTINGS,
  type CreateMergeRequest,
  isTerminalSessionStatus,
  type Me,
  type MergeErrorCode,
  type MergeMethod,
  type MergeOptions,
  type MergePullRequestRequest,
  type MergeRequest,
  type MergeRequestDecision,
  type MergeResult,
  type ProjectMergeSettings,
  ProjectSettingsSchema,
  type PullRequestReview,
  decidingReviews,
  RUNNER_AUTH_HTTP_STATUS,
  type RunnerMergeInput,
  type RunnerMergeOutcome,
} from '@app/protocol';
import { sql } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import {
  type AuditActorInput,
  type AuditEntry,
  type AuditOrigin,
  userActor,
} from '../audit/audit-record.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import {
  GitHostError,
  GitHostMergeRefusal,
  type PullRequestDetails,
  type RepositoryRef,
} from '../git-host/git-host-provider.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { workerReviewRefusal } from '../organizations/review-policy.js';
import {
  projectMembership,
  requireSessionWriteAccess,
  sessionMembership,
  sessionVisibility,
  sessionWriteAccess,
} from '../organizations/resource-membership.js';
import { ReviewsService } from '../reviews/reviews.service.js';
import { checkRunnerGrant, type RunnerGrant } from '../sandboxes/runner-tokens.js';
import type { SourceControlProvider } from '../source-control/source-control-provider.js';
import { SourceControlRegistry } from '../source-control/source-control-registry.js';
import { effectiveAccess } from '../teams/effective-access.js';
import {
  type MergeRequestRow,
  MERGE_CLAIM_SECONDS,
  personName,
  readNotifications,
  reconcileMergeRequests,
  requestView,
  unclaimed,
} from './merge-requests.js';
import { checksOutcome, toReviews } from './pull-request-mapping.js';
import { mergeApprovalsFor } from '../organizations/policy-checks.js';
import { PullRequestsService } from './pull-requests.service.js';

type RequestRow = MergeRequestRow;

/** How long a merge may take on the git host, reads included. */
const MERGE_TIMEOUT_MS = 30_000;

/** Most people notified of one merge request. */
const MAX_NOTIFIED_APPROVERS = 50;

/** Merge requests shown in a session's timeline, newest kept. */
/**
 * A refused merge, merge request or decision, with the code the API answers.
 *
 * @remarks
 * The message is for people: it names the reason, never a credential.
 */
export class MergeFailure extends Error {
  /** Why; the HTTP status comes from `MERGE_ERROR_HTTP_STATUS`. */
  readonly code: MergeErrorCode;

  /**
   * Creates the failure.
   *
   * @param code - Why.
   * @param message - What to tell the person or the agent.
   */
  constructor(code: MergeErrorCode, message: string) {
    super(message);
    this.name = 'MergeFailure';
    this.code = code;
  }
}

/**
 * Decides whether a pull request the host just described can merge now.
 *
 * @remarks
 * Stricter than the host on purpose: the server merges only an open,
 * non-draft pull request that the host reports `clean` (mergeable, no rule
 * holding it), whose checks passed or that has none, at the head the caller
 * saw. `unstable` (a check failed or runs) is refused even when the host
 * would merge it.
 *
 * @param details - The pull request, read from the host now.
 * @param checks - Combined state of its checks, read now.
 * @param expectedHeadSha - The head the caller saw, or null for the current one.
 * @returns The refusal, or null when it can merge.
 */
export function mergeRefusal(
  details: Pick<PullRequestDetails, 'state' | 'draft' | 'head' | 'mergeability'>,
  checks: ChecksState,
  expectedHeadSha: string | null,
): MergeFailure | null {
  if (details.state === 'merged') {
    return new MergeFailure('not_mergeable', 'The pull request is already merged.');
  }
  if (details.state === 'closed') {
    return new MergeFailure('not_mergeable', 'The pull request is closed.');
  }
  if (
    expectedHeadSha !== null &&
    details.head.sha.toLowerCase() !== expectedHeadSha.toLowerCase()
  ) {
    return new MergeFailure(
      'head_moved',
      'New commits were pushed since this was checked. Review the latest head, then merge again.',
    );
  }
  const { mergeable, state } = details.mergeability;
  if (details.draft || state === 'draft') {
    return new MergeFailure('not_mergeable', 'The pull request is a draft.');
  }
  if (mergeable === false || state === 'conflicting') {
    return new MergeFailure('not_mergeable', 'The branch has conflicts with its base branch.');
  }
  if (checks === 'failing') return new MergeFailure('checks_not_passed', 'A check failed.');
  if (checks === 'pending')
    return new MergeFailure('checks_not_passed', 'Checks are still running.');
  if (mergeable === null || state === 'unknown') {
    return new MergeFailure(
      'not_mergeable',
      'The git host is still working out whether this pull request can merge. Try again in a moment.',
    );
  }
  switch (state) {
    case 'behind':
      return new MergeFailure(
        'not_mergeable',
        'The branch must be updated with its base branch first.',
      );
    case 'blocked':
      return new MergeFailure('not_mergeable', 'A rule of the repository blocks the merge.');
    case 'unstable':
      return new MergeFailure('checks_not_passed', 'A check failed or is still running.');
    default:
      return null;
  }
}

/**
 * Counts the distinct approvals of the head being merged, for the policy's
 * "approvals to merge".
 *
 * @remarks
 * - Each reviewer counts by their deciding review (`decidingReviews`): a
 *   later dismissal or request for changes replaces an approval.
 * - Only an approval that names this very commit counts.
 * - A host approval by the author of the last push, or by a bot account
 *   (the agent pushes through the GitHub App), never counts; their requests
 *   for changes still refuse the merge.
 * - Built-in review approvals of the head count once, whatever the number
 *   of runs or models: they are the product's one reviewer.
 * - A host approval that names no commit (GitLab) is reported as
 *   `unproven`, never counted.
 * - A host reviewer whose current state asks for changes but has no
 *   submission time (GitLab) counts as asking for changes.
 *
 * @param reviews - Host and built-in reviews.
 * @param headSha - The head being merged.
 * @param lastPusher - Login of the author of the head commit; null when
 *   unknown (GitLab, a commit no account is linked to, a failed read). Then no
 *   host approval can be shown to come from someone else, and none counts:
 *   only built-in approvals do (`authorUnknown`).
 * @returns The approvals counted, whether changes are requested, the
 *   approvals left out for naming no commit, and whether the author of the
 *   head was unknown.
 */
export function countHeadApprovals(
  reviews: readonly PullRequestReview[],
  headSha: string,
  lastPusher: string | null,
): { approvals: number; changesRequested: boolean; unproven: number; authorUnknown: boolean } {
  const head = headSha.toLowerCase();
  const pusher = lastPusher?.toLowerCase() ?? null;
  const excluded = (review: PullRequestReview): boolean => {
    if (review.source !== 'host') return false;
    // Unknown author: a host approval may be the pusher's own.
    if (pusher === null) return true;
    const author = review.author?.toLowerCase() ?? null;
    return author !== null && (author === pusher || author.endsWith('[bot]'));
  };
  // The veto reads every current decision; the exclusions only keep an
  // approval from counting.
  const changesRequested =
    reviews.some(
      (review) =>
        review.source === 'host' &&
        review.submittedAt === null &&
        review.state === 'changes_requested',
    ) || decidingReviews(reviews, headSha).some((review) => review.state === 'changes_requested');
  const considered = reviews.filter((review) => !excluded(review));
  const deciding = decidingReviews(considered, headSha);
  const approvedHead = deciding.filter(
    (review) => review.state === 'approved' && review.commitSha?.toLowerCase() === head,
  );
  const hosts = new Set(
    approvedHead
      .filter((review) => review.source === 'host')
      .map((review) => review.author?.toLowerCase() ?? `#${review.id}`),
  );
  const builtIn = approvedHead.some((review) => review.source === 'built_in') ? 1 : 0;
  // Before the author filter: an unknown author must not hide that the host
  // cannot attest which commit these approvals were for.
  const unproven = new Set(
    reviews
      .filter(
        (review) =>
          review.source === 'host' &&
          review.state === 'approved' &&
          review.commitSha === null &&
          !(review.author?.toLowerCase().endsWith('[bot]') ?? false),
      )
      .map((review) => review.author?.toLowerCase() ?? `#${review.id}`),
  ).size;
  return {
    approvals: hosts.size + builtIn,
    changesRequested,
    unproven,
    authorUnknown: pusher === null,
  };
}

/**
 * The refusal when the session follows another pull request than the one
 * the caller saw or the request names.
 *
 * @returns The failure.
 */
function pullRequestChanged(): MergeFailure {
  return new MergeFailure(
    'pull_request_changed',
    'The session now follows another pull request. Review it, then merge again.',
  );
}

/**
 * The refusal when a merge has fewer approvals than it needs.
 *
 * @param counted - The approvals the head has.
 * @param required - The approvals it needs.
 * @param policy - The policy's number and its layers.
 * @param revealTeams - Whether the caller may read the project, and so the
 *   names of the teams granted on it.
 * @returns `approvals_missing` when the policy asks for them, else
 *   `review_required` (the agent's "approved review" option).
 */
function approvalsShortfall(
  counted: { approvals: number; unproven: number; authorUnknown: boolean },
  required: number,
  policy: { required: number; sources: readonly ApprovalsSource[] },
  revealTeams: boolean,
): MergeFailure {
  const unproven =
    (counted.unproven > 0
      ? ' The git host does not say which commit some approvals were given for (GitLab), so they cannot count: ask for a built-in review of the latest head.'
      : '') +
    (counted.authorUnknown
      ? ' The author of the latest commit is unknown, so approvals on the git host cannot be shown to come from someone else and do not count; built-in reviews do.'
      : '');
  if (policy.required >= required) {
    const strictest = policy.sources.find(({ approvals }) => approvals === required);
    const by =
      strictest === undefined
        ? ''
        : strictest.scope === 'team'
          ? revealTeams && strictest.name !== null
            ? ` (set by the team ${strictest.name})`
            : ' (set by a team policy)'
          : ` (set by the ${strictest.scope})`;
    return new MergeFailure(
      'approvals_missing',
      `This merge needs ${String(required)} approval${required === 1 ? '' : 's'} of the latest commit${by}; it has ${String(counted.approvals)}.${unproven}`,
    );
  }
  if (counted.authorUnknown) {
    return new MergeFailure(
      'review_required',
      'The author of the latest commit is unknown, so approvals on the git host cannot be shown to come from someone else. The project requires an approved review of the latest head: ask for a built-in review of it.',
    );
  }
  return new MergeFailure(
    'review_required',
    counted.unproven > 0
      ? 'The git host does not say which commit its approvals were given for (GitLab), so they cannot show that the latest head was approved. The project requires an approved review of the latest head: ask for a built-in review of it.'
      : 'The project requires an approved review of the latest head before the agent merges.',
  );
}

/**
 * The display name of an account, as notifications show it.
 *
 * @param db - Connection or transaction.
 * @param userId - The account.
 * @returns Its display name, else the local part of its email; null when gone.
 */
async function nameOf(db: DbOrTx, userId: string): Promise<string | null> {
  const row = await db
    .selectFrom('users')
    .select(sql<string>`coalesce(display_name, split_part(email, '@', 1))`.as('name'))
    .where('id', '=', userId)
    .executeTakeFirst();
  return row?.name ?? null;
}

/**
 * Reads a git host failure as a {@link MergeFailure}.
 *
 * @param error - What the host call threw.
 * @returns The failure; an unexpected error is rethrown by the caller.
 */
export function mergeFailureOf(error: unknown): MergeFailure | null {
  if (error instanceof MergeFailure) return error;
  if (!(error instanceof GitHostError)) return null;
  const reason = error.message.replace(/^.*? answered \d{3}: /, '');
  if (error instanceof GitHostMergeRefusal) {
    switch (error.reason) {
      case 'head_moved':
        return new MergeFailure(
          'head_moved',
          'New commits were pushed since this was checked. Review the latest head, then merge again.',
        );
      case 'method_not_allowed':
        return new MergeFailure('method_not_allowed', reason);
      case 'forbidden':
        return new MergeFailure('host_forbidden', `The git host refused the merge: ${reason}`);
      case 'not_mergeable':
        return new MergeFailure('not_mergeable', `The git host refused the merge: ${reason}`);
    }
  }
  switch (error.kind) {
    case 'not_configured':
      return new MergeFailure('not_configured', 'No git host is configured on this server.');
    case 'not_found':
      return new MergeFailure(
        'not_configured',
        "The server's identity on the git host cannot see this repository.",
      );
    case 'forbidden':
      return new MergeFailure('host_forbidden', `The git host refused: ${reason}`);
    case 'validation':
      return new MergeFailure('not_mergeable', `The git host refused the merge: ${reason}`);
    case 'rate_limited':
    case 'unauthorized':
    case 'server':
    case 'transport':
    case 'timeout':
      return new MergeFailure(
        'host_unavailable',
        'The git host failed or did not answer. Try again.',
      );
  }
}

/** What a merge acts on: a session, its project's settings and its pull request. */
interface MergeTarget {
  sessionId: string;
  organizationId: string | null;
  projectId: string | null;
  repoUrl: string;
  settings: ProjectMergeSettings;
  number: number;
  /** Head and state of the stored copy (the last sync). */
  storedHeadSha: string | null;
  storedState: string | null;
  lastSeq: number;
}

/** What gates a merge: who asks, and what they need. */
interface MergeGate {
  method: MergeMethod;
  /** The head the caller saw; null takes the current one (the agent without one). */
  expectedHeadSha: string | null;
  /** Wait for a review that approved the head (the agent under `auto` with the option). */
  requireApprovedReview: boolean;
}

/**
 * Merges session pull requests from the product: the merge button, merge
 * requests and their decisions, and the agent's merge command under the
 * project's "Agent merges" setting (docs/protocol.md, "Merging a pull
 * request").
 *
 * @remarks
 * Every merge re-reads the pull request, its checks (and, when required,
 * its reviews) from the git host, then merges the head it checked, so the
 * host refuses one that moved meanwhile. Every merge and every refusal is
 * audited. Postgres keeps merge requests; nothing stays in memory.
 */
@Injectable()
export class MergeService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SourceControlRegistry) private readonly registry: SourceControlRegistry,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(PullRequestsService) private readonly pullRequests: PullRequestsService,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(ReviewsService) private readonly reviews: ReviewsService,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('merges');
  }

  /**
   * Says what the merge control offers the caller.
   *
   * @param user - Signed-in reader of the session.
   * @param sessionId - Session.
   * @returns Whether the caller can merge, the allowed methods and the default.
   * @throws NotFoundException when the session is not visible to the caller.
   * @throws MergeFailure `no_pull_request`, `not_configured`.
   */
  async options(user: Pick<Me, 'id'>, sessionId: string): Promise<MergeOptions> {
    const canMerge = await this.access(user.id, sessionId);
    const target = await this.target(this.db, sessionId);
    const policy = await this.approvalsPolicy(target);
    // Someone who cannot read the project (a share link visitor, a session-only
    // team grant) learns how many approvals, not which of its teams ask for them.
    const named = await this.readsProject(user.id, target.projectId);
    let methods: MergeMethod[] | null = null;
    let counted: {
      approvals: number;
      changesRequested: boolean;
      unproven: number;
      authorUnknown: boolean;
    } | null = null;
    try {
      await this.onHost(target, async ({ provider, repository, signal }) => {
        methods =
          provider.changeRequests === null
            ? null
            : await provider.changeRequests.readMergeMethods(repository, { signal });
        // Counted only when the policy asks for approvals: the head the stored copy shows.
        if (policy.required > 0 && target.storedHeadSha !== null) {
          counted = await this.countApprovals(
            provider,
            repository,
            target,
            target.storedHeadSha,
            signal,
          );
        }
      });
    } catch (error) {
      // The control still works with the project's default method.
      this.logger.warn('merge options not read from the git host', {
        sessionId,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    const approvals = counted as {
      approvals: number;
      changesRequested: boolean;
      unproven: number;
      authorUnknown: boolean;
    } | null;
    return {
      canMerge,
      methods,
      defaultMethod: target.settings.defaultMethod,
      approvals: {
        required: policy.required,
        current: approvals?.approvals ?? null,
        headSha: approvals === null ? null : target.storedHeadSha,
        unproven: approvals?.unproven ?? 0,
        authorUnknown: approvals?.authorUnknown ?? false,
        changesRequested: approvals?.changesRequested ?? false,
        sources: named
          ? policy.sources
          : policy.sources.map((source) =>
              source.scope === 'team' ? { ...source, name: null } : source,
            ),
      },
    };
  }

  /**
   * Merges a session's pull request for a person with write access.
   *
   * @param user - Signed-in person.
   * @param sessionId - Session.
   * @param input - Method and the head the person saw.
   * @param origin - Request audit context.
   * @returns The merge commit.
   * @throws NotFoundException when the session is not visible to the caller.
   * @throws MergeFailure with the refusal; `forbidden` for read-only access.
   */
  async merge(
    user: Me,
    sessionId: string,
    input: MergePullRequestRequest,
    origin: AuditOrigin,
  ): Promise<MergeResult> {
    const actor = userActor(user);
    const canMerge = await this.access(user.id, sessionId);
    const target = await this.target(this.db, sessionId);
    const audit = {
      actor,
      origin,
      target,
      via: 'button',
      method: input.method,
      revealTeams: await this.readsProject(user.id, target.projectId),
    } as const;
    if (!canMerge) {
      const failure = new MergeFailure(
        'forbidden',
        'Only people who can write in this session can merge. Request a merge instead.',
      );
      await this.auditMerge({ ...audit, failure, headSha: input.expectedHeadSha });
      throw failure;
    }
    if (input.pullRequestNumber !== target.number) {
      const failure = pullRequestChanged();
      await this.auditMerge({ ...audit, failure, headSha: input.expectedHeadSha });
      throw failure;
    }
    const merged = await this.mergeAudited(audit, {
      method: input.method,
      expectedHeadSha: input.expectedHeadSha,
      requireApprovedReview: false,
    });
    await this.settleAfterMerge(sessionId, target.number, merged.headSha, user.id);
    return { merged: true, sha: merged.sha };
  }

  /**
   * Records a person's merge request: a card in the timeline and a
   * notification for each person who can merge.
   *
   * @remarks
   * Checked against the stored copy, not the host: a reader asking does not
   * make the server call the host. Only a member who reads the session
   * through the project (not a share link visitor). One pending request per
   * session: asking again for the same head, whoever asks, returns it
   * without notifying anyone again.
   *
   * @param user - Signed-in reader of the session.
   * @param sessionId - Session.
   * @param input - Method, head the person saw, optional note.
   * @param origin - Request audit context.
   * @returns The card.
   * @throws NotFoundException when the session is not visible to the caller.
   * @throws MergeFailure `no_pull_request`, `not_mergeable`, `head_moved`.
   */
  async request(
    user: Me,
    sessionId: string,
    input: CreateMergeRequest,
    origin: AuditOrigin,
  ): Promise<MergeRequest> {
    await this.memberAccess(user.id, sessionId);
    const note = input.note === undefined || input.note === '' ? null : secrets.redact(input.note);
    const row = await this.createRequest({
      sessionId,
      origin: 'person',
      requesterId: user.id,
      runnerRequestId: null,
      method: input.method,
      expectedHeadSha: input.expectedHeadSha,
      pullRequestNumber: input.pullRequestNumber,
      note,
      actor: userActor(user),
      auditOrigin: origin,
    });
    return row;
  }

  /**
   * Approves (merges) or declines a pending merge request.
   *
   * @remarks
   * An approval merges the request's head with the chosen method. When the
   * head moved, the request expires. Any other refusal leaves it pending, so
   * the person can try again once checks pass or with another method.
   *
   * @param user - Signed-in person with write access.
   * @param sessionId - Session.
   * @param requestId - Request.
   * @param decision - Approve (optional method) or decline (reason).
   * @param origin - Request audit context.
   * @returns The request after the decision.
   * @throws NotFoundException when the session or the request is not found.
   * @throws HttpException 403 for read-only access.
   * @throws MergeFailure `request_closed` once decided; a merge refusal.
   */
  async decide(
    user: Me,
    sessionId: string,
    requestId: string,
    decision: MergeRequestDecision,
    origin: AuditOrigin,
  ): Promise<MergeRequest> {
    await requireSessionWriteAccess(this.db, sessionId, user.id);
    const row = await this.findRequest(this.db, sessionId, requestId);
    if (row.state !== 'pending') {
      throw new MergeFailure('request_closed', 'This merge request was already decided.');
    }
    const actor = userActor(user);
    if (decision.decision === 'decline') {
      const reason = secrets.redact(decision.reason);
      const notified: string[] = [];
      await this.db.transaction().execute(async (tx) => {
        const updated = await this.settle(
          tx,
          row,
          'declined',
          reason,
          user.id,
          undefined,
          notified,
        );
        if (!updated)
          throw new MergeFailure('request_closed', 'This merge request was already decided.');
        await this.audit.recordIn(tx, {
          action: 'pull_request.merge_decide',
          actor,
          origin,
          outcome: 'success',
          target: { kind: 'session', id: sessionId },
          metadata: { requestId, decision: 'decline', pullRequestNumber: row.pull_request_number },
        });
      });
      for (const userId of notified) this.notifications.signal(userId);
      this.signal(sessionId);
      return this.view(sessionId, requestId);
    }
    const target = await this.target(this.db, sessionId);
    const method = decision.method ?? row.method;
    // Claimed before the host write: a decline or an expiry waits for it.
    const claim = randomUUID();
    const claimed = await this.db
      .updateTable('pull_request_merge_requests')
      .set({ claim_id: claim, claimed_at: sql<Date>`clock_timestamp()` })
      .where('id', '=', row.id)
      .where('state', '=', 'pending')
      .where(unclaimed())
      .returning('id')
      .executeTakeFirst();
    if (claimed === undefined) {
      throw new MergeFailure(
        'request_closed',
        'This merge request is being merged or was already decided.',
      );
    }
    const expire = async (message: string): Promise<MergeRequest> => {
      await this.db.transaction().execute(async (tx) => {
        await this.settle(tx, row, 'expired', message, null, claim);
      });
      this.signal(sessionId);
      return this.view(sessionId, requestId);
    };
    // The request names one pull request: never merge another one the session follows now.
    if (row.pull_request_number !== target.number) return expire(pullRequestChanged().message);
    let merged: { sha: string | null; headSha: string };
    try {
      merged = await this.mergeAudited(
        {
          actor,
          origin,
          target,
          via: 'request',
          method,
          requestId,
          revealTeams: await this.readsProject(user.id, target.projectId),
        },
        { method, expectedHeadSha: row.head_sha, requireApprovedReview: false },
      );
    } catch (error) {
      if (error instanceof MergeFailure && error.code === 'head_moved')
        return expire(error.message);
      await this.db
        .updateTable('pull_request_merge_requests')
        .set({ claim_id: null, claimed_at: null })
        .where('id', '=', row.id)
        .where('claim_id', '=', claim)
        .execute();
      // An expiry the sync skipped while the claim held (a closed pull request
      // is not synced again) is applied now.
      if (await reconcileMergeRequests(this.db, sessionId)) this.signal(sessionId);
      throw error;
    }
    const notified: string[] = [];
    await this.db.transaction().execute(async (tx) => {
      await this.settle(tx, row, 'merged', null, user.id, claim, notified);
      await this.audit.recordIn(tx, {
        action: 'pull_request.merge_decide',
        actor,
        origin,
        outcome: 'success',
        target: { kind: 'session', id: sessionId },
        metadata: {
          requestId,
          decision: 'approve',
          method,
          pullRequestNumber: row.pull_request_number,
        },
      });
    });
    for (const userId of notified) this.notifications.signal(userId);
    await this.settleAfterMerge(sessionId, target.number, merged.headSha, user.id);
    return this.view(sessionId, requestId);
  }

  /**
   * Answers the agent's merge command under the project's "Agent merges"
   * setting: refused (`off`), a pending request (`ask`), or merged when the
   * pull request can merge (`auto`).
   *
   * @remarks
   * Every outcome is an answer, refusals included, so the tool can print it.
   * A retry with the same `id` under `ask` returns the same request.
   *
   * @param grant - Authenticated runner grant.
   * @param sessionId - The agent's session, in the runner's sandbox.
   * @param input - Idempotency key, optional method and head.
   * @param origin - Request audit context.
   * @returns The outcome.
   * @throws HttpException for a stale runner credential or a session of another sandbox.
   */
  async runnerMerge(
    grant: RunnerGrant,
    sessionId: string,
    input: RunnerMergeInput,
    origin: AuditOrigin,
  ): Promise<RunnerMergeOutcome> {
    const refusal = await checkRunnerGrant(this.db, grant, true);
    if (refusal !== null) {
      throw new HttpException(
        'Runner credential is no longer valid.',
        refusal === 'replaced' ? 401 : RUNNER_AUTH_HTTP_STATUS[refusal],
      );
    }
    const session = await this.db
      .selectFrom('sessions')
      .select(['id', 'status'])
      .where('id', '=', sessionId)
      .where('sandbox_id', '=', grant.sandboxId)
      .executeTakeFirst();
    if (session === undefined || isTerminalSessionStatus(session.status)) {
      throw new NotFoundException();
    }
    const actor: AuditActorInput = { kind: 'runner', sandboxId: grant.sandboxId, sessionId };
    const refused = (failure: MergeFailure): RunnerMergeOutcome => ({
      outcome: 'refused',
      message: failure.message,
      code: failure.code,
      requestId: null,
      sha: null,
    });
    let target: MergeTarget;
    try {
      target = await this.target(this.db, sessionId);
    } catch (error) {
      if (error instanceof MergeFailure) return refused(error);
      throw error;
    }
    const method = input.method ?? target.settings.defaultMethod;
    const expectedHeadSha = input.expectedHeadSha ?? null;
    // The agent's output reaches every reader of the session: no team names.
    const audit = { actor, origin, target, via: 'agent', method, revealTeams: false } as const;
    switch (target.settings.agentMerges) {
      case 'off': {
        const failure = new MergeFailure(
          'agent_merges_off',
          'This project does not let the agent merge. Ask a person to merge the pull request.',
        );
        await this.auditMerge({ ...audit, failure, headSha: expectedHeadSha });
        return refused(failure);
      }
      case 'ask': {
        try {
          const request = await this.createRequest({
            sessionId,
            origin: 'agent',
            requesterId: null,
            runnerRequestId: input.id,
            method,
            expectedHeadSha: expectedHeadSha ?? target.storedHeadSha ?? '',
            pullRequestNumber: target.number,
            note: null,
            actor,
            auditOrigin: origin,
          });
          return this.requestOutcome(request);
        } catch (error) {
          if (error instanceof MergeFailure) return refused(error);
          throw error;
        }
      }
      case 'auto':
        return this.autoMerge(sessionId, input.id, audit, {
          method,
          expectedHeadSha,
          requireApprovedReview: target.settings.requireApprovedReview,
        });
    }
  }

  /**
   * Merges for the agent under `auto`, once per idempotency key.
   *
   * @remarks
   * The key is recorded before the host is asked and marked merged after, so
   * a replay of a command whose answer was lost gets the same outcome instead
   * of "already merged", and a replay while the merge runs gets
   * `merge_in_progress`. A refused merge forgets the key: the next attempt is
   * judged anew. A key left running by a server that died expires after
   * {@link MERGE_CLAIM_SECONDS}.
   *
   * @param sessionId - The agent's session.
   * @param key - The command's idempotency key.
   * @param audit - Who merges (the runner), from where, and the target.
   * @param gate - Method, expected head and review requirement.
   * @returns The outcome.
   */
  private async autoMerge(
    sessionId: string,
    key: string,
    audit: {
      actor: AuditActorInput;
      origin: AuditOrigin;
      target: MergeTarget;
      via: 'agent';
      method: MergeMethod;
      revealTeams: boolean;
    },
    gate: MergeGate,
  ): Promise<RunnerMergeOutcome> {
    const merged = (sha: string | null): RunnerMergeOutcome => ({
      outcome: 'merged',
      message: 'The pull request was merged.',
      code: null,
      requestId: null,
      sha,
    });
    const refused = (failure: MergeFailure): RunnerMergeOutcome => ({
      outcome: 'refused',
      message: failure.message,
      code: failure.code,
      requestId: null,
      sha: null,
    });
    const inProgress = refused(
      new MergeFailure(
        'merge_in_progress',
        'A merge started by this command is still running. Run it again in a moment to see its outcome.',
      ),
    );
    const earlier = await this.db
      .selectFrom('pull_request_merge_request_keys')
      .select(['request_id', 'merged', 'merge_sha'])
      .select(
        sql<boolean>`created_at < clock_timestamp() - make_interval(secs => ${MERGE_CLAIM_SECONDS})`.as(
          'stale',
        ),
      )
      .where('session_id', '=', sessionId)
      .where('runner_request_id', '=', key)
      .executeTakeFirst();
    if (earlier !== undefined) {
      if (earlier.merged) return merged(earlier.merge_sha);
      if (earlier.request_id !== null) {
        return this.requestOutcome(await this.view(sessionId, earlier.request_id));
      }
      if (!earlier.stale) return inProgress;
      await this.forgetKey(sessionId, key);
    }
    const claimed = await this.db
      .insertInto('pull_request_merge_request_keys')
      .values({ session_id: sessionId, runner_request_id: key })
      .onConflict((conflict) => conflict.columns(['session_id', 'runner_request_id']).doNothing())
      .returning('runner_request_id')
      .executeTakeFirst();
    if (claimed === undefined) return inProgress;
    let result: { sha: string | null; headSha: string };
    try {
      result = await this.mergeAudited(audit, gate);
    } catch (error) {
      await this.forgetKey(sessionId, key);
      if (error instanceof MergeFailure) return refused(error);
      throw error;
    }
    await this.db
      .updateTable('pull_request_merge_request_keys')
      .set({ merged: true, merge_sha: result.sha })
      .where('session_id', '=', sessionId)
      .where('runner_request_id', '=', key)
      .execute();
    await this.settleAfterMerge(sessionId, audit.target.number, result.headSha, null);
    return merged(result.sha);
  }

  /**
   * Forgets an idempotency key whose auto merge did not happen.
   *
   * @param sessionId - Session.
   * @param key - The key.
   */
  private async forgetKey(sessionId: string, key: string): Promise<void> {
    await this.db
      .deleteFrom('pull_request_merge_request_keys')
      .where('session_id', '=', sessionId)
      .where('runner_request_id', '=', key)
      .where('merged', '=', false)
      .where('request_id', 'is', null)
      .execute();
  }

  /**
   * The agent's answer for a merge request it got.
   *
   * @param request - The request.
   * @returns The outcome: pending, merged, or refused with the request's state.
   */
  private requestOutcome(request: MergeRequest): RunnerMergeOutcome {
    const outcome =
      request.state === 'pending' ? 'pending' : request.state === 'merged' ? 'merged' : 'refused';
    return {
      outcome,
      message:
        outcome === 'pending'
          ? 'A merge request is waiting for a person to approve it. You do not need to wait for it.'
          : outcome === 'merged'
            ? 'The merge request was approved and the pull request merged.'
            : `The merge request is ${request.state}${request.message === null ? '' : `: ${request.message}`}`,
      code: null,
      requestId: request.id,
      sha: null,
    };
  }

  /**
   * Checks the pull request on the host and merges it, auditing the merge or
   * the refusal.
   *
   * @param audit - Who merges, from where, through which path, and the target.
   * @param gate - Method, expected head and whether an approved review is needed.
   * @returns The merge commit, when the host names it, and the head merged.
   * @throws MergeFailure with the refusal.
   */
  private async mergeAudited(
    audit: {
      actor: AuditActorInput;
      origin: AuditOrigin;
      target: MergeTarget;
      via: 'button' | 'request' | 'agent';
      method: MergeMethod;
      requestId?: string;
      /** Whether refusals may name the project's teams (the caller reads the project). */
      revealTeams: boolean;
    },
    gate: MergeGate,
  ): Promise<{ sha: string | null; headSha: string }> {
    let headSha = gate.expectedHeadSha;
    try {
      const merged = await this.onHost(audit.target, async ({ provider, repository, signal }) => {
        const ops = provider.changeRequests;
        if (ops === null) {
          throw new MergeFailure(
            'not_configured',
            'The source control connection of this repository cannot merge pull requests.',
          );
        }
        const details = await ops.getPullRequest(repository, audit.target.number, { signal });
        headSha = details.head.sha;
        const checks =
          provider.checks === null
            ? 'none'
            : checksStateOf(
                await provider.checks.listPullRequestChecks(repository, details, { signal }),
              );
        const refusal = mergeRefusal(details, checks, gate.expectedHeadSha);
        if (refusal !== null) throw refusal;
        // The policy's approvals to merge, and the agent's "approved review" option.
        const policy = await this.approvalsPolicy(audit.target);
        const required = Math.max(policy.required, gate.requireApprovedReview ? 1 : 0);
        if (required > 0) {
          const counted = await this.countApprovals(
            provider,
            repository,
            audit.target,
            details.head.sha,
            signal,
          );
          if (counted.changesRequested) {
            throw new MergeFailure(
              'review_required',
              'A review requested changes. Address them before merging.',
            );
          }
          if (counted.approvals < required) {
            throw approvalsShortfall(counted, required, policy, audit.revealTeams);
          }
        }
        if (audit.via === 'agent') {
          // The organization's review policy holds the agent as it holds its pull requests.
          const layers = await this.policies.layers(this.db, audit.target.organizationId);
          const policy = await workerReviewRefusal(
            layers,
            provider,
            repository,
            details.base.ref,
            signal,
          );
          if (policy !== null) throw new MergeFailure('review_required', policy);
        }
        const methods = await ops.readMergeMethods(repository, { signal });
        if (methods !== null && !methods.includes(gate.method)) {
          throw new MergeFailure(
            'method_not_allowed',
            `The repository does not allow the ${gate.method} merge method.`,
          );
        }
        return ops.mergePullRequest(
          repository,
          audit.target.number,
          { method: gate.method, expectedHeadSha: details.head.sha },
          { signal },
        );
      });
      await this.auditMerge({ ...audit, headSha, sha: merged.sha });
      this.logger.info('pull request merged', {
        sessionId: audit.target.sessionId,
        number: audit.target.number,
        via: audit.via,
        method: gate.method,
      });
      return { sha: merged.sha, headSha: headSha ?? '' };
    } catch (error) {
      const failure = mergeFailureOf(error);
      if (failure === null) throw error;
      await this.auditMerge({ ...audit, failure, headSha });
      throw failure;
    }
  }

  /**
   * Records a merge or its refusal.
   *
   * @param entry - Actor, origin, target, path, method, head and outcome.
   */
  private async auditMerge(entry: {
    actor: AuditActorInput;
    origin: AuditOrigin;
    target: MergeTarget;
    via: 'button' | 'request' | 'agent';
    method: MergeMethod;
    headSha: string | null;
    requestId?: string;
    sha?: string | null;
    failure?: MergeFailure;
  }): Promise<void> {
    const { failure } = entry;
    const record: AuditEntry = {
      action: 'pull_request.merge',
      actor: entry.actor,
      origin: entry.origin,
      outcome:
        failure === undefined
          ? 'success'
          : failure.code === 'host_unavailable'
            ? 'failure'
            : 'denied',
      organizationId: entry.target.organizationId,
      target: { kind: 'session', id: entry.target.sessionId },
      metadata: {
        via: entry.via,
        pullRequestNumber: entry.target.number,
        method: entry.method,
        headSha: entry.headSha,
        requestId: entry.requestId,
        mergeSha: entry.sha,
        code: failure?.code,
        message: failure?.message,
      },
    };
    await this.audit.record(record);
  }

  /**
   * Creates a pending merge request, or returns the same one asked again.
   *
   * @param input - Session, who asks, method, head, note and audit context.
   * @returns The card.
   * @throws MergeFailure `not_mergeable` or `head_moved`.
   */
  private async createRequest(input: {
    sessionId: string;
    origin: 'person' | 'agent';
    requesterId: string | null;
    runnerRequestId: string | null;
    method: MergeMethod;
    expectedHeadSha: string;
    pullRequestNumber: number;
    note: string | null;
    actor: AuditActorInput;
    auditOrigin: AuditOrigin;
  }): Promise<MergeRequest> {
    type Outcome = { id: string; recipients: string[] } | { refused: MergeFailure };
    const created = await this.db.transaction().execute(async (tx): Promise<Outcome> => {
      const target = await this.target(tx, input.sessionId, true);
      const key = input.runnerRequestId;
      if (key !== null) {
        const same = await tx
          .selectFrom('pull_request_merge_request_keys')
          .select('request_id')
          .where('session_id', '=', input.sessionId)
          .where('runner_request_id', '=', key)
          .executeTakeFirst();
        if (same?.request_id != null) return { id: same.request_id, recipients: [] };
        // A key left by an auto merge that did not happen: judged anew as a request.
        if (same !== undefined) {
          await tx
            .deleteFrom('pull_request_merge_request_keys')
            .where('session_id', '=', input.sessionId)
            .where('runner_request_id', '=', key)
            .execute();
        }
      }
      // Each agent key keeps the request it got, its own or one already pending.
      const answer = async (id: string, recipients: string[]): Promise<Outcome> => {
        if (key !== null) {
          await tx
            .insertInto('pull_request_merge_request_keys')
            .values({ session_id: input.sessionId, runner_request_id: key, request_id: id })
            .onConflict((conflict) =>
              conflict.columns(['session_id', 'runner_request_id']).doNothing(),
            )
            .execute();
        }
        return { id, recipients };
      };
      // Returned, not thrown, so the transaction commits the refusal's audit entry.
      const auditRefusal = async (failure: MergeFailure): Promise<Outcome> => {
        await this.audit.recordIn(tx, {
          action: 'pull_request.merge_request',
          actor: input.actor,
          origin: input.auditOrigin,
          outcome: 'denied',
          organizationId: target.organizationId,
          target: { kind: 'session', id: input.sessionId },
          metadata: {
            pullRequestNumber: target.number,
            code: failure.code,
            message: failure.message,
          },
        });
        return { refused: failure };
      };
      if (input.pullRequestNumber !== target.number) return auditRefusal(pullRequestChanged());
      if (target.storedState !== 'open' || target.storedHeadSha === null) {
        return auditRefusal(new MergeFailure('not_mergeable', 'The pull request is not open.'));
      }
      if (target.storedHeadSha.toLowerCase() !== input.expectedHeadSha.toLowerCase()) {
        return auditRefusal(
          new MergeFailure(
            'head_moved',
            'New commits were pushed since this was checked. Review the latest head, then ask again.',
          ),
        );
      }
      const pending = await tx
        .selectFrom('pull_request_merge_requests')
        .select(['id', 'session_id', 'head_sha', 'pull_request_number'])
        .where('session_id', '=', input.sessionId)
        .where('state', '=', 'pending')
        .executeTakeFirst();
      if (pending !== undefined) {
        // The same pull request and head: the request that waits answers;
        // nobody is notified again.
        if (
          pending.head_sha === target.storedHeadSha &&
          pending.pull_request_number === target.number
        ) {
          return answer(pending.id, []);
        }
        // Another pull request or an older head, which the sync has not expired
        // yet (unless an approval merges it now).
        const expired = await this.settle(
          tx,
          pending,
          'expired',
          'New commits were pushed after this request.',
          null,
        );
        if (!expired) {
          return auditRefusal(
            new MergeFailure(
              'merge_in_progress',
              "A merge of this session's pull request is running. Try again in a moment.",
            ),
          );
        }
      }
      const row = await tx
        .insertInto('pull_request_merge_requests')
        .values({
          session_id: input.sessionId,
          origin: input.origin,
          requester_id: input.requesterId,
          pull_request_number: target.number,
          head_sha: target.storedHeadSha,
          method: input.method,
          note: input.note,
          after_seq: target.lastSeq,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.recordIn(tx, {
        action: 'pull_request.merge_request',
        actor: input.actor,
        origin: input.auditOrigin,
        outcome: 'success',
        organizationId: target.organizationId,
        target: { kind: 'session', id: input.sessionId },
        metadata: {
          requestId: row.id,
          origin: input.origin,
          pullRequestNumber: target.number,
          method: input.method,
          headSha: target.storedHeadSha,
        },
      });
      const recipients = await this.approvers(tx, input.sessionId, input.requesterId);
      const requester =
        input.requesterId === null
          ? 'The agent'
          : ((
              await tx
                .selectFrom('users')
                .select(sql<string>`coalesce(display_name, split_part(email, '@', 1))`.as('name'))
                .where('id', '=', input.requesterId)
                .executeTakeFirst()
            )?.name ?? 'Someone');
      for (const recipientId of recipients) {
        await this.notifications.raise(
          {
            sessionId: input.sessionId,
            recipientId,
            dedupeKey: row.id,
            subject: { type: 'merge_requested', pullRequestNumber: target.number, requester },
          },
          tx,
        );
      }
      return answer(row.id, recipients);
    });
    if ('refused' in created) throw created.refused;
    for (const recipientId of created.recipients) this.notifications.signal(recipientId);
    this.signal(input.sessionId);
    return this.view(input.sessionId, created.id);
  }

  /**
   * People who can merge a session, the requester excepted, at most {@link MAX_NOTIFIED_APPROVERS}.
   *
   * @param tx - Transaction.
   * @param sessionId - Session.
   * @param except - The requester, or null for the agent.
   * @returns Their ids.
   */
  private async approvers(tx: Tx, sessionId: string, except: string | null): Promise<string[]> {
    const access = effectiveAccess(sql.ref('users.id'), { kind: 'session', alias: 'sessions' });
    let query = tx
      .selectFrom(['users', 'sessions'])
      .select('users.id')
      .where('sessions.id', '=', sessionId)
      .where(access.read)
      .where(access.write)
      .orderBy('users.id')
      .limit(MAX_NOTIFIED_APPROVERS);
    if (except !== null) query = query.where('users.id', '!=', except);
    return (await query.execute()).map(({ id }) => id);
  }

  /**
   * Marks the pending requests of a merged pull request: the one for this
   * pull request and head as merged, any other as expired.
   *
   * @param sessionId - Session.
   * @param number - The pull request merged.
   * @param headSha - The head merged.
   * @param deciderId - Who merged, or null for the agent.
   */
  private async settleAfterMerge(
    sessionId: string,
    number: number,
    headSha: string,
    deciderId: string | null,
  ): Promise<void> {
    const notified: string[] = [];
    await this.db.transaction().execute(async (tx) => {
      // The sync's lock order: the pull request row first, then the requests.
      await tx
        .selectFrom('pull_requests')
        .select('session_id')
        .where('session_id', '=', sessionId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      const pending = await tx
        .selectFrom('pull_request_merge_requests')
        .selectAll()
        .where('session_id', '=', sessionId)
        .where('state', '=', 'pending')
        .execute();
      for (const row of pending) {
        const same = row.pull_request_number === number && row.head_sha === headSha;
        await this.settle(
          tx,
          row,
          same ? 'merged' : 'expired',
          same
            ? null
            : row.pull_request_number === number
              ? 'The pull request was merged at another commit.'
              : 'The session now follows another pull request.',
          same ? deciderId : null,
          undefined,
          notified,
        );
      }
      await this.pullRequests.requestSync(tx, [sessionId]);
    });
    for (const userId of notified) this.notifications.signal(userId);
    this.signal(sessionId);
  }

  /**
   * Moves a pending request to its final state.
   *
   * @param tx - Transaction.
   * @param row - The request.
   * @param state - Its final state.
   * @param message - Reason or explanation, or null.
   * @param deciderId - Who decided, or null.
   * @param claim - The approval's claim, when it settles its own request;
   *   absent, a request an approval is merging now is left alone.
   * @param notified - Receives the person told of the decision (a person's
   *   request declined or merged), for the caller to signal after commit.
   * @returns False when it was no longer pending (or another approval merges it).
   */
  private async settle(
    tx: Tx,
    row: Pick<RequestRow, 'id' | 'session_id'>,
    state: 'merged' | 'declined' | 'expired' | 'failed',
    message: string | null,
    deciderId: string | null,
    claim?: string,
    notified?: string[],
  ): Promise<boolean> {
    const updated = await tx
      .updateTable('pull_request_merge_requests')
      .set({
        state,
        message,
        decider_id: deciderId,
        decided_at: sql<Date>`clock_timestamp()`,
        claim_id: null,
        claimed_at: null,
      })
      .where('id', '=', row.id)
      .where('state', '=', 'pending')
      .where((eb) => (claim === undefined ? unclaimed() : eb('claim_id', '=', claim)))
      .returning(['id', 'origin', 'requester_id', 'pull_request_number'])
      .executeTakeFirst();
    if (updated === undefined) return false;
    await readNotifications(tx, row.session_id, [row.id]);
    // The person who asked learns the decision; the agent reads it from its tool.
    if (
      (state === 'declined' || state === 'merged') &&
      updated.origin === 'person' &&
      updated.requester_id !== null
    ) {
      const decider = deciderId === null ? null : await nameOf(tx, deciderId);
      await this.notifications.raise(
        {
          sessionId: row.session_id,
          recipientId: updated.requester_id,
          dedupeKey: row.id,
          subject:
            state === 'declined'
              ? {
                  type: 'merge_request_declined',
                  pullRequestNumber: updated.pull_request_number,
                  decider: decider ?? 'Someone',
                  reason: message ?? '',
                }
              : {
                  type: 'merge_request_merged',
                  pullRequestNumber: updated.pull_request_number,
                  decider,
                },
        },
        tx,
      );
      notified?.push(updated.requester_id);
    }
    return true;
  }

  /**
   * Reads one request of a session.
   *
   * @param db - Connection or transaction.
   * @param sessionId - Session.
   * @param requestId - Request.
   * @returns The row.
   * @throws NotFoundException when the session has no such request.
   */
  private async findRequest(db: DbOrTx, sessionId: string, requestId: string): Promise<RequestRow> {
    const row = await db
      .selectFrom('pull_request_merge_requests')
      .selectAll()
      .where('id', '=', requestId)
      .where('session_id', '=', sessionId)
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException('Merge request not found');
    return row;
  }

  /**
   * Reads one request's card.
   *
   * @param sessionId - Session.
   * @param requestId - Request.
   * @returns The card.
   */
  private async view(sessionId: string, requestId: string): Promise<MergeRequest> {
    const row = await this.db
      .selectFrom('pull_request_merge_requests')
      .selectAll()
      .select([
        personName('pull_request_merge_requests.requester_id').as('requester_name'),
        personName('pull_request_merge_requests.decider_id').as('decider_name'),
      ])
      .where('id', '=', requestId)
      .where('session_id', '=', sessionId)
      .executeTakeFirstOrThrow();
    return requestView(row);
  }

  /**
   * Checks that the caller can read the session.
   *
   * @param userId - The caller.
   * @param sessionId - Session.
   * @returns Whether the caller can also write (merge).
   * @throws NotFoundException when the session is not visible to the caller.
   */
  private async access(userId: string, sessionId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('sessions')
      .select(sessionWriteAccess(userId).as('allowed'))
      .where('sessions.id', '=', sessionId)
      .where(sessionVisibility(userId))
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException('Session not found');
    return row.allowed;
  }

  /**
   * Tells whether the caller can read the session's project, and so the
   * teams granted on it.
   *
   * @param userId - The caller.
   * @param projectId - The project, or null for a session without one.
   * @returns True when readable, or when there is no project.
   */
  private async readsProject(userId: string, projectId: string | null): Promise<boolean> {
    if (projectId === null) return true;
    const row = await this.db
      .selectFrom('projects')
      .select('projects.id')
      .where('projects.id', '=', projectId)
      .where(projectMembership(userId))
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Checks that the caller reads the session as a member: through the
   * project, or as its owner or collaborator, never through a share link.
   *
   * @param userId - The caller.
   * @param sessionId - Session.
   * @throws NotFoundException otherwise, as for a session the caller cannot see.
   */
  private async memberAccess(userId: string, sessionId: string): Promise<void> {
    const row = await this.db
      .selectFrom('sessions')
      .select('sessions.id')
      .where('sessions.id', '=', sessionId)
      .where(sessionMembership(userId))
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException('Session not found');
  }

  /**
   * Reads what a merge acts on.
   *
   * @param db - Connection or transaction.
   * @param sessionId - Session.
   * @param lock - Lock the session row (creating a request).
   * @returns The target.
   * @throws MergeFailure `no_pull_request` or `not_configured`.
   */
  private async target(db: DbOrTx, sessionId: string, lock = false): Promise<MergeTarget> {
    let query = db
      .selectFrom('sessions')
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .leftJoin('pull_requests', 'pull_requests.session_id', 'sessions.id')
      .select([
        'sessions.id',
        'sessions.repo_url',
        'sessions.project_id',
        'sessions.last_seq',
        'projects.organization_id',
        'projects.settings',
        'pull_requests.number',
        'pull_requests.head_sha',
        'pull_requests.host_state',
      ])
      .where('sessions.id', '=', sessionId);
    if (lock) query = query.forNoKeyUpdate('sessions');
    const row = await query.executeTakeFirst();
    if (row === undefined) throw new NotFoundException('Session not found');
    if (row.number === null) {
      throw new MergeFailure('no_pull_request', 'This session has no pull request.');
    }
    if (row.repo_url === null) {
      throw new MergeFailure(
        'not_configured',
        "No source control connection serves this session's repository.",
      );
    }
    const settings =
      row.settings === null
        ? DEFAULT_PROJECT_MERGE_SETTINGS
        : ProjectSettingsSchema.parse(row.settings).merges;
    return {
      sessionId,
      organizationId: row.organization_id ?? null,
      projectId: row.project_id,
      repoUrl: row.repo_url,
      settings,
      number: row.number,
      storedHeadSha: row.head_sha ?? null,
      storedState: row.host_state ?? null,
      lastSeq: row.last_seq,
    };
  }

  /**
   * The "approvals to merge" of a session's project: the instance and
   * organization policies, the teams granted on the project, and the
   * project's own number (`mergeApprovalsFor`).
   *
   * @param target - What the merge acts on.
   * @returns The number and the layers that set one.
   */
  private async approvalsPolicy(
    target: MergeTarget,
  ): Promise<{ required: number; sources: ApprovalsSource[] }> {
    const layers = await this.policies.layers(this.db, target.organizationId);
    // The project's number as it is now, not as the merge first read it: an
    // editor may raise it while the merge waits on the host.
    const stored =
      target.projectId === null
        ? undefined
        : await this.db
            .selectFrom('projects')
            .select('settings')
            .where('id', '=', target.projectId)
            .executeTakeFirst();
    const now =
      stored === undefined
        ? 0
        : ProjectSettingsSchema.parse(stored.settings).merges.approvalsToMerge;
    // A project's 0 (the default) never tightens anything: not a source.
    return mergeApprovalsFor(this.db, layers, target.projectId, now > 0 ? now : null);
  }

  /**
   * Counts the distinct approvals of the head (`countHeadApprovals`): the
   * host's reviews and the built-in review runs, read now, without the
   * author of the head commit.
   *
   * @param provider - The serving connection.
   * @param repository - The repository on the host.
   * @param target - What the merge acts on.
   * @param headSha - The head being merged.
   * @param signal - Aborts the host calls.
   * @returns The count.
   */
  private async countApprovals(
    provider: SourceControlProvider,
    repository: RepositoryRef,
    target: MergeTarget,
    headSha: string,
    signal: AbortSignal,
  ): Promise<{
    approvals: number;
    changesRequested: boolean;
    unproven: number;
    authorUnknown: boolean;
  }> {
    const hostReviews =
      provider.reviews === null
        ? []
        : toReviews(await provider.reviews.listReviews(repository, target.number, { signal }));
    const commits =
      provider.changeRequests === null
        ? []
        : await provider.changeRequests.listPullRequestCommits(repository, target.number, {
            signal,
          });
    // The author of the exact head: the list (at most 250 commits on GitHub)
    // may stop before it, then the host is asked about that commit.
    const listed = commits.find((commit) => commit.sha.toLowerCase() === headSha.toLowerCase());
    let pusher = listed?.authorLogin ?? null;
    if (pusher === null && provider.changeRequests?.readCommitAuthor !== undefined) {
      try {
        pusher = await provider.changeRequests.readCommitAuthor(repository, headSha, { signal });
      } catch (error) {
        // Unknown author: no host approval counts (countHeadApprovals).
        this.logger.warn('head commit author not read', {
          sessionId: target.sessionId,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return countHeadApprovals(
      [
        ...hostReviews,
        // The runs themselves, not the copy the sync refreshes later.
        ...(await this.reviews.builtInReviews(this.db, target.sessionId, target.number)),
      ],
      headSha,
      pusher,
    );
  }

  /**
   * Runs an operation on the connection serving the session's repository.
   *
   * @param target - What the merge acts on.
   * @param run - The operation, given the provider, the repository and a deadline.
   * @returns What `run` returns.
   */
  private async onHost<T>(
    target: MergeTarget,
    run: (context: {
      provider: SourceControlProvider;
      repository: RepositoryRef;
      signal: AbortSignal;
    }) => Promise<T>,
  ): Promise<T> {
    const signal = AbortSignal.timeout(MERGE_TIMEOUT_MS);
    return this.registry.useRepository(
      target.repoUrl,
      target.organizationId,
      (serving) =>
        run({
          provider: serving.provider,
          repository: {
            owner: serving.canonical.owner,
            name: serving.canonical.name,
            id: serving.canonical.id,
          },
          signal,
        }),
      signal,
    );
  }

  private signal(sessionId: string): void {
    this.bus.publish('session.changed', { sessionId });
  }
}

/**
 * Combines the checks of a pull request as the stored copy does.
 *
 * @param checks - Check runs and statuses (or a pipeline's jobs) read now.
 * @returns The combined state.
 */
function checksStateOf(
  checks: Awaited<
    ReturnType<NonNullable<SourceControlProvider['checks']>['listPullRequestChecks']>
  >,
): ChecksState {
  return checksOutcome(checks.checkRuns, checks.status).state;
}
