import type { Repository } from '../git-host/git-host-provider.js';
import { grantsByOrganization } from '../organizations/repository-grant-store.js';
import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type AutoFixSource,
  cutToLength,
  isAutoFixSource,
  isTerminalSessionStatus,
  MAX_PROMPT_LENGTH,
  MAX_PULL_REQUEST_TITLE_LENGTH,
  type RunnerCapability,
  type RunnerCommand,
} from '@app/protocol';
import { sql, type Updateable } from 'kysely';
import type { JobWithMetadata } from 'pg-boss';
import { z } from 'zod';
import { AutomationEventsService } from '../automations/automation-events.service.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import type { SessionRow } from '../db/schema.js';
import {
  GitHostError,
  type GitHostErrorKind,
  type RepositoryRef,
} from '../git-host/git-host-provider.js';
import { type JobPayloads, JobsService } from '../jobs/jobs.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { ReviewsService } from '../reviews/reviews.service.js';
import { CommandsService } from '../sessions/commands.service.js';
import {
  rankRecords,
  CanonicalRepositoryNotGranted,
  SourceControlRegistry,
  type SourceControlServing,
} from '../source-control/source-control-registry.js';
import {
  actionId,
  AUTO_FIX_EVENT_TYPES,
  type AutoFixProgress,
  autoFixProgress,
  type AutomationAction,
  type AutomationPullRequest,
  decideAutomation,
  mergeConflictAction,
  type ReviewItem,
  reviewItemsOf,
} from './pull-request-automation.js';
import {
  checksOutcome,
  type HostSnapshot,
  mergeValidators,
  onSameHost,
  type PullRequestChange,
  pullRequestChanges,
  type PullRequestCopy,
  repositoryOf,
  sameCopy,
  sameValidators,
  toPullRequestCopy,
  UnusablePullRequestError,
} from './pull-request-mapping.js';
import { expireMergeRequests } from './merge-requests.js';
import { checksOccurrence, ciOccurrence } from './pull-request-events.js';
import { errorBackoffMs, syncPeriodMs, unservedRetryMs } from './pull-request-schedule.js';
import type { PullRequestPart, PullRequestRow, PullRequestsTable } from './pull-request-tables.js';
import {
  checksFailedNotificationKey,
  copyColumns,
  databaseNow,
  linkColumns,
  pullRequestNotificationKey,
  PullRequestsService,
  recordActions,
} from './pull-requests.service.js';
import { automationOf } from './session-automation.js';

/** How often the dispatcher looks for pull requests that are due, in milliseconds. */
export const SYNC_TICK_MS = 5_000;

/**
 * How long a dispatched pull request stays out of the dispatcher's reach,
 * in milliseconds. The job sets the real next time when it ends; this only
 * bounds how soon a job that died is dispatched again.
 */
export const SYNC_LEASE_MS = 3 * 60_000;

/**
 * How long a finished sync job stays in the queue's table, in seconds. Each
 * read of a pull request is one job, several a minute while its checks run:
 * with the queue's default of a week they would pile up by the thousand.
 */
export const SYNC_JOB_KEEP_SECONDS = 3600;

/** Most pull requests one dispatcher pass enqueues. */
const DISPATCH_BATCH = 50;

/** Most sessions one dispatcher pass starts to follow. */
const SEED_BATCH = 200;

/** Signals of one session are coalesced over this window before its log is read. */
const PROJECTION_DEBOUNCE_MS = 250;

/**
 * How long an acknowledged prompt may stay without its `user.message`
 * before the server stops waiting for it, in milliseconds. A runner writes
 * the event when it accepts the command; without it nothing would ever end
 * the fix, and no other could start.
 */
export const UNSEEN_PROMPT_TIMEOUT_MS = 10 * 60_000;

/**
 * How long the sync leaves alone a part of a pull request that the server's
 * identity may not read (check runs or commit statuses, when the App lacks
 * the permission), in milliseconds. Asking again at every sync would spend a
 * refused request each time.
 */
const UNREADABLE_PART_RETRY_MS = 30 * 60_000;

/** Stored in place of an ETag for a part the server may not read. */
const UNREADABLE = 'unreadable';

/** Largest random delay added to a wait after a failure, to spread retries. */
const BACKOFF_JITTER_MS = 5_000;

/**
 * Stored with `unsupported` when no source control connection served the
 * repository: such a row is read again as soon as one does
 * (`wakeUnserved`).
 */
const UNSERVED_MESSAGE = 'The repository is not on the configured git host';

/** Stored with `unsupported` when the git host placed the repository on another host. */
const ELSEWHERE_MESSAGE = 'The git host places the repository on another host';

/** Most rows without a serving connection one dispatcher pass looks at. */
const UNSERVED_BATCH = 500;

/** Longest error text stored with a row, in characters. */
const MAX_ERROR_LENGTH = 500;

/** Webhook events that can change what the server stores about a pull request. */
export const WEBHOOK_EVENTS = [
  'pull_request',
  'pull_request_review',
  'pull_request_review_comment',
  'pull_request_review_thread',
  'check_run',
  'check_suite',
  'status',
  'push',
] as const;

/** The fields of a webhook delivery the server reads; everything else is ignored. */
const WebhookPayloadSchema = z.looseObject({
  repository: z
    .looseObject({ name: z.string(), owner: z.looseObject({ login: z.string() }) })
    .optional(),
  number: z.int().optional(),
  pull_request: z
    .looseObject({
      number: z.int(),
      head: z.looseObject({ ref: z.string(), sha: z.string() }).optional(),
    })
    .optional(),
  check_run: z
    .looseObject({
      head_sha: z.string(),
      check_suite: z.looseObject({ head_branch: z.string().nullish() }).nullish(),
      pull_requests: z.array(z.looseObject({ number: z.int() })).nullish(),
    })
    .optional(),
  check_suite: z
    .looseObject({
      head_sha: z.string(),
      head_branch: z.string().nullish(),
      pull_requests: z.array(z.looseObject({ number: z.int() })).nullish(),
    })
    .optional(),
  /** `status` event: the commit. */
  sha: z.string().optional(),
  /** `status` event: branches containing the commit. */
  branches: z.array(z.looseObject({ name: z.string() })).optional(),
  /** `push` event: the ref that moved (`refs/heads/<branch>`). */
  ref: z.string().optional(),
  /** `push` event: the commit the ref points at now. */
  after: z.string().optional(),
});

/** A session the sync follows, read before the git host is asked. */
interface SyncTarget {
  /** The session row. */
  session: SessionRow;
  /** Its `pull_requests` row. */
  row: PullRequestRow;
}

/** What one reading of the git host found. */
type HostRead =
  | {
      /** Not read: no connection serves the repository, or its host places it elsewhere. */
      kind: 'unsupported';
      /** True when no connection served it (it is read again once one does). */
      unserved: boolean;
      /** A URL grant matched, but the canonical repository was refused. */
      canonicalDenied?: boolean;
    }
  | {
      /** The session's branch has no open pull request. */
      kind: 'none';
      /** The repository as the git host names it, when it was just checked. */
      repository: RepositoryRef | null;
    }
  | {
      /** A pull request, read in full. */
      kind: 'found';
      /** Provider of the connection it was read with, for example `github`. */
      host: string;
      /** Whether the serving connection delivers webhook events. */
      webhooks: boolean;
      /** The repository used to read the pull request. */
      repository: RepositoryRef;
      /** True when this reading found the pull request on the session's branch. */
      discovered: boolean;
      /** What was read. */
      snapshot: HostSnapshot;
    }
  | {
      /** The git host could not be read. */
      kind: 'error';
      /** Failure category. */
      error: GitHostErrorKind | 'unusable';
      /** Reason, free of credentials. */
      message: string;
      /** For a rate limit: when the host accepts calls again. */
      retryAt: Date | null;
    };

