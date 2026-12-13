import { AllowedHosts } from '../common/allowed-hosts.js';
import { createServer, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonLogger } from '../common/logger.js';
import { loadConfig, type AppConfig } from '../config/config.js';
import { createDatabase, type Db } from '../db/database.js';
import type { JobsService, QueueCounts } from '../jobs/jobs.service.js';
import { httpMethodLabel, Metrics, statusClassLabel } from './metrics.js';
import { COLLECT_TIMEOUT_MS, MetricsEndpoint } from './metrics-endpoint.js';

const TOKEN = 'scrape-token-0123456789abcdef';

/** Every metric of the shared registry, with its type and label names (the Postgres gauges are built per scrape). */
const EXPECTED: [name: string, type: string, labels: string[]][] = [
  ['orch_http_requests_total', 'counter', ['method', 'route', 'status']],
  ['orch_http_request_duration_seconds', 'histogram', ['method', 'route', 'status_class']],
  ['orch_runner_connections', 'gauge', []],
  ['orch_runner_connections_opened_total', 'counter', []],
  ['orch_runner_upgrades_refused_total', 'counter', ['reason']],
  ['orch_runner_commands_sent_total', 'counter', ['kind']],
  ['orch_session_events_ingested_total', 'counter', []],
  ['orch_browser_relay_frames_dropped_total', 'counter', ['reason']],
  ['orch_git_credential_issuances_total', 'counter', ['operation', 'outcome']],
  ['orch_notification_deliveries_total', 'counter', ['channel', 'outcome']],
  ['orch_db_pool_connections', 'gauge', ['state']],
  ['orch_db_pool_waiting_requests', 'gauge', []],
  ['orch_db_pool_max_connections', 'gauge', []],
  ['orch_metrics_collection_errors_total', 'counter', ['source']],
];

describe('Metrics', () => {
  it('defines every documented metric, with low-cardinality label names only', async () => {
    const metrics = new Metrics();
    const defined = await metrics.registry.getMetricsAsJSON();
    expect(defined.map(({ name, type }) => [name, String(type)])).toEqual(
      EXPECTED.map(([name, type]) => [name, type]),
    );
    for (const [name, , labels] of EXPECTED) {
      const metric = metrics.registry.getSingleMetric(name) as unknown as {
        labelNames: string[];
      };
      expect(metric.labelNames, name).toEqual(labels);
    }
  });

  it('keeps a registry per instance, and adds process metrics only when asked', async () => {
    const plain = new Metrics();
    const served = new Metrics({ processMetrics: true });
    plain.eventsIngested.inc(3);
    expect((await served.eventsIngested.get()).values[0]?.value ?? 0).toBe(0);
    expect(await plain.registry.metrics()).not.toContain('process_cpu_seconds_total');
    expect(await served.registry.metrics()).toContain('process_cpu_seconds_total');
  });

  it('maps client-chosen methods and any status to a bounded set of labels', () => {
    expect(httpMethodLabel('GET')).toBe('GET');
    expect(httpMethodLabel('PROPFIND')).toBe('OTHER');
    expect(httpMethodLabel('get')).toBe('OTHER');
    expect([101, 204, 304, 404, 503, 999].map(statusClassLabel)).toEqual([
      '1xx',
      '2xx',
      '3xx',
      '4xx',
      '5xx',
      '5xx',
    ]);
  });
});

