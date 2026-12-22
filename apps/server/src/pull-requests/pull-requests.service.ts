import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { workerReviewRefusal } from '../organizations/review-policy.js';
import { requireSessionWriteAccess } from '../organizations/resource-membership.js';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  cutToLength,
  isTerminalSessionStatus,
  MAX_PULL_REQUEST_BODY_LENGTH,
  MAX_PULL_REQUEST_ERROR_MESSAGE_LENGTH,
  MAX_PULL_REQUEST_TITLE_LENGTH,
  type PullRequestDetail,
  type PullRequestErrorCode,
  type PullRequestLinkOrigin,
  PullRequestUrlSchema,
  RunnerCommandSchema,
} from '@app/protocol';
import { sql, type Updateable } from 'kysely';
import type { JobWithMetadata } from 'pg-boss';
import { AutomationEventsService } from '../automations/automation-events.service.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type { SessionRow } from '../db/schema.js';
import { EventLogService } from '../events/event-log.service.js';
import {
  GitHostError,
  type PullRequestDetails,
  type RepositoryRef,
} from '../git-host/git-host-provider.js';
import { type JobPayloads, JobsService } from '../jobs/jobs.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { CommandsService, type NewRunnerCommand } from '../sessions/commands.service.js';
import { ReviewsService } from '../reviews/reviews.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import type { SourceControlChangeRequestOperations } from '../source-control/source-control-provider.js';
import { SourceControlRegistry } from '../source-control/source-control-registry.js';
import { openedPullRequestDetail } from './pull-request-detail.js';
import { lookupPullRequestPreviews } from './pull-request-lookup.js';
import { PullRequestPreviewCache } from './pull-request-preview-cache.js';
import type { ProjectRow } from '../db/schema.js';

import type { ActionKey } from './pull-request-automation.js';
import {
  type HostSnapshot,
  mergeValidators,
  type PullRequestChange,
  pullRequestChanges,
  type PullRequestCopy,
  repositoryOf,
  toPullRequestCopy,
  toPullRequestDetail,
  UnusablePullRequestError,
} from './pull-request-mapping.js';
import type { PullRequestRow, PullRequestsTable } from './pull-request-tables.js';

/**
 * How long the server works on opening one pull request before it gives up
 * with `host_unavailable`, in milliseconds. Shorter than the 60 s an
 * agent's request waits for its answer (`PULL_REQUEST_REQUEST_TIMEOUT_MS`).
 */
export const PULL_REQUEST_OPEN_TIMEOUT_MS = 45_000;

/**
 * Most requests of one session's agent the server sends to the git host
 * within {@link PULL_REQUEST_REQUEST_WINDOW_MS}.
 *
 * @remarks
 * A sandbox writes `pull_request.requested` events, and each one makes the
 * server ask the git host. A worker asks once, and again after a refusal it
 * can fix (nothing pushed yet, nothing to merge): ten in ten minutes is far
 * above that, and bounds what a sandbox can make the server ask. A request
 * counts once, from the moment it is let through, whatever the host answers
 * and however often it is retried. The user's route has no such limit.
 */
export const PULL_REQUEST_REQUEST_LIMIT = 10;

/** Sliding window of {@link PULL_REQUEST_REQUEST_LIMIT}, in milliseconds. */
export const PULL_REQUEST_REQUEST_WINDOW_MS = 10 * 60 * 1000;

/** The two commands that answer an agent's request. */
const ANSWER_KINDS = ['session.link_pull_request', 'session.fail_pull_request'] as const;

/** What a pull request is opened with; the head and the base are never the caller's. */
export interface PullRequestInput {
  /** Title. */
  title: string;
  /** Description (Markdown); may be empty. */
  body: string;
  /** Opens it as a draft. */
  draft: boolean;
}

/**
 * A pull request that could not be opened: the code of the protocol and a
 * sentence for whoever asked (the user, or the agent through its tool).
 */
export class PullRequestFailure extends Error {
  /** Error code of the answer. */
  readonly code: PullRequestErrorCode;

  /**
   * Creates the failure.
   *
   * @param code - Error code of the answer.
   * @param message - Reason, cut to the protocol's limit. Never a credential:
   *   what comes from the git host was redacted by its client.
   */
  constructor(code: PullRequestErrorCode, message: string) {
    super(cutToLength(message, MAX_PULL_REQUEST_ERROR_MESSAGE_LENGTH));
    this.name = 'PullRequestFailure';
    this.code = code;
  }
}

/**
 * Maps a failure met while opening a pull request to the protocol's codes.
 *
 * @param error - What was thrown.
 * @param repository - `owner/name` of the repository, for the message.
 * @returns The failure to answer: a git host's `not_found` is a repository
 *   the server cannot see, `forbidden` a permission it lacks, `validation`
 *   a pull request the host refused (its reason is in the message), a rate
 *   limit says when to try again, and the host's other failures are
 *   `host_unavailable`; anything else is `internal`.
 */