/** What a sync committed, for the signals published afterwards. */
interface SyncOutcome {
  /** Project of the session, or null. */
  projectId: string | null;
  /** True when the summary or the detail of the pull request changed. */
  changed: boolean;
  /** Sandbox to tell about a stored command, or null. */
  sandboxId: string | null;
  /** True when a prompt was stored: an automatic fix is now in flight. */
  autoFixStarted: boolean;
  /** What to run once the transaction committed. */
  afterCommit: (() => void)[];
}

/**
 * Keeps the pull request of each working session in step with the git host,
 * and acts on the session's automation toggles.
 *
 * @remarks
 * **Scheduling.** Every row of `pull_requests` says when it is due
 * (`next_sync_at`). A dispatcher pass, every {@link SYNC_TICK_MS}, starts to
 * follow the sessions that qualify (a worker with a branch and a repository,
 * not archived, not ended), claims the rows that are due by pushing their
 * time forward ({@link SYNC_LEASE_MS}) and enqueues one `pull_request.sync`
 * job for each, in the same transaction. Nothing is kept in memory: after a
 * restart the rows say what is due.
 *
 * **One sync** reads the git host first, outside any transaction (the reads
 * change nothing and are safe to repeat), then writes everything in one
 * transaction with the session and the row locked: the copy, the board's
 * inputs, the next time, the automatic actions with the commands they
 * store, and the completion of the pg-boss job. A job whose claim was
 * revoked or expired commits nothing (`JobsService.complete`), so two
 * attempts can never both act.
 *
 * **Cost.** The git host client revalidates every read with the ETag of its
 * last answer; a 304 costs no rate limit. The ETags of the answers a copy
 * was built from are stored with it: when a reading reports the same ones,
 * the copy is not written again.
 *
 * **Failures** are recorded on the row and the next time is pushed back
 * (`errorBackoffMs`): until the host's rate limit ends, exponentially for a
 * host that fails, half an hour for a repository the server cannot see.
 *
 * **Automatic fix in progress.** `auto_fix_in_progress` is a projection of
 * the session's log (`autoFixProgress`), refreshed when the bus says events
 * were appended and at every dispatcher pass.
 *
 * **Toggles.** The session's automation toggles are read from
 * `sessions.automation` (`automationOf`) at each sync, with the session row
 * locked. The session API owns that column; a dispatcher pass notices a
 * session whose toggles differ from those its last sync was asked with and
 * makes its pull request due, so a toggle that was just switched on acts
 * within seconds, also on a pull request that is no longer read.
 *
 * A dispatcher pass does nothing while no source control connection
 * exists (no `ORCH_GITHUB_*` App and none from the settings). Each sync
 * reads through the connection that serves the session's repository now
 * (`SourceControlRegistry.useRepository`); a repository no connection
 * serves is recorded `unsupported`, looked at again after a backed-off wait
 * (1 min doubling to 1 h, no provider asked), and read at the dispatcher
 * pass that finds a connection serving it.
 */
