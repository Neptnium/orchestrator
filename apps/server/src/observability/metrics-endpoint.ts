import { AllowedHosts } from '../common/allowed-hosts.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import { SANDBOX_STATUSES, SESSION_STATUSES } from '@app/protocol';
import { Gauge, Registry } from 'prom-client';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, poolStats } from '../db/database.js';
import { withShortLivedClient } from '../db/short-lived-client.js';
import { JobsService, type QueueCounts } from '../jobs/jobs.service.js';
import { Metrics } from './metrics.js';

/** Longest a scrape waits for one source (Postgres, pg-boss) before leaving it out. */
export const COLLECT_TIMEOUT_MS = 5_000;

/** Limit of connecting and of each query of a source's read (twice that in all). */
const READ_TIMEOUT_MS = 2_000;

/** A source read at scrape time. */
type Source = 'database' | 'jobs';

/** What one scrape read from Postgres. */
interface DatabaseReadings {
  sandboxes: Map<string, number>;
  sessions: Map<string, number>;
  outboxPending: number;
  outboxOldestAge: number;
}

/** A serialised scrape. */
export interface MetricsPayload {
  /** `Content-Type` of the body (Prometheus text format). */
  contentType: string;
  /** The metrics. */
  body: string;
}

/**
 * Collects and serves the Prometheus metrics.
 *
 * @remarks
 * Gauges that describe the installation (sandboxes and sessions by status,
 * the command outbox, job queues) are read at scrape time, so nothing is
 * kept in memory between scrapes and every instance reports what Postgres
 * says. Each source is read on its own with a time limit: a source that
 * fails or is slow is left out of that scrape (and counted in
 * `orch_metrics_collection_errors_total`), the rest is still served.
 *
 * Two ways to serve them, both off by default (`MetricsConfig`): a listener
 * of its own (`GET /metrics`), and `GET /api/metrics` on the main listener
 * (`MetricsController`), which needs the bearer token.
 */
@Injectable()
export class MetricsEndpoint {
  private server: Server | null = null;
  /** The read of each source in progress, which every scrape arriving meanwhile shares. */
  private readonly reading = new Map<Source, Promise<unknown>>();
  private readonly tokenDigest: Buffer | null;
  private readonly logger: JsonLogger;

  constructor(
    @Inject(Metrics) private readonly metrics: Metrics,
    @Inject(DATABASE) private readonly db: Db,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
    @Inject(AllowedHosts) private readonly hosts: AllowedHosts,
  ) {
    this.logger = logger.child('metrics');
    const token = config.metrics?.token ?? null;
    this.tokenDigest = token === null ? null : digest(token);
  }

  /**
   * Whether `GET /api/metrics` exists on the main listener: only with a token.
   *
   * @returns True when a token is configured.
   */
  servedOnMainListener(): boolean {
    return this.tokenDigest !== null;
  }

  /**
   * Checks the `Authorization` header of a scrape, in constant time.
   *
   * @param header - The header, if any.
   * @returns True when no token is configured, or the header carries it as a bearer token.
   */
  authorized(header: string | undefined): boolean {
    if (this.tokenDigest === null) return true;
    const match = /^Bearer[ ]+(\S+)\s*$/i.exec(header ?? '');
    if (match?.[1] === undefined) return false;
    return timingSafeEqual(digest(match[1]), this.tokenDigest);
  }

  /**
   * Reads the scrape-time sources and serialises every metric.
   *
   * @remarks
   * The installation gauges are built for this scrape only, from what this
   * scrape read: a source that failed or missed its deadline has no sample
   * at all (never a stale value or a zero), and overlapping scrapes, or a
   * read that ends after its deadline, cannot change each other's values.
   *
   * @returns The Prometheus text.
   */
  async render(): Promise<MetricsPayload> {
    const [database, queues] = await Promise.all([
      this.read('database', () => this.readDatabase()),
      this.read('jobs', () => this.jobs.queueCounts(READ_TIMEOUT_MS)),
    ]);
    const scrape = new Registry();
    if (database !== null) addDatabaseGauges(scrape, database);
    if (queues !== null) addJobGauges(scrape, queues);
    this.collectPool();
    const registry = Registry.merge([this.metrics.registry, scrape]);
    return { contentType: registry.contentType, body: await registry.metrics() };
  }