describe('MetricsEndpoint', () => {
  const stops: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
  });

  /** An endpoint whose Postgres is unreachable (nothing listens on port 1). */
  function endpoint(
    metrics: AppConfig['metrics'],
    queues: QueueCounts[] | (() => Promise<QueueCounts[]>) = [],
    databaseUrl = 'postgres://orch:unused@127.0.0.1:1/none',
  ) {
    const db: Db = createDatabase(databaseUrl, 2);
    const queueCounts = typeof queues === 'function' ? queues : () => Promise.resolve(queues);
    const jobs = { queueCounts: vi.fn(queueCounts) };
    const instruments = new Metrics();
    const config = { ...loadConfig({ ORCH_DATABASE_URL: databaseUrl }), metrics };
    const logger = new JsonLogger('error');
    const served = new MetricsEndpoint(
      instruments,
      db,
      jobs as unknown as JobsService,
      config,
      logger,
      new AllowedHosts(config, logger),
    );
    stops.push(async () => {
      await served.stop();
      await db.destroy();
    });
    return { served, instruments, jobs };
  }

  it('asks for the bearer token on its own listener, in any letter case of the scheme', async () => {
    const { served } = endpoint({ token: TOKEN, listener: { host: '127.0.0.1', port: 0 } });
    const url = await served.start();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/metrics$/);
    const scrape = (headers: Record<string, string> = {}, method = 'GET') =>
      fetch(url ?? '', { method, headers });

    const missing = await scrape();
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toBe('Bearer');
    expect(await missing.text()).not.toContain('orch_');
    expect((await scrape({ authorization: `Bearer ${TOKEN}x` })).status).toBe(401);
    expect((await scrape({ authorization: `Basic ${TOKEN}` })).status).toBe(401);
    expect((await scrape({ authorization: TOKEN })).status).toBe(401);

    const ok = await scrape({ authorization: `bearer  ${TOKEN}` });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toContain('text/plain');
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(await ok.text()).toContain('# TYPE orch_http_requests_total counter');
    const head = await scrape({ authorization: `Bearer ${TOKEN}` }, 'HEAD');
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  it('serves GET /metrics only', async () => {
    const { served } = endpoint({ token: null, listener: { host: '127.0.0.1', port: 0 } });
    const url = new URL((await served.start()) ?? '');
    expect((await fetch(url)).status).toBe(200);
    expect((await fetch(new URL('/api/metrics', url))).status).toBe(404);
    expect((await fetch(new URL('/', url))).status).toBe(404);
    expect((await fetch(url, { method: 'POST' })).status).toBe(404);
  });

  it('starts no listener without one, and exists on the main listener only with a token', async () => {
    const tokenOnly = endpoint({ token: TOKEN, listener: null }).served;
    expect(await tokenOnly.start()).toBeNull();
    expect(tokenOnly.servedOnMainListener()).toBe(true);
    expect(tokenOnly.authorized(`Bearer ${TOKEN}`)).toBe(true);
    expect(tokenOnly.authorized(undefined)).toBe(false);
    const off = endpoint(null).served;
    expect(await off.start()).toBeNull();
    expect(off.servedOnMainListener()).toBe(false);
  });

  it('leaves out a source that fails and serves the rest', async () => {
    const { served } = endpoint({ token: TOKEN, listener: null }, [
      { name: 'sandbox.provision', queued: 2, deferred: 1, active: 1, failed: 3 },
    ]);
    const { body } = await served.render();
    const lines = body.split('\n');
    expect(lines).toContain('orch_metrics_collection_errors_total{source="database"} 1');
    expect(lines.some((line) => line.startsWith('orch_sessions{'))).toBe(false);
    expect(lines.some((line) => line.startsWith('orch_sandboxes{'))).toBe(false);
    // No sample at all, not a zero: an outage must not look like an empty outbox.
    expect(lines.some((line) => line.startsWith('orch_runner_command_outbox_pending'))).toBe(false);
    expect(lines.some((line) => line.startsWith('orch_runner_command_outbox_oldest'))).toBe(false);
    expect(lines).toContain('orch_jobs{queue="sandbox.provision",state="queued"} 2');
    expect(lines).toContain('orch_jobs{queue="sandbox.provision",state="deferred"} 1');
    expect(lines).toContain('orch_jobs{queue="sandbox.provision",state="active"} 1');
    expect(lines).toContain('orch_jobs{queue="sandbox.provision",state="failed"} 3');
    expect(lines).toContain('orch_db_pool_max_connections 2');
    expect(lines).toContain('orch_db_pool_waiting_requests 0');
  });

  it('shares a source read between overlapping scrapes, and starts none while one runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending: ((counts: QueueCounts[]) => void)[] = [];
      const { served, jobs } = endpoint(
        { token: TOKEN, listener: null },
        () =>
          new Promise((resolve) => {
            pending.push(resolve);
          }),
      );
      // Two scrapes while one read is in progress: one read, the same values.
      const first = served.render();
      const second = served.render();
      expect(jobs.queueCounts).toHaveBeenCalledTimes(1);
      const counts = (queued: number): QueueCounts[] => [
        { name: 'sandbox.stop', queued, deferred: 0, active: 0, failed: 0 },
      ];
      pending[0]?.(counts(1));
      expect((await first).body).toContain('orch_jobs{queue="sandbox.stop",state="queued"} 1');
      expect((await second).body).toContain('orch_jobs{queue="sandbox.stop",state="queued"} 1');
      // A read past its deadline: the scrape goes on without it, and the
      // next scrape starts no other read while it is still running.
      const late = served.render();
      await vi.advanceTimersByTimeAsync(COLLECT_TIMEOUT_MS);
      expect((await late).body).not.toContain('orch_jobs{');
      const meanwhile = served.render();
      await vi.advanceTimersByTimeAsync(COLLECT_TIMEOUT_MS);
      expect((await meanwhile).body).not.toContain('orch_jobs{');
      expect(jobs.queueCounts).toHaveBeenCalledTimes(2);
      pending[1]?.(counts(7));
      await vi.advanceTimersByTimeAsync(0);
      const after = served.render();
      expect(jobs.queueCounts).toHaveBeenCalledTimes(3);
      pending[2]?.(counts(3));
      expect((await after).body).toContain('orch_jobs{queue="sandbox.stop",state="queued"} 3');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads Postgres on one bounded connection at a time, outside the pool', async () => {
    const sockets = new Set<Socket>();
    let open = 0;
    const silent = createServer((socket) => {
      sockets.add(socket);
      open += 1;
      socket.on('close', () => {
        open -= 1;
      });
      socket.on('error', () => undefined);
      socket.resume();
    });
    await new Promise<void>((resolve) => {
      silent.listen(0, '127.0.0.1', resolve);
    });
    const url = `postgres://orch:unused@127.0.0.1:${(silent.address() as { port: number }).port.toString()}/none`;
    const { served } = endpoint({ token: TOKEN, listener: null }, [], url);
    try {
      const scrapes = await Promise.all([served.render(), served.render(), served.render()]);
      for (const { body } of scrapes) expect(body).not.toContain('orch_sessions{');
      expect(sockets.size).toBe(1);
      // The connection that never answered is closed, not left to wait.
      await vi.waitFor(
        () => {
          expect(open).toBe(0);
        },
        { timeout: 5_000 },
      );
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => silent.close(resolve));
    }
  }, 15_000);
});
