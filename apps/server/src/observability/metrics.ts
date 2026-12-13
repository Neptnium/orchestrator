import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';

/** HTTP methods kept as a label value; any other one is counted as `OTHER`. */
const HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/** Upper bounds of the HTTP latency buckets, in seconds. */
const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 120];

/** Why the browser relay did not pass a runner's frame on (`orch_browser_relay_frames_dropped_total`). */
export type FrameDropReason = 'rate_limited' | 'viewer_busy' | 'unexpected';

/** Result of one Web Push delivery attempt (`orch_notification_deliveries_total`). */
export type PushDeliveryOutcome = 'delivered' | 'expired' | 'rejected' | 'failed';

/**
 * The server's Prometheus instruments, in a registry of their own.
 *
 * @remarks
 * One instance per server (`AppModule`), so several servers in one process
 * (the integration tests) never share or re-register a metric. Label values
 * are low-cardinality enums only: route templates, status codes, protocol
 * enum values; never an id, a path or a repository. Counters count on this
 * instance; gauges read from Postgres (`MetricsEndpoint`) report the whole
 * installation, so with several instances aggregate them with `max`, not
 * `sum`. Counting is a map lookup and an addition: the instruments are
 * always there, and only exposing them is configured.
 */
export class Metrics {
  /** The registry the instruments are in; serialised by `MetricsEndpoint`. */
  readonly registry = new Registry();

  /** HTTP requests answered, by method, route template and status code. */
  readonly httpRequests: Counter<'method' | 'route' | 'status'>;
  /** HTTP request latency, by method, route template and status class. */
  readonly httpDuration: Histogram<'method' | 'route' | 'status_class'>;
  /** Runner WebSocket connections open on this instance. */
  readonly runnerConnections: Gauge;
  /** Runner WebSocket connections accepted on this instance. */
  readonly runnerConnectionsOpened: Counter;
  /** Runner WebSocket upgrades refused, by refusal code. */
  readonly runnerUpgradesRefused: Counter<'reason'>;
  /** Commands sent to runners, by kind. */
  readonly runnerCommandsSent: Counter<'kind'>;
  /** Runner events newly stored in `session_events`; resent duplicates are not counted. */
  readonly eventsIngested: Counter;
  /** Live browser frames not relayed, by reason. */
  readonly browserFramesDropped: Counter<'reason'>;
  /** Git credential requests of runners, by operation and outcome (`issued` or the refusal code). */
  readonly gitCredentialIssuances: Counter<'operation' | 'outcome'>;
  /** Notification deliveries, by channel and outcome. */
  readonly notificationDeliveries: Counter<'channel' | 'outcome'>;
  /** Sandboxes by status (Postgres, at scrape). */
  readonly sandboxes: Gauge<'status'>;
  /** Sessions by status (Postgres, at scrape). */
  readonly sessions: Gauge<'status'>;
  /** Runner commands waiting for an acknowledgement (Postgres, at scrape). */
  readonly outboxPending: Gauge;
  /** Age of the oldest pending runner command (Postgres, at scrape). */
  readonly outboxOldestAge: Gauge;
  /** pg-boss jobs by queue and state (pg-boss's counts, at scrape). */
  readonly jobs: Gauge<'queue' | 'state'>;
  /** Connections of the server's Postgres pool, by state. */
  readonly dbPoolConnections: Gauge<'state'>;
  /** Queries waiting for a connection of the pool. */
  readonly dbPoolWaiting: Gauge;
  /** Size limit of the pool. */
  readonly dbPoolMax: Gauge;
  /** Scrapes whose reading of a source failed (its gauges are then left out). */
  readonly collectionErrors: Counter<'source'>;