export function pullRequestFailureOf(error: unknown, repository: string): PullRequestFailure {
  if (error instanceof PullRequestFailure) return error;
  if (!(error instanceof GitHostError)) {
    return new PullRequestFailure('internal', 'The server could not open the pull request');
  }
  // Without the method, the path and the status: the reason the host gave.
  const reason = error.message.replace(/^.*? answered \d{3}: /, '');
  switch (error.kind) {
    case 'not_configured':
      return new PullRequestFailure(
        'not_configured',
        'This server has no git host configured: it cannot open pull requests',
      );
    case 'not_found':
      return new PullRequestFailure(
        'repository_unavailable',
        `The server's identity on the git host cannot see ${repository}`,
      );
    case 'forbidden':
      return new PullRequestFailure('forbidden', `The git host refused: ${reason}`);
    case 'validation':
      return new PullRequestFailure('rejected', `The git host refused the pull request: ${reason}`);
    case 'rate_limited':
      return new PullRequestFailure(
        'rate_limited',
        error.retryAt === null
          ? "The git host's rate limit is reached; try again later"
          : `The git host's rate limit is reached; try again after ${error.retryAt.toISOString()}`,
      );
    case 'unauthorized':
    case 'server':
    case 'transport':
    case 'timeout':
      return new PullRequestFailure(
        'host_unavailable',
        'The git host failed or did not answer; try again',
      );
  }
}

/** A pull request of a session's branch, opened now or found open. */
interface Opened {
  /** False when the branch already had an open pull request. */
  created: boolean;
  /** Provider of the connection that served the repository, for example `github`. */
  host: string;
  /** Repository of the session, on the git host. */
  repository: RepositoryRef;
  /** The pull request, as the git host answered. */
  details: PullRequestDetails;
}

/**
 * Builds a notification occurrence key using GitHub's case-insensitive repository identity.
 *
 * @remarks
 * `pr_opened` uses it without a head. With a head, it is the key servers
 * gave `ci_failed` before {@link checksFailedNotificationKey}: a rename
 * changes it, so it is only checked for receipts those servers stored.
 *
 * @param host - Git host provider name.
 * @param repository - Repository on the host.
 * @param number - Pull request number.
 * @param headSha - Head commit for a check failure.
 * @returns Key for the pull request or its head.
 */
export function pullRequestNotificationKey(
  host: string,
  repository: RepositoryRef,
  number: number,
  headSha?: string,
): string {
  const pull = [host, repository.owner.toLowerCase(), repository.name.toLowerCase(), number];
  return JSON.stringify(headSha === undefined ? pull : [...pull, headSha]);
}

/**
 * Builds the `ci_failed` occurrence key: the host's own pull request and the head commit.
 *
 * @remarks
 * The host identifier survives renames and transfers of the repository,
 * which change the names that sessions store and read it under. Every
 * session of the owner therefore builds the same key for the same head.
 *
 * @param host - Git host provider name.
 * @param pullRequestId - The pull request's identifier on the host.
 * @param headSha - Head commit whose checks failed.
 * @returns Key for the failing head.
 */
export function checksFailedNotificationKey(
  host: string,
  pullRequestId: string,
  headSha: string,
): string {
  return JSON.stringify([host, 'pull_request', pullRequestId, headSha]);
}

/** A pull request to link to a session, read from the git host just before. */
export interface PullRequestLink {
  /** The session. */
  sessionId: string;
  /** Provider of the connection the pull request was read with, for example `github`. */
  host: string;
  /** The repository holding the pull request, as the git host names it. */
  repository: RepositoryRef;
  /** How it came to be linked. */
  origin: PullRequestLinkOrigin;
  /** The pull request, as the git host returned it (opened or read). */
  pull: PullRequestDetails;
  /**
   * The `session.link_pull_request` command the caller stored for it, or
   * null when it stored none. Recorded so the sync does not tell the runner
   * a second time.
   */
  commandId: string | null;
}

/** Session and current link, both locked for changing the link or opening receipt. */
interface LockedLink {
  projectId: string | null;
  before:
    | Pick<
        PullRequestRow,
        | 'host'
        | 'number'
        | 'state'
        | 'head_sha'
        | 'repo_owner'
        | 'repo_name'
        | 'link_origin'
        | 'linked_at'
      >
    | undefined;
}

/**
 * What other parts of the server read of a session's pull request, from the
 * stored copy: enough to decide about it without calling the git host.
 */
export type LinkedPullRequest = Pick<PullRequestDetail, 'state' | 'draft' | 'number' | 'title'> & {
  /** Its head commit. */
  headCommit: string;
};

/**
 * Reads the current linked pull request using the caller's database snapshot.
 * @param db - Connection or transaction, including one that just updated the link.
 * @param sessionId - Session id.
 * @returns The stored pull request, or null until one has been linked.
 */
export async function findLinkedPullRequest(
  db: DbOrTx,
  sessionId: string,
): Promise<LinkedPullRequest | null> {
  const row = await db
    .selectFrom('pull_requests')
    .select(['number', 'title', 'state', 'draft', 'head_sha'])
    .where('session_id', '=', sessionId)
    .executeTakeFirst();
  if (row === undefined || row.number === null || row.state === null || row.head_sha === null) {
    return null;
  }
  return {
    number: row.number,
    title: row.title ?? '',
    state: row.state,
    draft: row.draft ?? false,
    headCommit: row.head_sha,
  };
}

/**
 * Opens and links session pull requests, serves the stored detail, and
 * schedules synchronization with the git host.
 *
 * @remarks
 * Postgres holds everything: the row is written by the sync
 * (`PullRequestSyncService`) from what the git host says, and by
 * {@link PullRequestsService.link} when a request opens or finds a pull
 * request. Signals are published after the commit; they carry ids only.
 */