  /**
   * Starts the separate metrics listener, when one is configured.
   *
   * @returns The URL it listens on, or null when there is none.
   * @throws Error when the address cannot be bound.
   */
  async start(): Promise<string | null> {
    const listener = this.config.metrics?.listener ?? null;
    if (listener === null) return null;
    const server = createServer((request, response) => {
      void this.serve(request, response);
    });
    server.on('clientError', (_error, socket) => {
      socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(listener.port, listener.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (error) => {
      this.logger.warn('metrics listener error', { error: error.message });
    });
    this.server = server;
    const { address, family, port } = server.address() as AddressInfo;
    const host = family === 'IPv6' ? `[${address}]` : address;
    const url = `http://${host}:${port.toString()}/metrics`;
    this.logger.info('metrics listener started', { url, token: this.tokenDigest !== null });
    return url;
  }

  /** Stops the separate listener and closes its connections. */
  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }

  /**
   * Answers one request of the separate listener: `GET /metrics` only.
   *
   * @param request - The request.
   * @param response - The response.
   */
  private async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (!this.hosts.allows(request)) {
      this.hosts.refuse(request, response);
      return;
    }
    const path = URL.parse(request.url ?? '/', 'http://localhost')?.pathname;
    if (path !== '/metrics' || (request.method !== 'GET' && request.method !== 'HEAD')) {
      response.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found\n');
      return;
    }
    if (!this.authorized(request.headers.authorization)) {
      response
        .writeHead(401, { 'Content-Type': 'text/plain', 'WWW-Authenticate': 'Bearer' })
        .end('Unauthorized\n');
      return;
    }
    try {
      const { contentType, body } = await this.render();
      response.writeHead(200, { 'Content-Type': contentType });
      response.end(request.method === 'HEAD' ? undefined : body);
    } catch (error) {
      this.logger.warn('metrics scrape failed', { error: String(error) });
      if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'text/plain' });
      response.end('Metrics unavailable\n');
    }
  }

  /**
   * Reads one source within {@link COLLECT_TIMEOUT_MS}; on failure or timeout
   * the failure is counted and the source is left out of this scrape.
   *
   * @remarks
   * At most one read per source is in progress: a scrape that arrives while
   * one runs, even one past its deadline, shares it instead of starting
   * another, so slow sources never pile up reads (and connections).
   *
   * @param source - Name of the source, the label of the error counter.
   * @param read - Reads the source.
   * @returns What it read, or null.
   */
  private async read<T>(source: Source, read: () => Promise<T>): Promise<T | null> {
    let current = this.reading.get(source) as Promise<T> | undefined;
    if (current === undefined) {
      const started = read().finally(() => {
        if (this.reading.get(source) === started) this.reading.delete(source);
      });
      this.reading.set(source, started);
      current = started;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        current,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`timed out after ${COLLECT_TIMEOUT_MS.toString()} ms`));
          }, COLLECT_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      this.metrics.collectionErrors.inc({ source });
      this.logger.debug('metrics source unavailable', { source, error: String(error) });
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Counts sandboxes and sessions by status, and reads the command outbox,
   * on a short-lived connection of its own: never one of the pool the
   * application's requests use (`withShortLivedClient`).
   *
   * @returns The readings.
   */
  private readDatabase(): Promise<DatabaseReadings> {
    return withShortLivedClient(this.config.databaseUrl, READ_TIMEOUT_MS, async (client) => {
      const counts = await client.query<{ kind: 'sandbox' | 'session'; status: string; n: number }>(
        `select 'sandbox' as kind, status, count(*)::int as n from sandboxes group by status
         union all
         select 'session' as kind, status, count(*)::int as n from sessions group by status`,
      );
      const outbox = await client.query<{ pending: number; oldest: number | null }>(
        `select count(*)::int as pending,
           extract(epoch from (clock_timestamp() - min(created_at)))::float8 as oldest
         from runner_commands where status = 'pending'`,
      );
      // Every known status, at zero when no row has it: a series that comes
      // and goes is hard to graph and to alert on.
      const sandboxes = new Map<string, number>(SANDBOX_STATUSES.map((status) => [status, 0]));
      const sessions = new Map<string, number>(SESSION_STATUSES.map((status) => [status, 0]));
      for (const { kind, status, n } of counts.rows) {
        const target = kind === 'sandbox' ? sandboxes : sessions;
        if (target.has(status)) target.set(status, n);
      }
      const row = outbox.rows[0];
      return {
        sandboxes,
        sessions,
        outboxPending: row?.pending ?? 0,
        outboxOldestAge: Math.max(row?.oldest ?? 0, 0),
      };
    });
  }

  /** Connections of the Postgres pool (from memory: never fails). */
  private collectPool(): void {
    const pool = poolStats(this.db);
    if (pool === null) return;
    this.metrics.dbPoolConnections.set({ state: 'idle' }, pool.idle);
    this.metrics.dbPoolConnections.set({ state: 'in_use' }, pool.total - pool.idle);
    this.metrics.dbPoolWaiting.set(pool.waiting);
    this.metrics.dbPoolMax.set(pool.max);
  }
}

/**
 * Hashes a token, so that comparisons take the same time whatever its length.
 *
 * @param token - Token text.
 * @returns Its SHA-256.
 */
function digest(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/**
 * Adds the gauges read from Postgres to a scrape's registry.
 *
 * @param registry - The registry of this scrape.
 * @param readings - What the scrape read.
 */
function addDatabaseGauges(registry: Registry, readings: DatabaseReadings): void {
  const registers = [registry];
  const sandboxes = new Gauge({
    name: 'orch_sandboxes',
    help: 'Sandboxes by status, read from Postgres at scrape time.',
    labelNames: ['status'],
    registers,
  });
  for (const [status, n] of readings.sandboxes) sandboxes.set({ status }, n);
  const sessions = new Gauge({
    name: 'orch_sessions',
    help: 'Sessions by status, read from Postgres at scrape time.',
    labelNames: ['status'],
    registers,
  });
  for (const [status, n] of readings.sessions) sessions.set({ status }, n);
  new Gauge({
    name: 'orch_runner_command_outbox_pending',
    help: 'Runner commands waiting for an acknowledgement, read from Postgres at scrape time.',
    registers,
  }).set(readings.outboxPending);
  new Gauge({
    name: 'orch_runner_command_outbox_oldest_age_seconds',
    help: 'Age of the oldest pending runner command (0 when none), read from Postgres at scrape time.',
    registers,
  }).set(readings.outboxOldestAge);
}

/**
 * Adds the job gauges to a scrape's registry.
 *
 * @param registry - The registry of this scrape.
 * @param queues - The queue counts this scrape read.
 */
function addJobGauges(registry: Registry, queues: QueueCounts[]): void {
  const jobs = new Gauge({
    name: 'orch_jobs',
    help: "Background jobs by queue and state, from pg-boss's counts (refreshed every minute).",
    labelNames: ['queue', 'state'],
    registers: [registry],
  });
  for (const queue of queues) {
    for (const state of ['queued', 'deferred', 'active', 'failed'] as const) {
      jobs.set({ queue: queue.name, state }, queue[state]);
    }
  }
}
