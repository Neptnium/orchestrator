import { afterEach, describe, expect, it } from 'vitest';
import { JsonLogger } from '../common/logger.js';
import type { AppConfig } from '../config/config.js';
import { createDatabase, type Db } from '../db/database.js';
import type { JobsService, QueueCounts } from '../jobs/jobs.service.js';
import { httpMethodLabel, Metrics, statusClassLabel } from './metrics.js';
import { MetricsEndpoint } from './metrics-endpoint.js';

const TOKEN = 'scrape-token-0123456789abcdef';

/** Every metric the server defines, with its type and label names. */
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
  ['orch_sandboxes', 'gauge', ['status']],
  ['orch_sessions', 'gauge', ['status']],
  ['orch_runner_command_outbox_pending', 'gauge', []],
  ['orch_runner_command_outbox_oldest_age_seconds', 'gauge', []],
  ['orch_jobs', 'gauge', ['queue', 'state']],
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
  function endpoint(metrics: AppConfig['metrics'], queues: QueueCounts[] = []) {
    const db: Db = createDatabase('postgres://orch:unused@127.0.0.1:1/none', 2);
    const jobs = { queueCounts: () => Promise.resolve(queues) } as unknown as JobsService;
    const instruments = new Metrics();
    const served = new MetricsEndpoint(
      instruments,
      db,
      jobs,
      { metrics } as AppConfig,
      new JsonLogger('error'),
    );
    stops.push(async () => {
      await served.stop();
      await db.destroy();
    });
    return { served, instruments };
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
    expect(lines).toContain('orch_jobs{queue="sandbox.provision",state="queued"} 2');
    expect(lines).toContain('orch_jobs{queue="sandbox.provision",state="deferred"} 1');
    expect(lines).toContain('orch_jobs{queue="sandbox.provision",state="active"} 1');
    expect(lines).toContain('orch_jobs{queue="sandbox.provision",state="failed"} 3');
    expect(lines).toContain('orch_db_pool_max_connections 2');
    expect(lines).toContain('orch_db_pool_waiting_requests 0');
  });
});