@Injectable()
export class PullRequestsService {
  private readonly logger: JsonLogger;
  private readonly previewCache = new PullRequestPreviewCache();

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SourceControlRegistry) private readonly registry: SourceControlRegistry,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(ReviewsService) private readonly reviews: ReviewsService,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(EventLogService) private readonly eventLog: EventLogService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(AutomationEventsService) private readonly automationEvents: AutomationEventsService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('pull-requests');
  }

  /**
   * Looks up chat previews after the controller authorizes the project.
   * @param project - Readable project from the database.
   * @param urls - The requested links.
   * @returns A preview or null per link, in request order.
   */
  lookupPreviews(project: ProjectRow, urls: string[]) {
    return lookupPullRequestPreviews(this.db, this.registry, this.previewCache, project, urls);
  }

  /**
   * Tells whether a connection serves a session's repository, for the
   * answer of a session without a stored pull request (`not_configured`).
   *
   * @param sessionId - Session id.
   * @returns `served` when a source control connection is on its
   *   repository's host, `not_served` when none is, `no_connection` when the
   *   server has no connection at all.
   */
  async servesSession(sessionId: string): Promise<'served' | 'not_served' | 'no_connection'> {
    if (!(await this.registry.hasConnections())) return 'no_connection';
    const session = await this.db
      .selectFrom('sessions')
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .select(['sessions.repo_url', 'projects.organization_id'])
      .where('sessions.id', '=', sessionId)
      .executeTakeFirst();
    if (session?.repo_url == null) return 'not_served';
    return (await this.registry.forRepository(session.repo_url, session.organization_id)).length > 0
      ? 'served'
      : 'not_served';
  }

  /**
   * Reads the pull request of a session, without an ownership check
   * (internal: the caller checked that the user owns the session).
   *
   * @param sessionId - Session id.
   * @returns The `PullRequestDetail`, or null when the session has none.
   */
  async detail(sessionId: string): Promise<PullRequestDetail | null> {
    const row = await this.db
      .selectFrom('pull_requests')
      .selectAll()
      .where('session_id', '=', sessionId)
      .executeTakeFirst();
    return row === undefined ? null : toPullRequestDetail(row);
  }

  /**
   * Reads what is linked to a session, from the stored copy: its number,
   * title, state, draft flag and head commit.
   *
   * @remarks
   * For the parts of the server that decide about a pull request (a review
   * of its head commit) inside their own transaction, or inside the sync's:
   * with the sync's transaction it sees the copy the sync just stored.
   *
   * @param db - Connection or transaction.
   * @param sessionId - Session id.
   * @returns The pull request, or null when none is linked.
   */
  find(db: DbOrTx, sessionId: string): Promise<LinkedPullRequest | null> {
    return findLinkedPullRequest(db, sessionId);
  }

  /**
   * Takes the creation lock before locking the worker or its pull request. A
   * linked or updated pull request may create a reviewer in this transaction.
   * @param tx - Open transaction before any session locks are acquired.
   * @returns Resolves when the transaction holds the creation lock.
   */
  lockChanges(tx: Tx): Promise<void> {
    return this.sessions.lockCreation(tx);
  }

  /**
   * Tells the rest of the server what happened to a session's pull request:
   * it was linked, marked ready, got a new head commit, was closed or
   * merged ({@link pullRequestChanges}).
   *
   * @remarks
   * The one place every such change goes through, called inside the
   * transaction that stores the new copy and after it is written, so a
   * listener reads the pull request as it is now
   * ({@link PullRequestsService.find}). The caller already holds the
   * session-creation lock, as applying changes can start a reviewer.
   *
   * @param tx - The transaction that wrote the pull request.
   * @param sessionId - Session whose pull request changed.
   * @param number - Number of the pull request.
   * @param changes - What happened; nothing is done for an empty list.
   * @returns What to run once the transaction committed.
   */
  async announce(
    tx: Tx,
    sessionId: string,
    number: number,
    changes: readonly PullRequestChange[],
  ): Promise<(() => void)[]> {
    if (changes.length === 0) return [];
    const callbacks = [
      () => {
        this.logger.info('pull request changed', { sessionId, number, changes });
      },
    ];
    for (const change of changes) {
      const callback = await this.reviews.applyPullRequestChange(tx, sessionId, change);
      if (callback !== undefined) callbacks.push(callback);
    }
    return callbacks;
  }

  /**
   * Links a pull request to a session, in the caller's transaction, from the
   * answer the git host just gave (a pull request it opened, or found).
   *
   * @remarks
   * The session's summary and detail show it at once; checks, reviews and
   * commits follow with the sync, which is asked to run now. A session
   * already linked to another pull request is linked to this one instead.
   * Callers that already lock the session must call {@link lockChanges} first
   * so sync, linking and review requests acquire locks in the same order.
   *
   * @param tx - Open transaction.
   * @param link - Session, repository, origin, pull request and the command stored.
   * @returns What to run once the transaction committed: it publishes the
   *   signals of the change. Links with host data outside the DTO's limits
   *   are retained and scheduled for a fresh read.
   */
  async link(tx: Tx, link: PullRequestLink): Promise<() => void> {
    return this.storeLink(tx, link, await this.lockLink(tx, link.sessionId));
  }

  private async lockLink(tx: Tx, sessionId: string): Promise<LockedLink> {
    await this.lockChanges(tx);
    const session = await tx
      .selectFrom('sessions')
      .select('project_id')
      .where('id', '=', sessionId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const before = await tx
      .selectFrom('pull_requests')
      .select([
        'host',
        'number',
        'state',
        'head_sha',
        'repo_owner',
        'repo_name',
        'link_origin',
        'linked_at',
      ])
      .where('session_id', '=', sessionId)
      .forUpdate()
      .executeTakeFirst();
    return { projectId: session.project_id, before };
  }

  private async storeLink(
    tx: Tx,
    link: PullRequestLink,
    { projectId, before }: LockedLink,
  ): Promise<() => void> {
    let announced: (() => void)[] = [];
    const same =
      before !== undefined && this.sameLink(before, link.host, link.repository, link.pull.number);
    if (same && before.state !== null) {
      // The opening request has no check, commit or review lists. Keep the
      // complete snapshot while a fresh reading of it is scheduled.
      await this.requestSync(tx, [link.sessionId]);
    } else {
      const snapshot: HostSnapshot = {
        pull: link.pull,
        commits: [],
        checkRuns: [],
        status: null,
        reviews: [],
        comments: null,
        validators: {},
      };
      let copy: PullRequestCopy | null = null;
      try {
        copy = toPullRequestCopy(snapshot);
      } catch (error) {
        // Keep the link and opening receipt even when the host data cannot
        // be shown. A later sync can fill in the snapshot.
        if (!(error instanceof UnusablePullRequestError)) throw error;
      }
      const now = await databaseNow(tx);
      const origin = same ? (before.link_origin ?? link.origin) : link.origin;
      const columns = {
        ...(copy === null
          ? {
              number: link.pull.number,
              url: link.pull.url,
              head_ref: link.pull.head.ref,
              base_ref: link.pull.base.ref,
              link_origin: origin,
              state: null,
              host_state: null,
              head_sha: null,
              etags: '{}',
              synced_at: null,
              review_change_pending: true,
            }
          : linkColumns(link.pull.number, origin, copy, now)),
        host: link.host,
        linked_at: same ? (before.linked_at ?? now) : now,
        // Another pull request: its CI is compared with nothing stored.
        ...(same ? {} : { checks_pending: null, ci_occurrence: null }),
        repo_owner: link.repository.owner,
        repo_name: link.repository.name,
        repository_checked_at: now,
        // The host just answered: no limit of it is running.
        not_before: null,
        next_sync_at: now,
        sync_requested_at: now,
      };
      await tx
        .insertInto('pull_requests')
        .values({ session_id: link.sessionId, ...columns })
        .onConflict((conflict) => conflict.column('session_id').doUpdateSet(columns))
        .execute();
      if (copy !== null) {
        const changes = pullRequestChanges(
          before?.state == null ? { number: null, state: null, head_sha: null } : before,
          link.pull.number,
          copy,
        );
        announced = await this.announce(tx, link.sessionId, link.pull.number, changes);
        // The opening answer has no checks or reviews: only the events of the
        // link itself (opened, ready for review, merged) can show here.
        await this.automationEvents.recordPullRequest(tx, {
          sessionId: link.sessionId,
          provider: link.host,
          repository: link.repository,
          before: {
            number: before?.state == null ? null : before.number,
            state: before?.state ?? null,
            head_sha: before?.state == null ? null : before.head_sha,
            checks_state: null,
            checks: [],
            checks_pending: null,
            ci_occurrence: null,
            reviews: [],
          },
          after: {
            number: link.pull.number,
            state: copy.state,
            head_sha: copy.head_sha,
            checks_state: copy.checks_state,
            checksPending: null,
            checksKey: null,
            updatedAt: copy.host_updated_at.toISOString(),
            reviews: [],
          },
          pull: {
            url: copy.url,
            title: copy.title,
            headRef: copy.head_ref,
            baseRef: copy.base_ref,
          },
          failingChecks: [],
        });
      }
    }
    if (link.commandId !== null) {
      // A receipt exists, but its delivery is owned by the opening flow.
      await recordActions(
        tx,
        link.sessionId,
        [{ kind: 'link', key: String(link.pull.number) }],
        null,
        true,
      );
    }
    return () => {
      this.notifyChanged(link.sessionId, projectId);
      for (const run of announced) run();
    };
  }

  /**
   * Asks for an immediate sync of sessions' pull requests: the git host
   * announced a change, or something else the copy depends on moved.
   *
   * @remarks
   * The request is always recorded (`sync_requested_at`), and the row is due
   * now, unless the git host set a deadline (its rate limit, `not_before`):
   * then it is due at that deadline, not before. After a restart the row is
   * the only thing that remembers the deadline.
   *
   * @param db - Connection or transaction.
   * @param sessionIds - Sessions; those the sync does not follow are ignored.
   */
  async requestSync(db: DbOrTx, sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length === 0) return;
    await db
      .updateTable('pull_requests')
      .set({
        next_sync_at: sql<Date>`greatest(now(), coalesce(not_before, now()))`,
        sync_requested_at: sql<Date>`clock_timestamp()`,
      })
      .where('session_id', 'in', sessionIds)
      .where('repo_owner', 'is not', null)
      .execute();
  }

  /**
   * Publishes the signals that tell readers a session's pull request
   * changed: the session stream (status and `pull-request` frames) and the
   * project stream (the board's cards).
   *
   * @param sessionId - Session whose pull request changed.
   * @param projectId - Its project, or null for a project-less session.
   */
  notifyChanged(sessionId: string, projectId: string | null): void {
    this.bus.publish('session.changed', { sessionId });
    this.bus.publish('pull_request.changed', { sessionId });
    this.bus.publish('project.changed', { projectId });
  }

  /** Registers the handler of the agents' pull request requests. */
  async start(): Promise<void> {
    await this.jobs.work('pull_request.open', (data, job) => this.answerRequest(data, job));
  }

  /**
   * Opens the pull request of one of the user's sessions, or links the one
   * its branch already has. Also works for a session that ended.
   *
   * @param actor - Owner of the session.
   * @param sessionId - Session id.
   * @param input - Title, description and draft flag.
   * @returns The pull request, and whether this call opened it.
   * @throws NotFoundException when the session is absent or owned by someone else.
   * @throws PullRequestFailure with the code to answer.
   */
  async openForUser(
    actor: { id: string },
    sessionId: string,
    input: PullRequestInput,
  ): Promise<{ created: boolean; pullRequest: PullRequestDetail }> {
    await requireSessionWriteAccess(this.db, sessionId, actor.id);
    const session = await this.db
      .selectFrom('sessions')
      .selectAll()
      .where('id', '=', sessionId)
      .executeTakeFirst();
    if (session === undefined) throw new NotFoundException('Session not found');
    let opened: Opened;
    try {
      opened = await this.open(session, input);
    } catch (error) {
      const failure = this.failureOf(error, session);
      this.logger.warn('pull request not opened', {
        sessionId,
        origin: 'user',
        code: failure.code,
        reason: failure.message,
      });
      throw failure;
    }
    await this.linkOpened(session, opened, opened.created ? 'user' : 'detected', null);
    const pullRequest = openedPullRequestDetail({
      host: opened.host,
      repository: opened.repository,
      details: opened.details,
      readAt: new Date(),
    });
    if (pullRequest === null) {
      throw new PullRequestFailure(
        'host_unavailable',
        `Pull request #${opened.details.number.toString()} is linked, but the git host described it in a way this server cannot show`,
      );
    }
    return { created: opened.created, pullRequest };
  }

  /**
   * Job handler: answers an agent's `pull_request.requested`, once.
   *
   * @remarks
   * The request is read from the stored event (already redacted). A request
   * that has its answer is left alone, so a second run of the job changes
   * nothing. While the git host fails, the job is retried; its last attempt
   * answers the failure.
   *
   * A sandbox writes these events, so two things bound what they cost. A
   * request is handled only for a live session whose runner announced
   * `pull_requests`: any other is dropped before the git host is asked (the
   * user's route still opens the pull request of such a session). And at
   * most {@link PULL_REQUEST_REQUEST_LIMIT} requests of a session are sent
   * to the git host in {@link PULL_REQUEST_REQUEST_WINDOW_MS}: the next
   * ones are answered `rate_limited` without asking it. A request takes its
   * place in that quota before the host is asked and keeps it over the
   * job's retries (`session_pull_request_admissions`).
   *
   * @param data - Session and seq of the event.
   * @param job - Claimed pg-boss attempt.
   * @throws Error to let pg-boss retry, while retries remain.
   */
  async answerRequest(
    data: JobPayloads['pull_request.open'],
    job: JobWithMetadata<unknown>,
  ): Promise<void> {
    const event = await this.eventLog.getEvent(data.sessionId, data.seq);
    if (event?.type !== 'pull_request.requested') return;
    const { requestId, title, body, draft } = event.payload;
    if (await this.answered(data.sessionId, requestId)) return;
    const session = await this.db
      .selectFrom('sessions')
      .selectAll()
      .where('id', '=', data.sessionId)
      .executeTakeFirst();
    if (session === undefined) return;
    const admitted = await this.admit(session.id, requestId, data.seq);
    if (admitted !== true) {
      this.logger.warn('pull request request not handled', {
        sessionId: session.id,
        requestId,
        reason:
          admitted === false ? 'no eligible runner or duplicate request event' : admitted.code,
      });
      if (admitted !== false) await this.fail(session, requestId, admitted);
      return;
    }
    let opened: Opened;
    try {
      opened = await this.open(session, { title, body, draft });
    } catch (error) {
      const failure = this.failureOf(error, session);
      const retried =
        (failure.code === 'host_unavailable' || failure.code === 'internal') &&
        job.retryCount < job.retryLimit;
      this.logger.warn('pull request not opened', {
        sessionId: session.id,
        origin: 'agent',
        requestId,
        code: failure.code,
        reason: failure.message,
        attempt: job.retryCount,
        retried,
      });
      if (retried) throw failure;
      await this.fail(session, requestId, failure);
      return;
    }
    await this.linkOpened(session, opened, opened.created ? 'agent' : 'detected', requestId);
  }

  /**
   * Finds the open pull request of the session's branch, or opens one.
   *
   * @param session - The session row.
   * @param input - Title, description and draft flag.
   * @returns The pull request and whether this call opened it.
   * @throws PullRequestFailure or GitHostError; see {@link pullRequestFailureOf}.
   */
  private async open(session: SessionRow, input: PullRequestInput): Promise<Opened> {
    if (session.role !== 'worker') {
      throw new PullRequestFailure('forbidden', 'Only a worker session opens a pull request');
    }
    const project =
      session.project_id === null
        ? undefined
        : await this.db
            .selectFrom('projects')
            .select(['default_branch', 'organization_id'])
            .where('id', '=', session.project_id)
            .executeTakeFirst();
    if (session.branch === null || project === undefined) {
      throw new PullRequestFailure(
        'no_branch',
        'This session has no branch: only a worker of a project has one',
      );
    }
    if (session.repo_url === null) {
      throw new PullRequestFailure(
        'not_configured',
        "No source control connection serves this session's repository",
      );
    }
    const head = session.branch;
    const base = project.default_branch;
    const signal = AbortSignal.timeout(PULL_REQUEST_OPEN_TIMEOUT_MS);
    // Only through a connection on the repository's own host, as for
    // credentials; the next one only when the first is not installed there.
    return this.registry.useRepository(
      session.repo_url,
      project.organization_id,
      async (serving): Promise<Opened> => {
        const { changeRequests, branches } = serving.provider;
        if (changeRequests === null || branches === null) {
          throw new PullRequestFailure(
            'not_configured',
            'The source control connection of this repository cannot open pull requests',
          );
        }
        const host = serving.provider.provider;
        const repository = {
          owner: serving.canonical.owner,
          name: serving.canonical.name,
          id: serving.canonical.id,
        };
        const layers = await this.policies.layers(this.db, project.organization_id);
        const refusal = await workerReviewRefusal(
          layers,
          serving.provider,
          repository,
          base,
          signal,
        );
        if (refusal !== null) throw new PullRequestFailure('forbidden', refusal);
        const existing = await this.findOpen(changeRequests, repository, head, base, signal);
        if (existing !== null) return { created: false, host, repository, details: existing };
        if ((await branches.getBranch(repository, head, { signal })) === null) {
          throw new PullRequestFailure(
            'no_branch',
            `Branch ${head} is not on the git host yet: push it, then ask again`,
          );
        }
        // What leaves for the git host is redacted here, whatever redacted it
        // before: a stored event is, but one stored by an older server, or the
        // user's own text, may still quote a credential.
        const title = cutToLength(secrets.redact(input.title), MAX_PULL_REQUEST_TITLE_LENGTH);
        const body = cutToLength(secrets.redact(input.body), MAX_PULL_REQUEST_BODY_LENGTH);
        try {
          const details = await changeRequests.createPullRequest(
            repository,
            {
              title,
              head,
              base,
              body: body === '' ? undefined : body,
              draft: input.draft,
            },
            { signal },
          );
          return { created: true, host, repository, details };
        } catch (error) {
          if (!(error instanceof GitHostError) || error.kind !== 'validation') throw error;
          // Refused: perhaps because another request opened it a moment ago.
          const raced = await this.findOpen(changeRequests, repository, head, base, signal);
          if (raced === null) throw error;
          return { created: false, host, repository, details: raced };
        }
      },
      signal,
    );
  }

  /**
   * Reads an open pull request whose head belongs to the session repository.
   *
   * @param changeRequests - The change request operations of the serving connection.
   * @param repository - The repository.
   * @param head - The session's branch.
   * @param base - The project's default branch.
   * @param signal - Aborts the calls.
   * @returns The one that targets `base`, else the newest; null without any.
   */
  private async findOpen(
    changeRequests: SourceControlChangeRequestOperations,
    repository: RepositoryRef,
    head: string,
    base: string,
    signal: AbortSignal,
  ): Promise<PullRequestDetails | null> {
    const pulls = await changeRequests.findPullRequestsByHead(
      repository,
      { branch: head, state: 'open' },
      { signal },
    );
    const owner = repository.owner.toLowerCase();
    const name = repository.name.toLowerCase();
    const sameRepository = pulls.filter((candidate) => {
      const source = candidate.head.repository;
      return (
        source !== null &&
        source.owner.toLowerCase() === owner &&
        source.name.toLowerCase() === name
      );
    });
    const pull =
      sameRepository.find((candidate) => candidate.base.ref === base) ?? sameRepository[0];
    if (pull === undefined) return null;
    return changeRequests.getPullRequest(repository, pull.number, { signal });
  }

  /**
   * Stores the link between a session and its pull request and, for a live
   * session whose runner takes it, the command that makes the runner write
   * `pull_request.linked`.
   *
   * @param session - The session.
   * @param opened - The pull request.
   * @param origin - How it came to be linked.
   * @param requestId - The agent's request this answers, or null for the user.
   */
  private async linkOpened(
    session: SessionRow,
    opened: Opened,
    origin: PullRequestLinkOrigin,
    requestId: string | null,
  ): Promise<void> {
    const { details, repository, host } = opened;
    const outcome = await this.db.transaction().execute(async (tx) => {
      const current = await this.lockLink(tx, session.id);
      const { before } = current;
      const same = before !== undefined && this.sameLink(before, host, repository, details.number);
      // An agent's request always gets its answer. The user's shows in the
      // timeline when the link is new: asking twice does not write it twice.
      const target = requestId === null && same ? null : await this.runnerOf(tx, session.id);
      const command = {
        kind: 'session.link_pull_request',
        sessionId: session.id,
        requestId,
        origin,
        number: details.number,
        title: cutToLength(details.title, MAX_PULL_REQUEST_TITLE_LENGTH),
        draft: details.draft,
        headRef: details.head.ref,
        baseRef: details.base.ref,
        // Printed by the agent's command; an older runner ignores it.
        ...(PullRequestUrlSchema.safeParse(details.url).success ? { url: details.url } : {}),
      } satisfies NewRunnerCommand;
      const stored =
        target === null || !this.deliverable(command)
          ? null
          : requestId === null
            ? await this.commands.enqueue(tx, target, command)
            : await this.commands.enqueueAnswer(tx, target, { ...command, requestId });

      const publishSnapshot = await this.storeLink(
        tx,
        {
          sessionId: session.id,
          host,
          repository,
          origin,
          pull: details,
          commandId: stored?.commandId ?? null,
        },
        current,
      );
      const url = PullRequestUrlSchema.safeParse(details.url);
      const notification = opened.created
        ? await this.notifications.raise(
            {
              sessionId: session.id,
              dedupeKey: pullRequestNotificationKey(host, repository, details.number),
              subject: {
                type: 'pr_opened',
                pullRequestNumber: details.number,
                baseRef: details.base.ref,
              },
              ...(url.success && { pullRequest: { number: details.number, url: url.data } }),
            },
            tx,
          )
        : null;
      return { sandboxId: stored === null ? null : target, publishSnapshot, notification };
    });
    if (outcome.sandboxId !== null) this.commands.notify(outcome.sandboxId);
    outcome.publishSnapshot();
    if (outcome.notification !== null) this.notifications.signal(session.owner_id);
    this.logger.info('pull request linked', {
      sessionId: session.id,
      repository: `${repository.owner}/${repository.name}`,
      number: details.number,
      origin,
      requestId,
      opened: opened.created,
      answered: outcome.sandboxId !== null,
    });
  }

  private sameLink(
    row: Pick<PullRequestRow, 'host' | 'repo_owner' | 'repo_name' | 'number'>,
    host: string,
    repository: RepositoryRef,
    number: number,
  ): boolean {
    return (
      row.host === host &&
      row.number === number &&
      row.repo_owner?.toLowerCase() === repository.owner.toLowerCase() &&
      row.repo_name?.toLowerCase() === repository.name.toLowerCase()
    );
  }

  /**
   * Answers an agent's request with a failure, when its runner can take it.
   *
   * @param session - The session.
   * @param requestId - The agent's request.
   * @param failure - Code and reason.
   */
  private async fail(
    session: SessionRow,
    requestId: string,
    failure: PullRequestFailure,
  ): Promise<void> {
    const sandboxId = await this.db.transaction().execute(async (tx) => {
      const target = await this.runnerOf(tx, session.id);
      if (target === null) return null;
      const command = {
        kind: 'session.fail_pull_request',
        sessionId: session.id,
        requestId,
        code: failure.code,
        message: failure.message,
      } satisfies NewRunnerCommand;
      if (!this.deliverable(command)) return null;
      const stored = await this.commands.enqueueAnswer(tx, target, command);
      return stored === null ? null : target;
    });
    if (sandboxId !== null) this.commands.notify(sandboxId);
  }

  /**
   * Tells whether an agent's request already has its answer.
   *
   * @param sessionId - Session.
   * @param requestId - The agent's request.
   * @returns True when a link or fail command names it.
   */
  private async answered(sessionId: string, requestId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('runner_commands')
      .select('id')
      .where('session_id', '=', sessionId)
      .where('kind', 'in', ANSWER_KINDS)
      .where(sql<string>`command->>'requestId'`, '=', requestId)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Decides whether an agent's request is sent to the git host, and reserves
   * its place in the session's quota when it is.
   *
   * @remarks
   * The place is taken here, before the git host is asked, in one
   * transaction under a lock of the session: two requests handled at the
   * same moment cannot both take the last one. Only the event that reserved
   * a place can reuse it on a retry. The quota counts only admitted rows
   * on the database's clock, so refusals cannot extend the wait.
   *
   * @param sessionId - Session.
   * @param requestId - The agent's request.
   * @param eventSeq - Sequence of the request event.
   * @returns True to handle it; false to drop it (no eligible runner or
   *   duplicate event); or the `rate_limited` failure to answer.
   */
  private admit(
    sessionId: string,
    requestId: string,
    eventSeq: number,
  ): Promise<boolean | PullRequestFailure> {
    return this.db.transaction().execute(async (tx) => {
      if ((await this.runnerOf(tx, sessionId)) === null) return false;
      await sql`select pg_advisory_xact_lock(hashtextextended(${`orch.pull_request.${sessionId}`}, 0))`.execute(
        tx,
      );
      const held = await tx
        .selectFrom('session_pull_request_admissions')
        .select('event_seq')
        .where('session_id', '=', sessionId)
        .where('request_id', '=', requestId)
        .executeTakeFirst();
      if (held !== undefined) return held.event_seq === eventSeq;
      const recent = await tx
        .selectFrom('session_pull_request_admissions')
        .select((eb) => [
          eb.fn.countAll<string>().as('count'),
          eb.fn.min('admitted_at').as('oldest'),
        ])
        .where('session_id', '=', sessionId)
        .where(
          'admitted_at',
          '>',
          sql<Date>`now() - make_interval(secs => ${PULL_REQUEST_REQUEST_WINDOW_MS / 1000})`,
        )
        .executeTakeFirstOrThrow();
      if (Number(recent.count) >= PULL_REQUEST_REQUEST_LIMIT) {
        // When the oldest admitted request of the window leaves it.
        const retryAt = new Date(
          new Date(recent.oldest).getTime() + PULL_REQUEST_REQUEST_WINDOW_MS,
        );
        return new PullRequestFailure(
          'rate_limited',
          `Too many pull requests asked for this session; ask again after ${retryAt.toISOString()}`,
        );
      }
      await tx
        .insertInto('session_pull_request_admissions')
        .values({ session_id: sessionId, request_id: requestId, event_seq: eventSeq })
        .execute();
      return true;
    });
  }

  /**
   * Finds the sandbox whose runner can be told about the session's pull
   * request: the session is live and its runner announced `pull_requests`.
   *
   * @remarks
   * The session row is share-locked: a session that ends at the same moment
   * either ended before (no command) or cancels the command this
   * transaction stores, like its other pending commands.
   *
   * @param tx - The transaction that stores the command.
   * @param sessionId - Session.
   * @returns The sandbox id, or null when no command is to be stored.
   */
  private async runnerOf(tx: Tx, sessionId: string): Promise<string | null> {
    const session = await tx
      .selectFrom('sessions')
      .select(['status', 'sandbox_id'])
      .where('id', '=', sessionId)
      .forShare()
      .executeTakeFirst();
    if (session === undefined || session.sandbox_id === null) return null;
    if (isTerminalSessionStatus(session.status)) return null;
    const sandbox = await tx
      .selectFrom('sandboxes')
      .select('runner_capabilities')
      .where('id', '=', session.sandbox_id)
      .executeTakeFirst();
    return sandbox?.runner_capabilities.includes('pull_requests') === true
      ? session.sandbox_id
      : null;
  }

  /**
   * Checks a command against the protocol before it is stored: a runner
   * refuses a frame it cannot parse, and the command would be resent forever.
   *
   * @param command - The command, without its id.
   * @returns False (and a log line) when a runner could not read it.
   */
  private deliverable(command: NewRunnerCommand): boolean {
    const valid = RunnerCommandSchema.safeParse({ ...command, commandId: randomUUID() }).success;
    if (!valid) {
      this.logger.error('pull request command not stored: it does not match the protocol', {
        sessionId: command.sessionId,
        kind: command.kind,
      });
    }
    return valid;
  }

  /**
   * Maps what {@link PullRequestsService.open} threw to the failure to answer.
   *
   * @param error - What was thrown.
   * @param session - The session, for the repository's name in the message.
   * @returns The failure; an unexpected error is logged and becomes `internal`.
   */
  private failureOf(error: unknown, session: SessionRow): PullRequestFailure {
    if (!(error instanceof PullRequestFailure) && !(error instanceof GitHostError)) {
      this.logger.error('opening a pull request failed', {
        sessionId: session.id,
        error: error instanceof Error ? error.message : 'unknown error',
      });
    }
    const repository = session.repo_url === null ? null : repositoryOf(session.repo_url);
    return pullRequestFailureOf(
      error,
      repository === null ? 'the repository' : `${repository.owner}/${repository.name}`,
    );
  }
}

