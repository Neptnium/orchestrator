import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import {
  PgBoss,
  type Job,
  type JobWithMetadata,
  type SendOptions,
  type Schedule,
  type PreviewScheduleOptions,
} from 'pg-boss';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { type DbOrTx, type Tx, pgBossAdapter } from '../db/database.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { withShortLivedClient } from '../db/short-lived-client.js';

/** Payloads of every background job, by queue name. */
export interface JobPayloads {
  /** Send a notification to one specific version of a browser subscription. */
  'notifications.push': { notificationId: string; subscriptionId: string; revision: string };
  /** Send a notification to one version of an external chat destination. */
  'notifications.chat': { notificationId: string; destinationId: string };
  /** Repair notification counts above the retention limit. */
  'notifications.retain': Record<string, never>;
  /** Create and start the container of a sandbox. */
  'sandbox.provision': { sandboxId: string; resume?: boolean };
  /**
   * Removes a reset sandbox's old container and workspace, then provisions
   * it. Its own queue: only servers that know resets claim it.
   */
  'sandbox.reset': { sandboxId: string };
  /** Applies a granted resize or settles an unattended request. */
  'sandbox.resources': {
    requestId: string;
    sandboxId: string;
    stage: 'apply' | 'expire' | 'recover';
  };
  'sandbox.sleep': { sandboxId: string; sessionId: string; commandId: string };
  /** Record a scheduled firing. */
  'automation.run': { automationId: string };
  /** Launch a recorded run and queue its prompt. */
  'automation.launch': { runId: string };
  /** Offer an observed event to the event automations of its project (`automation_events` row). */
  'automation.event': { projectId: string; eventId: string };
  /**
   * Read a GitHub issue named by a signed `issues` delivery and record
   * `issue.opened` or `issue.labeled` for the project (`TaskSyncService`).
   */
  'task_sync.issue_event': {
    projectId: string;
    /** GitHub issue reference, `number:id`. */
    reference: string;
    action: 'opened' | 'labeled';
    label: string | null;
  };
  /**
   * Delete firing receipts no delivery can still need, and old observed events
   * with their receipts (`AutomationRunsService.pruneFirings`, `AutomationEventsService.prune`).
   */
  'automations.retain': Record<string, never>;
  /** Drain a stopping session, or clean up after ingest failed it (history budget, clock skew). */
  'sandbox.stop': {
    sandboxId: string;
    sessionId: string;
    reason:
      | 'user'
      | 'driver_failed'
      | 'history_budget'
      | 'clock_skew'
      | 'workspace_unavailable'
      | 'agent_account_revoked'
      | 'session_failed';
  };
  /** Stop the source once the successor is ready. */
  'session.continue': { successorId: string };
  /** Expire an unanswered teammate invitation. */
  'session.handoff_expire': { sessionId: string; handoffId: string };
  /** Reconcile a finished review or scan for incomplete lifecycle work. */
  'reviews.reconcile': { stage: 'scan' } | { stage: 'recover' | 'effects' | 'stop'; runId: string };
  /** Open the pull request an agent asked for: the `pull_request.requested` event at `seq`. */
  'pull_request.open': { sessionId: string; seq: number };
  /** Read the pull request of a session on the git host (`PullRequestSyncService`). */
  'pull_request.sync': { sessionId: string };
  /** Delete attachments nothing will use, with their blobs (`AttachmentRetentionService`). */
  'attachments.retain': Record<string, never>;
  /**
   * Check source control connections with the provider (`SourceControlService`):
   * `scan`, every connection not checked for an hour; or one connection.
   */
  'source_control.check': { stage: 'scan' } | { connectionId: string };
  /**
   * Delete removed source control connections whose sandbox tokens are
   * settled (`SourceControlService`): every one, or one.
   */
  'source_control.cleanup': { stage: 'scan' } | { connectionId: string };
  /** Revoke an individual sandbox git credential (`git_credential_issuances` row). */
  'sandbox_token.revoke': { issuanceId: string };
  /** Delete model gateway tokens that no longer hold and usage rows past retention (`ModelGatewayService`). */
  'model_gateway.retain': Record<string, never>;
  /** Applies lifecycle deadlines to database records. */
  'data.retain': Record<string, never>;
  /** Retries external lifecycle resource deletion. */
  'data.cleanup': Record<string, never>;
  /** Produces one data archive. */
  'data.export': { exportId: string };
  /** Regenerate dirty usage buckets and offer monthly threshold notifications. */
  'usage.rollup': Record<string, never>;
  /** Delete audit events older than `ORCH_AUDIT_RETENTION_DAYS` (`AuditService.prune`). */
  'audit.retain': Record<string, never>;
  /** Scan for stale catalogs or refresh the reserved account. */
  'agent_catalog.refresh': { stage: 'scan' } | { accountId: string; requestId: string };
}