@Injectable()
export class PullRequestSyncService {
  private readonly logger: JsonLogger;
  private timer: NodeJS.Timeout | null = null;
  private readonly subscriptions: (() => void)[] = [];
  private ticks: Promise<void> = Promise.resolve();
  private ticksWaiting = 0;
  /**
   * Sessions with an automatic fix in flight, re-read from Postgres at every
   * dispatcher pass. Only a filter for bus signals, so the log of a session
   * without a fix is never read; losing it costs nothing.
   */
  private inFlight = new Set<string>();
  private readonly projections = new Map<string, NodeJS.Timeout>();
  /**
   * Parts of a repository's pull requests the server may not read, with the
   * time to try again. An optimisation only: without it each sync would ask
   * and be refused.
   */
  private readonly unreadable = new Map<string, number>();

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SourceControlRegistry) private readonly registry: SourceControlRegistry,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(PullRequestsService) private readonly pullRequests: PullRequestsService,
    @Inject(ReviewsService) private readonly reviews: ReviewsService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(AutomationEventsService) private readonly automationEvents: AutomationEventsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('pull-requests');
  }

  /**
   * Registers the job handler and starts the dispatcher. Connections can be
   * added at any time, so it always starts; its passes do nothing while
   * there is none.
   */
  async start(): Promise<void> {
    await this.jobs.work('pull_request.sync', (data, job) => this.sync(data, job));
    this.subscriptions.push(
      this.bus.subscribe('session.events', ({ sessionId }) => {
        this.onSessionEvents(sessionId);
      }),
      this.bus.subscribe('session.review_completed', ({ sessionId }) => {
        void this.pullRequests.requestSync(this.db, [sessionId]).catch((error: unknown) => {
          this.logger.warn('could not schedule pull request sync after review', {
            sessionId,
            error: String(error),
          });
        });
      }),
    );
    this.timer = setInterval(() => {
      // A pass still running covers this one.
      if (this.ticksWaiting === 0) void this.tick();
    }, SYNC_TICK_MS);
  }

  /** Stops the dispatcher and the projection timers. Jobs stop with `JobsService`. */
  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
    for (const timer of this.projections.values()) clearTimeout(timer);
    this.projections.clear();
  }

  /**
   * Runs one dispatcher pass: follows new sessions, notices changed toggles,
   * refreshes the automatic fixes in flight, and enqueues a job for every
   * pull request that is due.
   *
   * @remarks
   * Passes run one after the other. Public for tests, which drive the passes
   * themselves.
   *
   * @returns When the pass is done; a failure is logged, never thrown.
   */
  tick(): Promise<void> {
    this.ticksWaiting += 1;
    const run = this.ticks.then(async () => {
      try {
        if (!(await this.registry.hasConnections())) return;
        await this.wakeUnserved();
        await this.follow();
        await this.noticeToggles();
        await this.projectInFlight();
        await this.dispatch();
      } catch (error) {
        this.logger.error('pull request dispatcher pass failed', { error: String(error) });
      } finally {
        this.ticksWaiting -= 1;
      }
    });
    this.ticks = run;
    return run;
  }

  /**
   * Starts to follow the sessions that can have a pull request: workers with
   * a branch and a repository, not archived, not ended, without a row yet.
   */
  private async follow(): Promise<void> {
    const sessions = await this.db
      .selectFrom('sessions as s')
      .leftJoin('pull_requests as pr', 'pr.session_id', 's.id')
      .innerJoin('projects as project', 'project.id', 's.project_id')
      .select(['s.id', 's.repo_url', 'project.organization_id'])
      .where('pr.session_id', 'is', null)
      .where('s.role', '=', 'worker')
      .where('s.branch', 'is not', null)
      .where('s.repo_url', 'is not', null)
      .where('s.archived_at', 'is', null)
      .where('s.status', 'not in', ['stopped', 'crashed', 'failed'])
      .orderBy('s.created_at')
      .limit(SEED_BATCH)
      .execute();
    const connections = sessions.length === 0 ? [] : await this.registry.connections();
    const grants = await grantsByOrganization(this.db, [
      ...new Set(sessions.map((session) => session.organization_id)),
    ]);
    for (const session of sessions) {
      const serving =
        session.repo_url === null
          ? undefined
          : rankRecords(
              session.repo_url,
              connections,
              grants.get(session.organization_id) ?? [],
            )[0];
      const repository =
        serving?.repository ?? (session.repo_url === null ? null : repositoryOf(session.repo_url));
      await this.db
        .insertInto('pull_requests')
        .values({
          session_id: session.id,
          host: serving?.record.provider ?? 'github',
          repo_owner: repository?.owner ?? null,
          repo_name: repository?.name ?? null,
          // A URL that names no repository of a git host is never read.
          next_sync_at: repository === null ? null : sql<Date>`now()`,
          sync_error: repository === null ? 'The repository URL names no repository' : null,
          sync_error_kind: repository === null ? 'unsupported' : null,
        })
        .onConflict((conflict) => conflict.doNothing())
        .execute();
    }
  }

  /**
   * Makes due the rows no connection served at their last read, when one
   * serves them now: the head of the ranking for the session's repository
   * follows change requests. So a connection created, changed or checked is
   * used at the next pass, and their backed-off look (`unservedRetryMs`)
   * only bounds what a pass could miss.
   *
   * @remarks
   * The repository is matched against the connections visible now, never
   * against when they changed: a connection whose transaction began long
   * before it committed still wakes them. Rows the host placed elsewhere are
   * left alone. A row a release before connections stored with the same
   * message and no next read is woken the same way (this release always
   * gives an unserved row a next look).
   */
  private async wakeUnserved(): Promise<void> {
    const rows = await this.db
      .selectFrom('pull_requests as pr')
      .innerJoin('sessions as s', 's.id', 'pr.session_id')
      .innerJoin('projects as project', 'project.id', 's.project_id')
      .select(['pr.session_id', 's.repo_url', 'project.organization_id'])
      .where('pr.sync_error_kind', '=', 'unsupported')
      .where('pr.sync_error', '=', UNSERVED_MESSAGE)
      .where('pr.repo_owner', 'is not', null)
      .where((eb) =>
        eb.or([eb('pr.not_before', 'is', null), eb('pr.not_before', '<=', sql<Date>`now()`)]),
      )
      // Waiting for their backed-off look, or left without one by a release
      // before connections (the same message, never read again).
      .where((eb) =>
        eb.or([eb('pr.next_sync_at', '>', sql<Date>`now()`), eb('pr.next_sync_at', 'is', null)]),
      )
      .where('s.archived_at', 'is', null)
      .orderBy('pr.sync_error_at')
      .limit(UNSERVED_BATCH)
      .execute();
    if (rows.length === 0) return;
    const connections = await this.registry.connections();
    const grants = await grantsByOrganization(this.db, [
      ...new Set(rows.map((row) => row.organization_id)),
    ]);
    const served = rows.flatMap((row) => {
      const head =
        row.repo_url === null
          ? undefined
          : rankRecords(row.repo_url, connections, grants.get(row.organization_id) ?? [])[0];
      return head?.record.capabilities.includes('change_requests') === true ? [row.session_id] : [];
    });
    if (served.length === 0) return;
    await sql`
      update pull_requests
      set next_sync_at = greatest(now(), coalesce(not_before, now()))
      where session_id in (${sql.join(served)})
        and sync_error_kind = 'unsupported'
        and (not_before is null or not_before <= now())
        and (next_sync_at > now() or next_sync_at is null)
    `.execute(this.db);
  }

  /**
   * Makes due the pull request of every session whose toggles changed since
   * a sync was last asked for them, and remembers the toggles it saw, so
   * each change is noticed once. The sync itself reads the toggles again,
   * under the session's lock.
   */
  private async noticeToggles(): Promise<void> {
    await sql`
      update pull_requests pr
      set next_sync_at = greatest(now(), coalesce(pr.not_before, now())),
        sync_requested_at = clock_timestamp(),
        automation_seen = s.automation
      from sessions s
      where s.id = pr.session_id
        and pr.repo_owner is not null
        and s.archived_at is null
        and s.automation is distinct from pr.automation_seen
    `.execute(this.db);
  }

  /**
   * Claims the rows that are due and enqueues their jobs, atomically: a row
   * is never claimed without its job, nor a job enqueued twice for a claim.
   */
  private async dispatch(): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      const due = await sql<{ session_id: string }>`
        update pull_requests
        set next_sync_at = now() + make_interval(secs => ${SYNC_LEASE_MS / 1000})
        where session_id in (
          select pr.session_id
          from pull_requests pr
          join sessions s on s.id = pr.session_id
          where pr.next_sync_at <= now() and s.archived_at is null
          order by pr.next_sync_at
          limit ${DISPATCH_BATCH}
          for update of pr skip locked
        )
        returning session_id
      `.execute(tx);
      for (const { session_id: sessionId } of due.rows) {
        // A job still queued or running will see the latest request itself.
        if (await this.jobs.hasPending(tx, 'pull_request.sync', sessionId)) continue;
        await this.jobs.send(
          'pull_request.sync',
          { sessionId },
          { db: tx, singletonKey: sessionId, deleteAfterSeconds: SYNC_JOB_KEEP_SECONDS },
        );
      }
    });
  }

  /**
   * Job handler: reads the pull request of one session on the git host and
   * stores what it found, with the automatic actions it calls for.
   *
   * @param data - Job payload.
   * @param job - Claimed pg-boss attempt.
   * @throws Error when the claim is no longer active or Postgres fails: the
   *   transaction rolls back and nothing is stored or sent.
   */
  async sync(data: JobPayloads['pull_request.sync'], job: JobWithMetadata<unknown>): Promise<void> {
    const { sessionId } = data;
    const signal = await this.jobs.attemptSignal(this.db, job);
    const before = await this.target(sessionId);
    const read = before === null ? null : await this.readHost(before, signal);
    const outcome = await this.db.transaction().execute(async (tx) => {
      if (read?.kind === 'found') await this.pullRequests.lockChanges(tx);
      const result = await this.store(tx, sessionId, before, read);
      await this.jobs.complete(tx, job, signal);
      return result;
    });
    if (outcome === null) return;
    if (outcome.autoFixStarted) this.inFlight.add(sessionId);
    if (outcome.sandboxId !== null) this.commands.notify(outcome.sandboxId);
    if (outcome.changed) this.pullRequests.notifyChanged(sessionId, outcome.projectId);
    for (const run of outcome.afterCommit) run();
  }

  /**
   * Reads a session and its row when the sync has something to read for it.
   *
   * @param sessionId - Session id.
   * @returns The session and its row; null when either is gone, the session
   *   is archived, or it has no branch or repository on a git host.
   */
  private async target(sessionId: string): Promise<SyncTarget | null> {
    const session = await this.db
      .selectFrom('sessions')
      .selectAll()
      .where('id', '=', sessionId)
      .executeTakeFirst();
    const row = await this.db
      .selectFrom('pull_requests')
      .selectAll()
      .where('session_id', '=', sessionId)
      .executeTakeFirst();
    if (session === undefined || row === undefined || !isFollowed(session, row)) return null;
    return { session, row };
  }

  /**
   * Reads everything the server tracks about a session's pull request.
   *
   * @remarks
   * In order: the repository, once, to check that the session's URL and the
   * git host name the same place; the open pull request of the session's
   * branch, while none is linked or the linked one is closed or merged; then the
   * pull request, its commits, the check runs and statuses of its head
   * commit, its reviews and, for "Automatically fix review comments", its
   * review comments. One call after the other: a host asks integrations not
   * to read in parallel.
   *
   * @param target - The session and its row.
   * @param signal - Aborts the reads when the job's attempt ends.
   * @returns What was found; a failure of the git host is a result, not an exception.
   */
  private async readHost(target: SyncTarget, signal: AbortSignal): Promise<HostRead> {
    try {
      const projectId = target.session.project_id;
      const project =
        projectId === null
          ? undefined
          : await this.db
              .selectFrom('projects')
              .select('organization_id')
              .where('id', '=', projectId)
              .executeTakeFirst();
      return await this.registry.useRepository(
        target.session.repo_url ?? '',
        project?.organization_id ?? null,
        (serving) => this.readWith(serving, target, signal),
        signal,
      );
    } catch (error) {
      if (!(error instanceof GitHostError)) throw error;
      // No connection on the repository's host (or none that follows change
      // requests): not read, as a repository on another host always was.
      if (error.kind === 'not_configured') {
        return {
          kind: 'unsupported',
          unserved: true,
          canonicalDenied: error instanceof CanonicalRepositoryNotGranted,
        };
      }
      return { kind: 'error', error: error.kind, message: error.message, retryAt: error.retryAt };
    }
  }

  /**
   * Reads the pull request of a session through one connection.
   *
   * @remarks
   * Only what the connection declares is asked: without `checks` the checks
   * read as none, without `reviews` there are no host reviews.
   *
   * @param serving - The connection that serves the repository.
   * @param target - The session and its row.
   * @param signal - Aborts the reads when the job's attempt ends.
   * @returns What was found.
   * @throws GitHostError as the connection answered; `not_configured` when it
   *   does not follow change requests.
   */
  private async readWith(
    serving: SourceControlServing & { canonical: Repository },
    target: SyncTarget,
    signal: AbortSignal,
  ): Promise<HostRead> {
    const { session, row } = target;
    const { provider } = serving;
    const changeRequests = provider.changeRequests;
    if (changeRequests === null) {
      throw new GitHostError(
        'not_configured',
        'The source control connection of this repository does not follow change requests',
      );
    }
    const repoUrl = session.repo_url ?? '';
    const branch = session.branch ?? '';
    const found = serving.canonical;
    if (!onSameHost(repoUrl, found.url) && !onSameHost(repoUrl, found.cloneUrl)) {
      return { kind: 'unsupported', unserved: false };
    }
    const repository: RepositoryRef = { owner: found.owner, name: found.name, id: found.id };
    const checked =
      row.repository_checked_at === null ||
      row.repo_owner !== found.owner ||
      row.repo_name !== found.name
        ? repository
        : null;
    let number = row.number;
    let discovered = false;
    // Also when the linked one is closed or merged: the worker may have gone
    // on, on the same branch, and a new pull request replaces it.
    if (number === null || row.host_state !== 'open') {
      const open = await changeRequests.findPullRequestsByHead(
        repository,
        { branch, state: 'open' },
        { signal },
      );
      // Newest first: the one opened last is the one being worked on.
      const latest = open[0];
      if (latest !== undefined && latest.number !== number) {
        number = latest.number;
        discovered = true;
      }
    }
    if (number === null) return { kind: 'none', repository: checked };

    const validators: HostSnapshot['validators'] = {};
    const reading = (part: PullRequestPart) => ({
      signal,
      onValidator: (validator: string | null): void => {
        validators[part] = validator;
      },
    });
    // A permission the server's identity lacks only hides that part: the
    // host refuses the call (`forbidden`), or the token for it (`validation`
    // on the token request, which the client's message names).
    const optional = async <T>(
      part: PullRequestPart,
      read: () => Promise<T>,
    ): Promise<T | null> => {
      const key =
        `${provider.connectionId} ${repository.owner}/${repository.name} ${part}`.toLowerCase();
      if ((this.unreadable.get(key) ?? 0) > Date.now()) {
        validators[part] = UNREADABLE;
        return null;
      }
      try {
        const value = await read();
        this.unreadable.delete(key);
        return value;
      } catch (error) {
        if (!(error instanceof GitHostError) || !isPermissionRefusal(error)) throw error;
        this.unreadable.set(key, Date.now() + UNREADABLE_PART_RETRY_MS);
        this.logger.warn('a part of the pull request cannot be read; left out', {
          sessionId: session.id,
          part,
          kind: error.kind,
          message: error.message,
        });
        validators[part] = UNREADABLE;
        return null;
      }
    };
    const pull = await changeRequests.getPullRequest(repository, number, reading('pullRequest'));
    const commits = await changeRequests.listPullRequestCommits(
      repository,
      number,
      reading('commits'),
    );
    // The checks of exactly the pull request just read (its `checksSource`).
    const checks =
      provider.checks === null
        ? { checkRuns: null, status: null }
        : await provider.checks.listPullRequestChecks(repository, pull, {
            signal,
            onCheckRunsValidator: (validator) => {
              validators.checkRuns = validator;
            },
            onStatusValidator: (validator) => {
              validators.statuses = validator;
            },
            readPart: (part, read) => optional(part, read),
          });
    const reviews =
      provider.reviews === null
        ? []
        : await provider.reviews.listReviews(repository, number, reading('reviews'));
    const comments =
      provider.reviews !== null && pull.state === 'open' && automationOf(session).fixReviewComments
        ? await provider.reviews.listReviewComments(repository, number, reading('comments'))
        : null;
    return {
      kind: 'found',
      host: provider.provider,
      webhooks: provider.has('webhooks'),
      repository,
      discovered,
      snapshot: {
        pull,
        commits,
        checkRuns: checks.checkRuns,
        status: checks.status,
        reviews,
        comments,
        validators,
      },
    };
  }

  /**
   * Stores the result of a reading, with the session and its row locked.
   *
   * @param tx - Open transaction; the caller completes the job in it.
   * @param sessionId - Session id.
   * @param before - What the reading was based on; null when there was nothing to read.
   * @param read - What the git host answered; null when it was not asked.
   * @returns What changed, for the signals; null when nothing was written.
   */
  private async store(
    tx: Tx,
    sessionId: string,
    before: SyncTarget | null,
    read: HostRead | null,
  ): Promise<SyncOutcome | null> {
    // The session first, then its row: every writer locks in this order.
    const session = await tx
      .selectFrom('sessions')
      .selectAll()
      .where('id', '=', sessionId)
      .forUpdate()
      .executeTakeFirst();
    if (session === undefined) return null;
    const row = await tx
      .selectFrom('pull_requests')
      .selectAll()
      .where('session_id', '=', sessionId)
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined) return null;

    // One clock for every time stored and compared: the database's.
    const now = await databaseNow(tx);
    const after = (ms: number): Date => new Date(now.getTime() + ms);
    const outcome: SyncOutcome = {
      projectId: session.project_id,
      changed: false,
      sandboxId: null,
      autoFixStarted: false,
      afterCommit: [],
    };
    const patch: Updateable<PullRequestsTable> = {};
    let next: Date | null;
    // A request that arrived while the git host was read (a webhook delivery,
    // a toggle, the end of a fix) may be about a change this reading missed.
    const superseded =
      before !== null &&
      row.sync_requested_at?.getTime() !== before.row.sync_requested_at?.getTime();
    // An enforced deadline for a provider rate limit or canonical grant refusal.
    let notBefore: Date | null = row.not_before;

    if (!isFollowed(session, row)) {
      // Archived: due again as soon as it is unarchived. Otherwise never.
      next = session.archived_at !== null && row.repo_owner !== null ? now : null;
    } else if (before === null || read === null || before.row.number !== row.number) {
      // The session or the link changed while the git host was read: read again.
      next = now;
    } else if (read.kind === 'unsupported' && read.unserved) {
      // A URL without candidates can be woken when one becomes available.
      // A canonical refusal still looks usable by URL, so keep its backoff
      // even when a dispatcher pass or a webhook tries to make it due.
      const looks = row.sync_failures + 1;
      next = after(unservedRetryMs(looks));
      if (read.canonicalDenied === true) notBefore = next;
      Object.assign(patch, failure('unsupported', UNSERVED_MESSAGE, now), {
        sync_failures: looks,
      });
    } else if (read.kind === 'unsupported') {
      // The host places it elsewhere: not read again.
      next = null;
      Object.assign(patch, failure('unsupported', ELSEWHERE_MESSAGE, now));
    } else if (read.kind === 'error') {
      const failures = row.sync_failures + 1;
      const wait = errorBackoffMs(read.error, failures, read.retryAt, now);
      next = after(wait + Math.floor(Math.random() * BACKOFF_JITTER_MS));
      if (read.error === 'rate_limited') notBefore = next;
      Object.assign(patch, failure(read.error, read.message, now), { sync_failures: failures });
      this.logger.warn('pull request sync failed', {
        sessionId,
        kind: read.error,
        failures,
        retryInMs: wait,
        message: read.message,
      });
    } else {
      // The host answered: whatever limit there was is over.
      notBefore = null;
      Object.assign(patch, {
        synced_at: now,
        sync_failures: 0,
        sync_error: null,
        sync_error_kind: null,
        sync_error_at: null,
      });
      if (read.repository !== null) {
        Object.assign(patch, {
          repo_owner: read.repository.owner,
          repo_name: read.repository.name,
          repository_checked_at: now,
        });
      }
      if (read.kind === 'none') {
        next = this.nextTime(session, row, null, now);
      } else {
        const builtInReviews = await this.reviews.builtInReviews(
          tx,
          sessionId,
          read.snapshot.pull.number,
        );
        const builtInReviewsValidator = createHash('sha256')
          .update(JSON.stringify(builtInReviews))
          .digest('hex');
        let copy: PullRequestCopy | null = null;
        let unusable = '';
        try {
          copy = toPullRequestCopy(read.snapshot, builtInReviews, {
            previousReviews: row.reviews,
            now,
          });
        } catch (error) {
          if (!(error instanceof UnusablePullRequestError)) throw error;
          unusable = error.message;
        }
        if (copy === null) {
          // Kept unlinked (or as it was): the protocol could not carry it.
          const failures = row.sync_failures + 1;
          next = after(errorBackoffMs('unusable', failures, null, now));
          Object.assign(patch, failure('unusable', unusable, now), { sync_failures: failures });
          this.logger.warn('pull request cannot be represented', {
            sessionId,
            number: read.snapshot.pull.number,
            message: unusable,
          });
        } else {
          next = await this.storeFound(
            tx,
            session,
            row,
            read,
            copy,
            builtInReviewsValidator,
            superseded,
            patch,
            outcome,
            now,
          );
        }
      }
    }
    // Superseded: read again at once, even a pull request this reading found
    // closed (it may just have been reopened).
    if (superseded) next = now;
    // Whatever asks, keep the enforced deadline even across restarts.
    if (next !== null && notBefore !== null && next.getTime() < notBefore.getTime()) {
      next = notBefore;
    }
    await tx
      .updateTable('pull_requests')
      .set({ ...patch, not_before: notBefore, next_sync_at: next, updated_at: now })
      .where('session_id', '=', sessionId)
      .execute();
    return outcome;
  }

  /**
   * Stores a pull request that was read: its copy when it changed, the
   * counters of the automatic fixes, and the actions the reading calls for.
   *
   * @param tx - Open transaction.
   * @param session - The locked session row.
   * @param row - The locked `pull_requests` row.
   * @param read - The reading.
   * @param copy - The copy built from it.
   * @param builtInReviewsValidator - Fingerprint of the local review entries in the copy.
   * @param superseded - True when a sync was asked for while the git host was
   *   read: the copy is stored, and nothing is done by itself on it.
   * @param patch - Receives the columns to update.
   * @param outcome - Receives what changed.
   * @param now - The clock.
   * @returns When the pull request is due next; null to stop.
   */
  private async storeFound(
    tx: Tx,
    session: SessionRow,
    row: PullRequestRow,
    read: Extract<HostRead, { kind: 'found' }>,
    copy: PullRequestCopy,
    builtInReviewsValidator: string,
    superseded: boolean,
    patch: Updateable<PullRequestsTable>,
    outcome: SyncOutcome,
    now: Date,
  ): Promise<Date | null> {
    const { snapshot, discovered } = read;
    const number = snapshot.pull.number;
    const memory = discovered
      ? { ciFixAttempts: 0, conflictFixAttempts: 0, conflictEpisode: 0, wasMergeable: true }
      : {
          ciFixAttempts: row.ci_fix_attempts,
          conflictFixAttempts: row.conflict_fix_attempts,
          conflictEpisode: row.conflict_episode,
          wasMergeable: row.was_mergeable,
        };
    // Decided against the locked row: what happened since the stored copy.
    const changes: PullRequestChange[] = pullRequestChanges(row, number, copy);
    const stored: Updateable<PullRequestsTable> = {};
    const etags = {
      ...mergeValidators(discovered ? {} : row.etags, snapshot.validators),
      builtInReviews: builtInReviewsValidator,
    };
    if (discovered) {
      Object.assign(stored, linkColumns(number, 'detected', copy, now), {
        etags: JSON.stringify(etags),
      });
      outcome.changed = true;
      this.logger.info('pull request found for the session branch', {
        sessionId: session.id,
        number,
      });
    } else if (
      !sameValidators(row.etags, snapshot.validators) ||
      row.etags.builtInReviews !== builtInReviewsValidator
    ) {
      Object.assign(stored, copyColumns(copy), {
        etags: JSON.stringify(etags),
      });
      if (!sameCopy(row, copy)) {
        stored.changed_at = now;
        outcome.changed = true;
      }
    }
    if (Object.keys(stored).length > 0) {
      // Written before anyone is told: a listener reads the copy as it is now.
      await tx
        .updateTable('pull_requests')
        .set(stored)
        .where('session_id', '=', session.id)
        .execute();
      // A merge request is for one head of an open pull request.
      // A request for the head that merged is granted: its requester is told.
      const notified: string[] = [];
      const expired = await expireMergeRequests(
        tx,
        session.id,
        { number, headSha: copy.head_sha, state: snapshot.pull.state },
        this.notifications,
        notified,
      );
      if (expired) outcome.changed = true;
      for (const userId of notified) {
        outcome.afterCommit.push(() => {
          this.notifications.signal(userId);
        });
      }
    }
    if (superseded) {
      patch.review_change_pending = row.review_change_pending || changes.length > 0;
    } else {
      // Reconcile deferred changes against the confirmed snapshot. A review
      // request for this head is idempotent and a draft still blocks it.
      if (changes.length === 0 && row.review_change_pending) {
        changes.push(
          copy.state === 'closed' || copy.state === 'merged' ? copy.state : 'head_changed',
        );
      }
      outcome.afterCommit.push(
        ...(await this.pullRequests.announce(tx, session.id, number, changes)),
      );
      patch.review_change_pending = false;
    }

    const pr: AutomationPullRequest = {
      number,
      hostState: snapshot.pull.state,
      headRef: copy.head_ref ?? '',
      headSha: copy.head_sha ?? '',
      baseRef: copy.base_ref ?? '',
      checks: checksOutcome(snapshot.checkRuns, snapshot.status),
      mergeability: copy.mergeability,
    };
    const reviewItems =
      snapshot.comments === null ? null : reviewItemsOf(snapshot.reviews, snapshot.comments);

    // Event automations, decided against the locked row like the changes. A
    // superseded reading records them too: the copy it stored is what the
    // next reading compares with, and each event names the head it saw.
    // A check source the server's identity may not read (checks without
    // statuses, or the reverse) leaves the result unknown: a failing status
    // it cannot see must not let the checks it can see pass.
    const checksRead =
      snapshot.validators.checkRuns !== UNREADABLE && snapshot.validators.statuses !== UNREADABLE;
    const after = {
      number,
      state: copy.state,
      head_sha: copy.head_sha,
      checks_state: copy.checks_state,
      checksPending: checksRead ? pr.checks.pending : null,
      checksKey: checksRead ? checksOccurrence(snapshot.checkRuns, snapshot.status) : null,
      updatedAt: copy.host_updated_at.toISOString(),
      reviews: copy.reviews,
    };
    await this.automationEvents.recordPullRequest(tx, {
      sessionId: session.id,
      provider: read.host,
      repository: read.repository,
      before: row,
      after,
      pull: { url: copy.url, title: copy.title, headRef: copy.head_ref, baseRef: copy.base_ref },
      failingChecks: pr.checks.failing.map((check) => check.name),
    });
    // What the next reading compares with: a completed result is kept until
    // another one (an unknown result keeps it too); another pull request
    // starts from none.
    const ci = ciOccurrence(after);
    if (checksRead) patch.checks_pending = pr.checks.pending;
    else if (row.number !== number) patch.checks_pending = null;
    if (ci !== null) patch.ci_occurrence = ci;
    else if (row.number !== number) patch.ci_occurrence = null;

    // "Since the checks last passed", "since it last merged cleanly".
    if (copy.checks_state === 'passing') memory.ciFixAttempts = 0;
    if (copy.mergeability === 'mergeable') {
      memory.conflictFixAttempts = 0;
      memory.wasMergeable = true;
    } else if (copy.mergeability === 'conflicting' && memory.wasMergeable) {
      memory.conflictEpisode += 1;
      memory.wasMergeable = false;
    }

    // A reading that a newer request superseded is stored and acted on by
    // nothing: the head it saw may no longer be the head (the push that asked
    // for the sync), and a prompt cannot be taken back. The next reading, due
    // at once, decides.
    let inFlight = row.auto_fix_command_id !== null;
    let archived = false;
    if (!superseded) {
      const retired = await this.retireObsoleteAutoFix(
        tx,
        session,
        row.auto_fix_command_id,
        pr,
        memory.conflictEpisode,
        reviewItems,
      );
      if (retired !== null) {
        inFlight = false;
        Object.assign(patch, {
          auto_fix_command_id: null,
          auto_fix_since_seq: null,
          auto_fix_in_progress: false,
        });
        outcome.changed ||= row.auto_fix_in_progress;
        if (retired === 'ci_failure') memory.ciFixAttempts = Math.max(0, memory.ciFixAttempts - 1);
        if (retired === 'merge_conflict') {
          memory.conflictFixAttempts = Math.max(0, memory.conflictFixAttempts - 1);
        }
      }
      const action = await this.decide(
        tx,
        session,
        pr,
        copy,
        reviewItems ?? [],
        memory,
        inFlight,
        outcome,
      );
      if (action !== null) {
        await this.act(tx, session, action, memory, patch, outcome);
        archived = action.kind === 'archive';
      }
      // Wait for the complete check set so the same sync can queue a CI fix.
      if (
        copy.host_state === 'open' &&
        copy.checks_state === 'failing' &&
        !pr.checks.pending &&
        copy.head_sha !== null
      ) {
        // Earlier reads can already have stored the failing state. The receipt
        // deduplicates confirmed reads once all checks are done, keyed by the
        // host's pull request: the names a session reads it under can change.
        const fixing =
          outcome.autoFixStarted &&
          action?.kind === 'prompt' &&
          action.source.kind === 'ci_failure';
        const notification = await this.notifications.raise(
          {
            sessionId: session.id,
            dedupeKey: checksFailedNotificationKey(read.host, snapshot.pull.id, copy.head_sha),
            formerDedupeKeys: [
              pullRequestNotificationKey(read.host, read.repository, number, copy.head_sha),
            ],
            subject: { type: 'ci_failed', pullRequestNumber: number, fixing },
            ...(copy.url === null ? {} : { pullRequest: { number, url: copy.url } }),
          },
          tx,
        );
        if (notification !== null) {
          outcome.afterCommit.push(() => {
            this.notifications.signal(session.owner_id);
          });
        }
      }
    }

    Object.assign(patch, {
      ci_fix_attempts: memory.ciFixAttempts,
      conflict_fix_attempts: memory.conflictFixAttempts,
      conflict_episode: memory.conflictEpisode,
      was_mergeable: memory.wasMergeable,
    });
    // Both the terminal and successor webhooks can predate this read. A
    // linked PR just found terminal gets one more pass to search its branch.
    if (row.host_state === 'open' && copy.host_state !== 'open' && !archived) return now;
    if (copy.host_state === 'open' && read.host === 'github' && !read.webhooks) {
      return new Date(now.getTime() + this.config.githubPollIntervalSeconds * 1000);
    }
    return this.nextTime(
      session,
      { changed_at: outcome.changed ? now : row.changed_at },
      { copy, checksPending: pr.checks.pending, inFlight: inFlight || outcome.autoFixStarted },
      now,
    );
  }

  /**
   * Releases an obsolete prompt that the gateway has never reserved for delivery.
   * If delivery won the race, its command and once-only action records are kept.
   *
   * @param tx - Open transaction holding the session and pull request rows.
   * @param session - The locked session row.
   * @param commandId - The prompt in flight, if any.
   * @param pr - Latest successful reading of the pull request.
   * @param conflictEpisode - Current conflict episode.
   * @param reviewItems - Current host review items, or null when unread.
   * @returns The retired prompt's source kind, or null if nothing was retired.
   */
  private async retireObsoleteAutoFix(
    tx: Tx,
    session: SessionRow,
    commandId: string | null,
    pr: AutomationPullRequest,
    conflictEpisode: number,
    reviewItems: readonly ReviewItem[] | null,
  ): Promise<AutoFixSource['kind'] | null> {
    if (commandId === null) return null;
    const queued = await tx
      .selectFrom('runner_commands')
      .select('command')
      .where('id', '=', commandId)
      .where('status', '=', 'pending')
      .where('first_dispatched_at', 'is', null)
      .executeTakeFirst();
    const command = queued?.command as RunnerCommand | undefined;
    const source = command?.kind === 'session.prompt' ? command.source : undefined;
    if (!isAutoFixSource(source)) return null;

    const automation = automationOf(session);
    const sameOpenPull = pr.hostState === 'open' && source.pullRequestNumber === pr.number;
    if (sameOpenPull) {
      switch (source.kind) {
        case 'ci_failure':
          if (
            automation.fixCiFailures &&
            source.headCommit === pr.headSha &&
            pr.checks.state === 'failing' &&
            !pr.checks.pending
          )
            return null;
          break;
        case 'merge_conflict': {
          if (
            !automation.fixCiFailures ||
            pr.mergeability !== 'conflicting' ||
            source.baseRef !== pr.baseRef
          )
            break;
          const record = mergeConflictAction(pr.headSha, conflictEpisode);
          const matching = await tx
            .selectFrom('pull_request_actions')
            .select('id')
            .where('session_id', '=', session.id)
            .where('command_id', '=', commandId)
            .where('kind', '=', record.kind)
            .where('key', '=', record.key)
            .executeTakeFirst();
          if (matching !== undefined) return null;
          break;
        }
        case 'review_comments': {
          if (!automation.fixReviewComments) break;
          if (reviewItems === null) return null;
          const currentKeys = new Set(reviewItems.map((item) => item.action.key));
          const records = await tx
            .selectFrom('pull_request_actions')
            .select('key')
            .where('session_id', '=', session.id)
            .where('command_id', '=', commandId)
            .execute();
          if (records.every(({ key }) => currentKeys.has(key))) return null;
          break;
        }
      }
    }

    const result = await tx
      .updateTable('runner_commands')
      .set({
        status: 'rejected',
        error: 'Pull request automation trigger changed',
        acked_at: sql<Date>`now()`,
      })
      .where('id', '=', commandId)
      .where('status', '=', 'pending')
      .where('first_dispatched_at', 'is', null)
      .executeTakeFirst();
    if (result.numUpdatedRows === 0n) return null;
    await tx
      .deleteFrom('pull_request_actions')
      .where('session_id', '=', session.id)
      .where('command_id', '=', commandId)
      .execute();
    return source.kind;
  }

  /**
   * Tells the runner about the link when it is due, and decides which
   * automatic action the reading calls for.
   *
   * @param tx - Open transaction.
   * @param session - The locked session row.
   * @param pr - The trigger inputs from the latest reading.
   * @param copy - The copy built from it.
   * @param reviewItems - What reviewers wrote on the host.
   * @param memory - The counters of the automatic fixes, as of this reading.
   * @param inFlight - Whether there is still an automatic prompt in flight.
   * @param outcome - Receives the sandbox to notify.
   * @returns The action, or null when there is nothing to do.
   */
  private async decide(
    tx: Tx,
    session: SessionRow,
    pr: AutomationPullRequest,
    copy: PullRequestCopy,
    reviewItems: readonly ReviewItem[],
    memory: { ciFixAttempts: number; conflictFixAttempts: number; conflictEpisode: number },
    inFlight: boolean,
    outcome: SyncOutcome,
  ): Promise<AutomationAction | null> {
    if (await this.commands.findDetach(tx, session.id)) return null;
    const capabilities = await this.capabilitiesOf(tx, session);
    const recorded = await this.recordedActions(tx, session.id);
    await this.tellRunner(tx, session, capabilities, recorded, pr.number, copy, outcome);

    return decideAutomation(
      {
        role: session.role,
        status: session.status,
        archived: session.archived_at !== null,
        automation: automationOf(session),
        capabilities,
      },
      pr,
      {
        ciFixAttempts: memory.ciFixAttempts,
        conflictFixAttempts: memory.conflictFixAttempts,
        conflictEpisode: memory.conflictEpisode,
        autoFixInFlight: inFlight,
        recorded,
      },
      reviewItems,
    );
  }

  /**
   * Persists an automatic action and its command in the same transaction.
   *
   * @param tx - Open transaction.
   * @param session - The locked session row.
   * @param action - What `decideAutomation` decided.
   * @param memory - The counters; the one of the prompt's kind is raised.
   * @param patch - Receives the columns of the prompt in flight.
   * @param outcome - Receives what changed.
   */
  private async act(
    tx: Tx,
    session: SessionRow,
    action: AutomationAction,
    memory: { ciFixAttempts: number; conflictFixAttempts: number },
    patch: Updateable<PullRequestsTable>,
    outcome: SyncOutcome,
  ): Promise<void> {
    if (action.kind === 'archive') {
      await recordActions(tx, session.id, action.records, null);
      await tx
        .updateTable('sessions')
        .set({ archived_at: sql<Date>`coalesce(archived_at, now())`, updated_at: sql<Date>`now()` })
        .where('id', '=', session.id)
        .execute();
      outcome.changed = true;
      this.logger.info('session archived: its pull request was merged', { sessionId: session.id });
      return;
    }
    if (session.sandbox_id === null || (await this.commands.isContinuing(tx, session.id))) return;
    const command = await this.commands.tryEnqueuePrompt(tx, session.sandbox_id, {
      kind: 'session.prompt',
      sessionId: session.id,
      // Host-provided text: known secrets never enter the command or the log.
      text: cutToLength(secrets.redact(action.text), MAX_PROMPT_LENGTH),
      source: secrets.redactDeep(action.source),
    });
    if (!('commandId' in command)) return;
    // Duplicate action records roll back the command in this transaction.
    await recordActions(tx, session.id, action.records, command.commandId);
    if (action.source.kind === 'ci_failure') memory.ciFixAttempts += 1;
    if (action.source.kind === 'merge_conflict') memory.conflictFixAttempts += 1;
    Object.assign(patch, {
      auto_fix_command_id: command.commandId,
      auto_fix_since_seq: session.last_seq,
    });
    outcome.sandboxId = session.sandbox_id;
    outcome.autoFixStarted = true;
    outcome.changed = true;
    this.logger.info('automatic fix prompt stored', {
      sessionId: session.id,
      kind: action.source.kind,
      commandId: command.commandId,
    });
  }

  /**
   * Tells the session's runner that a pull request is linked, once, so its
   * timeline and Activity show it (`pull_request.linked`).
   *
   * @remarks
   * Only a runner that announced `pull_requests` gets the command, and only
   * while the session has not ended: otherwise the link lives in the rows
   * alone, as the protocol says. Tried again at each sync until it is done.
   * A command another request already stored for this pull request counts.
   *
   * @param tx - Open transaction.
   * @param session - The locked session row.
   * @param capabilities - Capabilities the session's runner announced.
   * @param recorded - Actions already recorded; the new one is added.
   * @param number - Number of the linked pull request.
   * @param copy - Its copy.
   * @param outcome - Receives the sandbox to notify.
   */
  private async tellRunner(
    tx: Tx,
    session: SessionRow,
    capabilities: readonly string[],
    recorded: Set<string>,
    number: number,
    copy: PullRequestCopy,
    outcome: SyncOutcome,
  ): Promise<void> {
    const record = { kind: 'link' as const, key: String(number) };
    const capability: RunnerCapability = 'pull_requests';
    if (
      recorded.has(actionId(record)) ||
      session.sandbox_id === null ||
      isTerminalSessionStatus(session.status) ||
      session.status === 'stopping' ||
      !capabilities.includes(capability)
    ) {
      return;
    }
    const existing = await tx
      .selectFrom('runner_commands')
      .select('id')
      .where('session_id', '=', session.id)
      .where('kind', '=', 'session.link_pull_request')
      .where(sql<string>`command->>'number'`, '=', String(number))
      .executeTakeFirst();
    // Reserve a command id on the action only for commands emitted by sync.
    await recordActions(tx, session.id, [record], null);
    recorded.add(actionId(record));
    if (existing !== undefined) return;
    const command = await this.commands.enqueue(tx, session.sandbox_id, {
      kind: 'session.link_pull_request',
      sessionId: session.id,
      requestId: null,
      origin: 'detected',
      number,
      title: cutToLength(secrets.redact(copy.title ?? ''), MAX_PULL_REQUEST_TITLE_LENGTH),
      draft: copy.draft ?? false,
      headRef: copy.head_ref ?? '',
      baseRef: copy.base_ref ?? '',
    });
    await tx
      .updateTable('pull_request_actions')
      .set({ command_id: command.commandId })
      .where('session_id', '=', session.id)
      .where('kind', '=', record.kind)
      .where('key', '=', record.key)
      .execute();
    outcome.sandboxId = session.sandbox_id;
  }

  /**
   * Reads the capabilities the session's runner announced.
   *
   * @param tx - Open transaction.
   * @param session - The session row.
   * @returns The capabilities; empty without a sandbox or before a runner connected.
   */
  private async capabilitiesOf(tx: Tx, session: SessionRow): Promise<string[]> {
    if (session.sandbox_id === null) return [];
    const sandbox = await tx
      .selectFrom('sandboxes')
      .select('runner_capabilities')
      .where('id', '=', session.sandbox_id)
      .executeTakeFirst();
    return sandbox?.runner_capabilities ?? [];
  }

  /**
   * Reads the automatic actions already recorded for a session.
   *
   * @param tx - Open transaction.
   * @param sessionId - Session id.
   * @returns The `actionId` of each.
   */
  private async recordedActions(tx: Tx, sessionId: string): Promise<Set<string>> {
    const rows = await tx
      .selectFrom('pull_request_actions')
      .select(['kind', 'key'])
      .where('session_id', '=', sessionId)
      .execute();
    return new Set(rows.map(actionId));
  }

  /**
   * Computes when a session's pull request is due next.
   *
   * @param session - The session row.
   * @param row - The time the copy last changed.
   * @param found - The copy just read, whether checks are running and whether a fix is in flight; null
   *   when no pull request is linked.
   * @param now - The clock.
   * @returns The time, or null to stop.
   */
  private nextTime(
    session: SessionRow,
    row: Pick<PullRequestRow, 'changed_at'>,
    found: { copy: PullRequestCopy; checksPending: boolean; inFlight: boolean } | null,
    now: Date,
  ): Date | null {
    const wait = syncPeriodMs({
      hostState: found?.copy.host_state ?? null,
      checksPending: found?.checksPending ?? false,
      mergeability: found?.copy.mergeability ?? null,
      autoFixInFlight: found?.inFlight ?? false,
      sessionEnded: isTerminalSessionStatus(session.status),
      sessionActiveAt: session.last_activity_at,
      changedAt: row.changed_at,
      now,
    });
    return wait === null ? null : new Date(now.getTime() + wait);
  }

  /**
   * Reacts to a signed webhook delivery of the git host: the pull requests
   * it is about are synced now.
   *
   * @remarks
   * The delivery is a hint, never data: nothing of its content is stored.
   * It selects rows of its repository by the pull request number, the head
   * commit or the branch it names, and the sync reads the git host as for
   * any other pull request. A row that was no longer scheduled (closed,
   * merged) is read once more. An event the server has no use for selects
   * nothing.
   *
   * @param event - Value of the `X-GitHub-Event` header.
   * @param payload - Parsed body of the delivery.
   * @returns How many sessions will be synced.
   */
  async handleWebhook(event: string, payload: unknown): Promise<number> {
    if (!(WEBHOOK_EVENTS as readonly string[]).includes(event)) return 0;
    const parsed = WebhookPayloadSchema.safeParse(payload);
    if (!parsed.success || parsed.data.repository === undefined) return 0;
    const body = parsed.data;
    const repository = parsed.data.repository;
    const numbers = [
      body.number,
      body.pull_request?.number,
      ...(body.check_run?.pull_requests ?? []).map((pull) => pull.number),
      ...(body.check_suite?.pull_requests ?? []).map((pull) => pull.number),
    ].filter((value) => value !== undefined);
    const commits = [
      body.pull_request?.head?.sha,
      body.check_run?.head_sha,
      body.check_suite?.head_sha,
      body.sha,
      body.after,
    ].filter((value) => value !== undefined);
    const branches = [
      body.pull_request?.head?.ref,
      body.check_run?.check_suite?.head_branch,
      body.check_suite?.head_branch,
      ...(body.branches ?? []).map((branch) => branch.name),
      body.ref?.startsWith('refs/heads/') === true ? body.ref.slice('refs/heads/'.length) : null,
    ].filter((value) => value !== undefined && value !== null);
    if (numbers.length === 0 && commits.length === 0 && branches.length === 0) return 0;

    const matched = await this.db
      .selectFrom('pull_requests as pr')
      .innerJoin('sessions as s', 's.id', 'pr.session_id')
      .select('pr.session_id')
      .where(sql<string>`lower(pr.repo_owner)`, '=', repository.owner.login.toLowerCase())
      .where(sql<string>`lower(pr.repo_name)`, '=', repository.name.toLowerCase())
      .where((eb) =>
        eb.or([
          ...(numbers.length === 0 ? [] : [eb('pr.number', 'in', numbers)]),
          ...(commits.length === 0 ? [] : [eb('pr.head_sha', 'in', commits)]),
          ...(branches.length === 0 ? [] : [eb('s.branch', 'in', branches)]),
        ]),
      )
      .execute();
    const sessionIds = matched.map((row) => row.session_id);
    await this.pullRequests.requestSync(this.db, sessionIds);
    if (sessionIds.length > 0) void this.tick();
    return sessionIds.length;
  }

  /**
   * Bus handler: events were appended for a session. When an automatic fix
   * is in flight for it, its log is read again shortly.
   *
   * @param sessionId - Session whose log grew.
   */
  private onSessionEvents(sessionId: string): void {
    if (!this.inFlight.has(sessionId) || this.projections.has(sessionId)) return;
    this.projections.set(
      sessionId,
      setTimeout(() => {
        this.projections.delete(sessionId);
        void this.projectAutoFix(sessionId).catch((error: unknown) => {
          this.logger.warn('automatic fix projection failed', { sessionId, error: String(error) });
        });
      }, PROJECTION_DEBOUNCE_MS),
    );
  }

  /**
   * Refreshes the automatic fix of every session that has one in flight,
   * from Postgres: recovers a lost signal, and a fix started by another
   * server instance.
   */
  private async projectInFlight(): Promise<void> {
    const rows = await this.db
      .selectFrom('pull_requests')
      .select('session_id')
      .where('auto_fix_command_id', 'is not', null)
      .execute();
    this.inFlight = new Set(rows.map((row) => row.session_id));
    for (const sessionId of this.inFlight) await this.projectAutoFix(sessionId);
  }

  /**
   * Projects the progress of a session's automatic fix prompt from its log
   * onto its row: `auto_fix_in_progress` while the prompt waits or runs, and
   * the end of the fix, after which the pull request is synced at once (the
   * next action may be due).
   *
   * @remarks
   * Public for tests. Besides the log (`autoFixProgress`), a fix ends when
   * its session ended, when its command was rejected or is gone, and when
   * an acknowledged command stays without its `user.message` for
   * {@link UNSEEN_PROMPT_TIMEOUT_MS}.
   *
   * @param sessionId - Session id.
   */
  async projectAutoFix(sessionId: string): Promise<void> {
    const result = await this.db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom('pull_requests')
        .select(['auto_fix_command_id', 'auto_fix_since_seq', 'auto_fix_in_progress'])
        .where('session_id', '=', sessionId)
        .forUpdate()
        .executeTakeFirst();
      if (row === undefined || row.auto_fix_command_id === null) return null;
      const commandId = row.auto_fix_command_id;
      const session = await tx
        .selectFrom('sessions')
        .select(['status', 'project_id'])
        .where('id', '=', sessionId)
        .executeTakeFirst();
      const command = await tx
        .selectFrom('runner_commands')
        .select(['status', 'acked_at'])
        .where('id', '=', commandId)
        .executeTakeFirst();
      const events = await tx
        .selectFrom('session_events')
        .select([
          'type',
          sql<string | null>`payload->>'commandId'`.as('commandId'),
          sql<string | null>`payload->>'turnId'`.as('turnId'),
        ])
        .where('session_id', '=', sessionId)
        .where('seq', '>', row.auto_fix_since_seq ?? 0)
        .where('type', 'in', [...AUTO_FIX_EVENT_TYPES])
        .orderBy('seq')
        .execute();
      let progress: AutoFixProgress = autoFixProgress(commandId, events);
      const waitedTooLong =
        progress === 'unseen' &&
        command?.status === 'acked' &&
        command.acked_at !== null &&
        Date.now() - command.acked_at.getTime() > UNSEEN_PROMPT_TIMEOUT_MS;
      if (
        session === undefined ||
        isTerminalSessionStatus(session.status) ||
        command === undefined ||
        command.status === 'rejected' ||
        waitedTooLong
      ) {
        progress = 'done';
      }
      const inProgress = progress === 'queued' || progress === 'running';
      if (progress !== 'done' && inProgress === row.auto_fix_in_progress) return null;
      await tx
        .updateTable('pull_requests')
        .set(
          progress === 'done'
            ? {
                auto_fix_command_id: null,
                auto_fix_since_seq: null,
                auto_fix_in_progress: false,
                next_sync_at: sql<Date>`greatest(now(), coalesce(not_before, now()))`,
                sync_requested_at: sql<Date>`clock_timestamp()`,
                updated_at: sql<Date>`now()`,
              }
            : { auto_fix_in_progress: inProgress, updated_at: sql<Date>`now()` },
        )
        .where('session_id', '=', sessionId)
        .execute();
      return { projectId: session?.project_id ?? null, done: progress === 'done' };
    });
    if (result === null) return;
    if (result.done) this.inFlight.delete(sessionId);
    this.pullRequests.notifyChanged(sessionId, result.projectId);
  }
}