/**
 * Builds the columns that link a pull request and hold its first copy.
 *
 * @remarks
 * A new link starts from nothing: no ETag (the next sync reads every part),
 * no automatic fix counted, no conflict seen.
 *
 * @param number - Number of the pull request.
 * @param origin - How it came to be linked.
 * @param copy - Its copy.
 * @param now - The database's clock.
 * @returns The columns to write.
 */
export function linkColumns(
  number: number,
  origin: PullRequestLinkOrigin,
  copy: PullRequestCopy,
  now: Date,
): Updateable<PullRequestsTable> {
  return {
    ...copyColumns(copy),
    number,
    link_origin: origin,
    linked_at: now,
    etags: JSON.stringify(mergeValidators({}, {})),
    synced_at: now,
    changed_at: now,
    updated_at: now,
    sync_failures: 0,
    sync_error: null,
    sync_error_kind: null,
    sync_error_at: null,
    ci_fix_attempts: 0,
    conflict_fix_attempts: 0,
    conflict_episode: 0,
    was_mergeable: true,
    review_change_pending: false,
  };
}

/**
 * Reads the database's clock: the one every stored time and every due time
 * is compared with.
 *
 * @param db - Connection or transaction.
 * @returns The current time of the transaction (`now()`).
 */
export async function databaseNow(db: DbOrTx): Promise<Date> {
  const { rows } = await sql<{ now: Date }>`select now() as now`.execute(db);
  const now = rows[0]?.now;
  if (now === undefined) throw new Error('The database returned no time');
  return now;
}