  /**
   * Creates the instruments.
   *
   * @param options - `processMetrics` adds Node's process metrics (CPU,
   *   memory, event loop delay, GC), only when metrics are served.
   */
  constructor(options: { processMetrics: boolean } = { processMetrics: false }) {
    const registers = [this.registry];
    this.httpRequests = new Counter({
      name: 'orch_http_requests_total',
      help: 'HTTP requests answered, by method, route template and status code.',
      labelNames: ['method', 'route', 'status'],
      registers,
    });
    this.httpDuration = new Histogram({
      name: 'orch_http_request_duration_seconds',
      help: 'Time from request to response end (or client disconnect), by method, route template and status class.',
      labelNames: ['method', 'route', 'status_class'],
      buckets: HTTP_DURATION_BUCKETS,
      registers,
    });
    this.runnerConnections = new Gauge({
      name: 'orch_runner_connections',
      help: 'Runner WebSocket connections open on this server instance.',
      registers,
    });
    this.runnerConnectionsOpened = new Counter({
      name: 'orch_runner_connections_opened_total',
      help: 'Runner WebSocket connections accepted on this server instance.',
      registers,
    });
    this.runnerUpgradesRefused = new Counter({
      name: 'orch_runner_upgrades_refused_total',
      help: 'Runner WebSocket upgrades refused, by refusal code.',
      labelNames: ['reason'],
      registers,
    });
    this.runnerCommandsSent = new Counter({
      name: 'orch_runner_commands_sent_total',
      help: 'Commands sent to runners (retries included), by kind.',
      labelNames: ['kind'],
      registers,
    });
    this.eventsIngested = new Counter({
      name: 'orch_session_events_ingested_total',
      help: 'Runner events newly stored in the session event log.',
      registers,
    });
    this.browserFramesDropped = new Counter({
      name: 'orch_browser_relay_frames_dropped_total',
      help: 'Live browser frames not relayed: above the rate cap, to a busy viewer, or unexpected.',
      labelNames: ['reason'],
      registers,
    });
    this.gitCredentialIssuances = new Counter({
      name: 'orch_git_credential_issuances_total',
      help: 'Git credential requests of runners, by operation and outcome (issued or the refusal code).',
      labelNames: ['operation', 'outcome'],
      registers,
    });
    this.notificationDeliveries = new Counter({
      name: 'orch_notification_deliveries_total',
      help: 'Notification deliveries, by channel and outcome.',
      labelNames: ['channel', 'outcome'],
      registers,
    });
    this.sandboxes = new Gauge({
      name: 'orch_sandboxes',
      help: 'Sandboxes by status, read from Postgres at scrape time.',
      labelNames: ['status'],
      registers,
    });
    this.sessions = new Gauge({
      name: 'orch_sessions',
      help: 'Sessions by status, read from Postgres at scrape time.',
      labelNames: ['status'],
      registers,
    });
    this.outboxPending = new Gauge({
      name: 'orch_runner_command_outbox_pending',
      help: 'Runner commands waiting for an acknowledgement, read from Postgres at scrape time.',
      registers,
    });
    this.outboxOldestAge = new Gauge({
      name: 'orch_runner_command_outbox_oldest_age_seconds',
      help: 'Age of the oldest pending runner command (0 when none), read from Postgres at scrape time.',
      registers,
    });
    this.jobs = new Gauge({
      name: 'orch_jobs',
      help: "Background jobs by queue and state, from pg-boss's counts (refreshed every minute).",
      labelNames: ['queue', 'state'],
      registers,
    });
    this.dbPoolConnections = new Gauge({
      name: 'orch_db_pool_connections',
      help: "Connections of the server's Postgres pool, by state (idle or in use).",
      labelNames: ['state'],
      registers,
    });
    this.dbPoolWaiting = new Gauge({
      name: 'orch_db_pool_waiting_requests',
      help: 'Queries waiting for a connection of the Postgres pool.',
      registers,
    });
    this.dbPoolMax = new Gauge({
      name: 'orch_db_pool_max_connections',
      help: 'Size limit of the Postgres pool.',
      registers,
    });
    this.collectionErrors = new Counter({
      name: 'orch_metrics_collection_errors_total',
      help: 'Scrapes whose reading of a source failed; that source is left out of the scrape.',
      labelNames: ['source'],
      registers,
    });
    if (options.processMetrics) collectDefaultMetrics({ register: this.registry });
  }
}

/**
 * HTTP method as a label value.
 *
 * @param method - The request's method, as the client sent it.
 * @returns The method, or `OTHER` for one outside the usual set.
 */
export function httpMethodLabel(method: string): string {
  return HTTP_METHODS.has(method) ? method : 'OTHER';
}

/**
 * HTTP status class as a label value.
 *
 * @param status - Status code.
 * @returns `2xx`, `3xx`, `4xx` or `5xx` (`1xx` for an informational one).
 */
export function statusClassLabel(status: number): string {
  return `${Math.min(Math.max(Math.floor(status / 100), 1), 5).toString()}xx`;
}