/**
 * Tells whether the sync reads the git host for a session.
 *
 * @param session - The session row.
 * @param row - Its `pull_requests` row.
 * @returns True for a worker with a branch and a repository on a git host,
 *   that is not archived.
 */
function isFollowed(session: SessionRow, row: PullRequestRow): boolean {
  return (
    session.role === 'worker' &&
    session.branch !== null &&
    session.repo_url !== null &&
    session.archived_at === null &&
    row.repo_owner !== null &&
    row.repo_name !== null
  );
}

/**
 * Tells whether a failure of the git host means that the server's identity
 * lacks the permission for what it asked.
 *
 * @param error - The failure.
 * @returns True when the host refused the call (`forbidden`), or refused to
 *   issue the token for it: a `validation` failure of the token request,
 *   which the client's message names by its path.
 */
function isPermissionRefusal(error: GitHostError): boolean {
  return (
    error.kind === 'forbidden' ||
    (error.kind === 'validation' && error.message.includes('/access_tokens'))
  );
}

/**
 * Builds the columns that record a failed sync.
 *
 * @param kind - Failure category.
 * @param message - Reason; the git host client keeps credentials out of it.
 * @param now - The database's clock.
 * @returns The columns to update.
 */
function failure(kind: string, message: string, now: Date): Updateable<PullRequestsTable> {
  return {
    sync_error: cutToLength(secrets.redact(message), MAX_ERROR_LENGTH),
    sync_error_kind: kind,
    sync_error_at: now,
  };
}