/**
 * Serialises a copy for an insert or an update.
 *
 * @param copy - The copy.
 * @returns The copy columns, JSON columns as text.
 */
export function copyColumns(copy: PullRequestCopy): Updateable<PullRequestsTable> {
  return {
    ...copy,
    commits: JSON.stringify(copy.commits),
    checks: JSON.stringify(copy.checks),
    reviews: JSON.stringify(copy.reviews),
  };
}

/**
 * Records automatic actions before they are carried out.
 *
 * @param tx - Open transaction.
 * @param sessionId - Session.
 * @param records - Kind and key of each action.
 * @param commandId - The runner command stored for them, or null.
 * @param tolerant - True to leave an action already recorded as it is; false
 *   to fail (the unique index refuses a second record, which rolls the
 *   caller's transaction back: nothing is sent twice).
 */
export async function recordActions(
  tx: Tx,
  sessionId: string,
  records: readonly ActionKey[],
  commandId: string | null,
  tolerant = false,
): Promise<void> {
  if (records.length === 0) return;
  const insert = tx.insertInto('pull_request_actions').values(
    records.map((record) => ({
      id: randomUUID(),
      session_id: sessionId,
      kind: record.kind,
      key: record.key,
      command_id: commandId,
    })),
  );
  await (tolerant ? insert.onConflict((conflict) => conflict.doNothing()) : insert).execute();
}
