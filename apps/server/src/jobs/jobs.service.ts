import { Inject, Injectable } from '@nestjs/common';
import { PgBoss, type Job, type SendOptions } from 'pg-boss';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { type DbOrTx, pgBossAdapter } from '../db/database.js';
import { JsonLogger, LOGGER } from '../common/logger.js';

/** Payloads of every background job, by queue name. */
export interface JobPayloads {
  /** Create and start the container of a sandbox. */
  'sandbox.provision': { sandboxId: string };
  /** Stop a session's sandbox after a stop request. */
  'sandbox.stop': { sandboxId: string; sessionId: string; reason: 'user' };
}

/** Name of a job queue. */
export type JobName = keyof JobPayloads;

/** Queue settings: retries cover server crashes in the middle of a job. */
const QUEUES: Record<JobName, { retryLimit: number; expireInSeconds: number }> = {
  'sandbox.provision': { retryLimit: 3, expireInSeconds: 300 },
  'sandbox.stop': { retryLimit: 5, expireInSeconds: 300 },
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
    const boss = new PgBoss({ connectionString: this.config.databaseUrl, max: 4 });
    boss.on('error', (error: unknown) => {
      this.logger.error('pg-boss error', { error: String(error) });
    });
    await boss.start();
    for (const [name, options] of Object.entries(QUEUES)) {
      await boss.createQueue(name, { ...options, retryBackoff: true, retryDelay: 2 });
    }
    this.boss = boss;
  }

  /**
   * Registers a handler for a queue. Each job is handled individually.
   *
   * @param name - Queue name.
   * @param handler - Called once per job; throw to fail (and retry) the job.
   * @throws Error when called before {@link start}.
   */
  async work<N extends JobName>(
    name: N,
    handler: (data: JobPayloads[N], job: Job<JobPayloads[N]>) => Promise<void>,
  ): Promise<void> {
    await this.requireBoss().work<JobPayloads[N]>(
      name,
      { batchSize: 1, pollingIntervalSeconds: 0.5 },
      async (jobs: Job<JobPayloads[N]>[]) => {
        for (const job of jobs) await handler(job.data, job);
      },
    );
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

  /** Stops workers gracefully (waits for running jobs, bounded) and closes the pool. */
  async stop(): Promise<void> {
    const boss = this.boss;
    this.boss = null;
    await boss?.stop({ graceful: true, timeout: 10_000 });
  }

  private requireBoss(): PgBoss {
    if (this.boss === null) throw new Error('JobsService is not started');
    return this.boss;
  }
}