/** Name of a job queue. */
export type JobName = keyof JobPayloads;

/** Job counts of one queue, as pg-boss last counted them (its monitor, every minute). */
export interface QueueCounts {
  /** Queue name. */
  name: string;
  /** Jobs waiting: ready now, deferred to later or blocked. */
  queued: number;
  /** Of the queued ones, those deferred to a later time. */
  deferred: number;
  /** Jobs being handled. */
  active: number;
  /** Failed jobs still retained (a rolling count, bounded by retention). */
  failed: number;
}

/**
 * Seconds an attempt of `sandbox.stop` may run; a session with cleanup
 * steps gets their time limits on top (`CommandsService.requestStop`).
 */
export const SANDBOX_STOP_EXPIRE_IN_SECONDS = 300;

/**
 * Queue settings: retries cover server crashes in the middle of a job. A
 * queue's own `retryDelay` and `retryDelayMax` (seconds) replace the default
 * backoff (2 s doubling, no cap).
 */
const QUEUES: Record<
  JobName,
  { retryLimit: number; expireInSeconds: number; retryDelay?: number; retryDelayMax?: number }
> = {
  'notifications.push': { retryLimit: 4, expireInSeconds: 30 },
  'notifications.chat': { retryLimit: 4, expireInSeconds: 30 },
  'notifications.retain': { retryLimit: 3, expireInSeconds: 120 },
  'automation.run': { retryLimit: 5, expireInSeconds: 30 },
  'automation.launch': { retryLimit: 5, expireInSeconds: 30 },
  'automation.event': { retryLimit: 5, expireInSeconds: 60 },
  // Until GitHub answers again: 30 s doubling to 15 minutes, about 5 hours.
  'task_sync.issue_event': {
    retryLimit: 20,
    expireInSeconds: 60,
    retryDelay: 30,
    retryDelayMax: 900,
  },
  'automations.retain': { retryLimit: 3, expireInSeconds: 120 },
  'sandbox.provision': { retryLimit: 3, expireInSeconds: 300 },
  'sandbox.resources': { retryLimit: 4, expireInSeconds: 45 },
  'sandbox.reset': { retryLimit: 3, expireInSeconds: 300 },
  'sandbox.sleep': { retryLimit: 3, expireInSeconds: 60 },
  'sandbox.stop': { retryLimit: 5, expireInSeconds: SANDBOX_STOP_EXPIRE_IN_SECONDS },
  'session.continue': { retryLimit: 5, expireInSeconds: 60 },
  'session.handoff_expire': { retryLimit: 5, expireInSeconds: 60 },
  'reviews.reconcile': { retryLimit: 5, expireInSeconds: 60 },
  // Also retried while the git host fails: about 2, 4 and 8 seconds apart.
  'pull_request.open': { retryLimit: 3, expireInSeconds: 180 },
  'pull_request.sync': { retryLimit: 2, expireInSeconds: 120 },
  'attachments.retain': { retryLimit: 3, expireInSeconds: 120 },
  'source_control.check': { retryLimit: 2, expireInSeconds: 600 },
  'source_control.cleanup': { retryLimit: 5, expireInSeconds: 300 },
  'data.retain': { retryLimit: 3, expireInSeconds: 300 },
  'data.cleanup': { retryLimit: 3, expireInSeconds: 300 },
  'data.export': { retryLimit: 2, expireInSeconds: 600 },
  'audit.retain': { retryLimit: 3, expireInSeconds: 600 },
  // Until the provider settles it, at most until the token's own expiry
  // (about 26 hours): 30 s doubling to 15 minutes.
  'sandbox_token.revoke': {
    retryLimit: 200,
    expireInSeconds: 120,
    retryDelay: 30,
    retryDelayMax: 900,
  },
  'model_gateway.retain': { retryLimit: 3, expireInSeconds: 300 },
  'agent_catalog.refresh': { retryLimit: 2, expireInSeconds: 60 },
  'usage.rollup': { retryLimit: 3, expireInSeconds: 300 },
};

/**
 * Background jobs on pg-boss (Postgres-backed queue).
 *
 * @remarks
 * Jobs are durable rows: a job enqueued in the same transaction as the rows
 * it acts on (via the `db` option) cannot be lost, and a job interrupted by a
 * server restart is retried. Handlers must be idempotent.
 */
