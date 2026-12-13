import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import { SANDBOX_STATUSES, SESSION_STATUSES } from '@app/protocol';
import { sql } from 'kysely';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, poolStats } from '../db/database.js';
import { JobsService } from '../jobs/jobs.service.js';
import { Metrics } from './metrics.js';

/** Longest a scrape waits for one source (Postgres, pg-boss) before leaving it out. */
export const COLLECT_TIMEOUT_MS = 5_000;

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
  private readonly tokenDigest: Buffer | null;
  private readonly logger: JsonLogger;

  constructor(
    @Inject(Metrics) private readonly metrics: Metrics,
    @Inject(DATABASE) private readonly db: Db,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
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
   * @returns The Prometheus text.
   */
  async render(): Promise<MetricsPayload> {
    await Promise.all([
      this.collect('database', () => this.collectDatabase()),
      this.collect('jobs', () => this.collectJobs()),
    ]);
    this.collectPool();
    return {
      contentType: this.metrics.registry.contentType,
      body: await this.metrics.registry.metrics(),
    };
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
   * Reads one source; on failure or timeout its gauges are left out of this
   * scrape and the failure is counted.
   *
   * @param source - Name of the source, the label of the error counter.
   * @param read - Sets the source's gauges.
   */
  private async collect(source: 'database' | 'jobs', read: () => Promise<void>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        read(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`timed out after ${COLLECT_TIMEOUT_MS.toString()} ms`));
          }, COLLECT_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      this.metrics.collectionErrors.inc({ source });
      if (source === 'database') {
        this.metrics.sandboxes.reset();
        this.metrics.sessions.reset();
        this.metrics.outboxPending.reset();
        this.metrics.outboxOldestAge.reset();
      } else {
        this.metrics.jobs.reset();
      }
      this.logger.debug('metrics source unavailable', { source, error: String(error) });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Sandboxes and sessions by status, and the runner command outbox. */
  private async collectDatabase(): Promise<void> {
    const { counts, outbox } = await this.db.transaction().execute(async (tx) => {
      await sql`set local statement_timeout = ${sql.lit(COLLECT_TIMEOUT_MS)}`.execute(tx);
      const counts = await sql<{ kind: 'sandbox' | 'session'; status: string; n: number }>`
        select 'sandbox' as kind, status, count(*)::int as n from sandboxes group by status
        union all
        select 'session' as kind, status, count(*)::int as n from sessions group by status
      `.execute(tx);
      const outbox = await sql<{ pending: number; oldest: number | null }>`
        select count(*)::int as pending,
          extract(epoch from (clock_timestamp() - min(created_at)))::float8 as oldest
        from runner_commands where status = 'pending'
      `.execute(tx);
      return { counts: counts.rows, outbox: outbox.rows[0] };
    });
    // Every known status, at zero when no row has it: a series that comes
    // and goes is hard to graph and to alert on.
    const sandboxes = new Map<string, number>(SANDBOX_STATUSES.map((status) => [status, 0]));
    const sessions = new Map<string, number>(SESSION_STATUSES.map((status) => [status, 0]));
    for (const { kind, status, n } of counts) {
      const target = kind === 'sandbox' ? sandboxes : sessions;
      if (target.has(status)) target.set(status, n);
    }
    this.metrics.sandboxes.reset();
    for (const [status, n] of sandboxes) this.metrics.sandboxes.set({ status }, n);
    this.metrics.sessions.reset();
    for (const [status, n] of sessions) this.metrics.sessions.set({ status }, n);
    this.metrics.outboxPending.set(outbox?.pending ?? 0);
    this.metrics.outboxOldestAge.set(Math.max(outbox?.oldest ?? 0, 0));
  }

  /** Job counts of the server's queues. */
  private async collectJobs(): Promise<void> {
    const queues = await this.jobs.queueCounts();
    this.metrics.jobs.reset();
    for (const queue of queues) {
      for (const state of ['queued', 'deferred', 'active', 'failed'] as const) {
        this.metrics.jobs.set({ queue: queue.name, state }, queue[state]);
      }
    }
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