@Injectable()
export class JobsService {
  private boss: PgBoss | null = null;
  private readonly logger: JsonLogger;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('jobs');
  }

  /**
   * Starts pg-boss (installs or migrates its schema) and creates the queues.
   *
   * @throws Error when the database is unreachable.
   */
  async start(): Promise<void> {
    const boss = new PgBoss({
      connectionString: this.config.databaseUrl,
      max: 4,
      // pg-boss makes the job spans itself (send, process, complete) with the
      // global tracer provider, and stores the trace context on each job so
      // the span that handles it continues the trace that queued it.
      openTelemetry: this.config.tracing === null ? { enabled: false } : { propagateContext: true },
    });
    boss.on('error', (error: unknown) => {
      this.logger.error('pg-boss error', { error: String(error) });
    });
    await boss.start();
    for (const [name, options] of Object.entries(QUEUES)) {
      await boss.createQueue(name, { retryBackoff: true, retryDelay: 2, ...options });
    }
    await boss.schedule('notifications.retain', '17 * * * *', {});
    await boss.schedule('attachments.retain', '*/5 * * * *', {});
    await boss.schedule('automations.retain', '43 * * * *', {});
    await boss.schedule('source_control.check', '*/15 * * * *', { stage: 'scan' });
    await boss.schedule('source_control.cleanup', '*/15 * * * *', { stage: 'scan' });
    await boss.schedule('model_gateway.retain', '29 * * * *', {});
    await boss.schedule('data.retain', '* * * * *', {});
    await boss.schedule('data.cleanup', '* * * * *', {});
    await boss.schedule('usage.rollup', '* * * * *', {});
    await boss.schedule('audit.retain', '29 * * * *', {});
    await boss.schedule('agent_catalog.refresh', '*/10 * * * *', { stage: 'scan' });
    this.boss = boss;
  }

  /**
   * Registers a handler for a queue. Each job is handled individually.
   *
   * @param name - Queue name.
   * @param handler - Called once per job; throw to fail (and retry) the job.
   * @param concurrency - Maximum handlers for the queue on this server.
   * @throws Error when called before {@link start}.
   */
  async work<N extends JobName>(
    name: N,
    handler: (data: JobPayloads[N], job: JobWithMetadata<JobPayloads[N]>) => Promise<void>,
    concurrency = 1,
  ): Promise<void> {
    const options = {
      batchSize: 1,
      localConcurrency: concurrency,
      pollingIntervalSeconds: 0.5,
      includeMetadata: true,
    } as const;
    await this.requireBoss().work<JobPayloads[N], unknown, typeof options>(
      name,
      options,
      async (jobs) => {
        for (const job of jobs) await handler(job.data, job);
      },
    );
  }

  /**
   * Builds a cancellation signal bounded by the attempt's Postgres deadline.
   * @param db - Connection or transaction.
   * @param job - Claimed attempt.
   * @returns A signal that also propagates pg-boss cancellation.
   * @throws Error when the claim is no longer active.
   */
  async attemptSignal(db: DbOrTx, job: Job<unknown>): Promise<AbortSignal> {
    const remaining = await this.assertActive(db, job, job.signal);
    return AbortSignal.any([job.signal, AbortSignal.timeout(remaining)]);
  }

  /**
   * Checks the persisted claim immediately before a lifecycle side effect.
   * @param db - Connection or transaction.
   * @param job - Claimed attempt.
   * @param signal - Attempt cancellation and deadline signal.
   * @returns Whole milliseconds left before expiry, according to Postgres.
   * @throws Error when the claim was revoked or expired.
   */
  async assertActive(db: DbOrTx, job: Job<unknown>, signal: AbortSignal): Promise<number> {
    signal.throwIfAborted();
    const [current] = await this.requireBoss().findJobs(job.name, {
      id: job.id,
      db: pgBossAdapter(db),
    });
    if (current?.state !== 'active' || current.retryCount !== job.retryCount) {
      throw new Error('Job claim is no longer active');
    }
    const deadline = new Date(current.startedOn.getTime() + current.expireInSeconds * 1000);
    const { rows } = await sql<{ remaining: number }>`
      select floor(extract(epoch from (${deadline}::timestamptz - clock_timestamp())) * 1000)
        ::double precision as remaining
    `.execute(db);
    const remaining = rows[0]?.remaining ?? 0;
    signal.throwIfAborted();
    if (remaining <= 0) throw new Error('Job claim expired');
    return remaining;
  }

  /**
   * Settles this exact active attempt in the same transaction as its writes.
   * @param db - Transaction containing the lifecycle updates.
   * @param job - Claimed attempt.
   * @param signal - Attempt cancellation and deadline signal.
   * @throws Error to roll back the updates if the claim was lost.
   */
  async complete(db: Tx, job: Job<unknown>, signal: AbortSignal): Promise<void> {
    await this.assertActive(db, job, signal);
    const result = await this.requireBoss().complete(job.name, [job], null, {
      db: pgBossAdapter(db),
    });
    signal.throwIfAborted();
    if (result.affected !== 1) throw new Error('Job claim is no longer active');
  }

  /**
   * Checks whether a lifecycle request still has queue work to do.
   * @param db - Connection or transaction.
   * @param name - Queue name.
   * @param key - The request's singleton key.
   * @returns True while a job is queued, active or waiting to retry.
   */
  async hasPending(db: DbOrTx, name: JobName, key: string): Promise<boolean> {
    const jobs = await this.requireBoss().findJobs(name, { key, db: pgBossAdapter(db) });
    return jobs.some(({ state }) => state === 'created' || state === 'retry' || state === 'active');
  }

  /**
   * Enqueues a job, optionally inside the caller's transaction.
   *
   * @param name - Queue name.
   * @param data - Payload.
   * @param options - `db` to enqueue within a transaction, plus pg-boss send options.
   * @returns The job id, or null when a singleton key deduplicated it.
   * @throws Error when called before {@link start}.
   */
  async send<N extends JobName>(
    name: N,
    data: JobPayloads[N],
    options: { db?: DbOrTx } & Omit<SendOptions, 'db'> = {},
  ): Promise<string | null> {
    const { db, ...rest } = options;
    return this.requireBoss().send(name, data, {
      ...rest,
      ...(db === undefined ? {} : { db: pgBossAdapter(db) }),
    });
  }

  /**
   * Upserts a schedule inside the transaction that defines the automation.
   * @param db - Connection or transaction.
   * @param id - Automation id and schedule key.
   * @param cron - Cron expression.
   * @param tz - IANA time zone.
   */
  async scheduleAutomation(db: DbOrTx, id: string, cron: string, tz: string): Promise<void> {
    await this.requireBoss().schedule(
      'automation.run',
      cron,
      { automationId: id },
      {
        tz,
        key: id,
        db: pgBossAdapter(db),
      },
    );
  }

  /**
   * Removes an automation schedule transactionally.
   * @param db - Connection or transaction.
   * @param id - Schedule key.
   */
  async unscheduleAutomation(db: DbOrTx, id: string): Promise<void> {
    await this.requireBoss().unschedule('automation.run', id, { db: pgBossAdapter(db) });
  }

  /**
   * Lists the scheduler's automation schedules after a cursor.
   * @param after - Last schedule of the previous page.
   * @returns A page from pg-boss.
   */
  async automationSchedules(after?: Schedule): Promise<Schedule[]> {
    return this.requireBoss().getSchedules('automation.run', undefined, {
      limit: 500,
      ...(after === undefined ? {} : { after }),
    });
  }

  /**
   * Computes future occurrences with the scheduler's parser.
   * @param cron - Cron expression.
   * @param options - Time zone, reference time and count.
   * @returns Upcoming firing times.
   */
  previewSchedule(cron: string, options: PreviewScheduleOptions): Date[] {
    return this.requireBoss().previewSchedule(cron, options);
  }

  /**
   * Reads the job counts of the server's queues, as pg-boss's monitor last
   * stored them in its `queue` table.
   *
   * @remarks
   * On a short-lived connection of its own (`withShortLivedClient`), not
   * through pg-boss, whose API has no deadline and whose four connections
   * run the workers. The columns are those `getQueues()` reads, in the
   * schema of the exact pg-boss version pinned.
   *
   * @param timeoutMs - Limit of connecting and of the query.
   * @returns One entry per queue.
   * @throws Error when the database does not answer in time.
   */
  queueCounts(timeoutMs: number): Promise<QueueCounts[]> {
    return withShortLivedClient(this.config.databaseUrl, timeoutMs, async (client) => {
      const { rows } = await client.query<QueueCounts>(
        `select name, queued_count as queued, deferred_count as deferred,
           active_count as active, failed_count as failed
         from pgboss.queue where name = any($1::text[]) order by name`,
        [Object.keys(QUEUES)],
      );
      return rows;
    });
  }

  /** Stops workers gracefully (waits for running jobs, bounded) and closes the pool. */
  async stop(): Promise<void> {
    const boss = this.boss;
    await boss?.stop({ graceful: true, timeout: 10_000 });
    this.boss = null;
  }

  private requireBoss(): PgBoss {
    if (this.boss === null) throw new Error('JobsService is not started');
    return this.boss;
  }
}
