import { PRODUCT_VERSION, type EventBody, type SessionDetail } from '@app/protocol';
import { connect, createServer, type Socket } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/config.js';
import { withShortLivedClient } from '../src/db/short-lived-client.js';
import { HealthController } from '../src/health/health.controller.js';
import type { RunningServer } from '../src/server.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

const TOKEN = 'integration-scrape-token-0123456789';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

let database: { url: string; drop: () => Promise<void> };
let config: AppConfig;
let provider: StubSandboxProvider;
let server: RunningServer;
let api: ApiClient;

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url, { ORCH_METRICS_TOKEN: TOKEN, ORCH_METRICS_PORT: '0' });
  provider = new StubSandboxProvider();
  server = await startTestServer(config, provider);
  api = new ApiClient(server.url);
  await api.login();
});

afterAll(async () => {
  await server.close();
  await database.drop();
});

interface Sample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

/** Parses the samples of a Prometheus text exposition. */
function parse(body: string): Sample[] {
  const samples: Sample[] = [];
  for (const line of body.split('\n')) {
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})? (\S+)$/.exec(line);
    if (match === null) continue;
    const labels: Record<string, string> = {};
    for (const [, key, value] of (match[2] ?? '').matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)) {
      labels[key ?? ''] = value ?? '';
    }
    samples.push({ name: match[1] ?? '', labels, value: Number(match[3]) });
  }
  return samples;
}

/** Value of one sample, or undefined when the scrape has none. */
function value(
  samples: Sample[],
  name: string,
  labels: Record<string, string> = {},
): number | undefined {
  return samples.find(
    (sample) =>
      sample.name === name &&
      Object.entries(labels).every(([key, expected]) => sample.labels[key] === expected),
  )?.value;
}

async function scrape(): Promise<Sample[]> {
  const response = await fetch(`${server.url}/api/metrics`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  expect(response.status).toBe(200);
  return parse(await response.text());
}

const readyEvents = (): EventBody[] => [
  { type: 'workspace.ready', payload: { path: '/data/workspace', repoUrl: null, commit: null } },
  {
    type: 'session.ready',
    payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 't' },
  },
];

describe('metrics endpoint', () => {
  it('serves the main listener only with the bearer token', async () => {
    const missing = await fetch(`${server.url}/api/metrics`);
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toBe('Bearer');
    const wrong = await fetch(`${server.url}/api/metrics`, {
      headers: { authorization: `Bearer ${TOKEN}-wrong` },
    });
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).not.toContain('orch_');
    // The login cookie is no substitute for the token.
    expect((await api.request('GET', '/api/metrics')).status).toBe(401);
    const ok = await fetch(`${server.url}/api/metrics`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toContain('text/plain');
  });

  it('serves its own loopback listener with the token too', async () => {
    expect(server.metricsUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/metrics$/);
    const url = server.metricsUrl ?? '';
    expect((await fetch(url)).status).toBe(401);
    const ok = await fetch(url, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('orch_sessions{status="ready"}');
  });

  it('reports sessions, sandboxes, runners, events, commands, jobs, HTTP and the pool, without ids', async () => {
    const created = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'metrics' });
    const sandboxId = created.sandboxId ?? '';
    await waitForSandboxStart(api, created.id);
    const runner = new FakeRunner(api.baseUrl, sandboxId, provider.tokenOf(sandboxId));
    try {
      await runner.connect();
      await runner.nextCommand('session.attach');
      await runner.emit(created.id, 2, readyEvents());
      const refused = new FakeRunner(api.baseUrl, sandboxId, 'not-a-runner-token');
      await expect(refused.connect()).rejects.toThrow(/HTTP 401/);

      const samples = await scrape();
      expect(value(samples, 'orch_sessions', { status: 'ready' })).toBe(1);
      expect(value(samples, 'orch_sessions', { status: 'failed' })).toBe(0);
      expect(value(samples, 'orch_sandboxes', { status: 'running' })).toBe(1);
      expect(value(samples, 'orch_runner_connections')).toBe(1);
      expect(value(samples, 'orch_runner_connections_opened_total')).toBe(1);
      expect(value(samples, 'orch_runner_upgrades_refused_total', { reason: 'unauthorized' })).toBe(
        1,
      );
      expect(
        value(samples, 'orch_runner_commands_sent_total', { kind: 'session.attach' }),
      ).toBeGreaterThanOrEqual(1);
      expect(value(samples, 'orch_session_events_ingested_total')).toBe(2);
      expect(value(samples, 'orch_runner_command_outbox_pending')).toBe(0);
      expect(value(samples, 'orch_runner_command_outbox_oldest_age_seconds')).toBe(0);
      expect(
        value(samples, 'orch_jobs', { queue: 'sandbox.provision', state: 'queued' }),
      ).toBeDefined();
      expect(
        value(samples, 'orch_http_requests_total', {
          method: 'POST',
          route: '/api/sessions',
          status: '201',
        }),
      ).toBe(1);
      expect(
        value(samples, 'orch_http_requests_total', { route: '/api/sessions/:id', status: '200' }),
      ).toBeGreaterThanOrEqual(1);
      expect(value(samples, 'orch_db_pool_max_connections')).toBe(10);
      expect(value(samples, 'process_cpu_seconds_total')).toBeGreaterThan(0);
      expect(value(samples, 'orch_metrics_collection_errors_total', { source: 'database' })).toBe(
        undefined,
      );
      for (const sample of samples) {
        for (const label of Object.values(sample.labels)) expect(label).not.toMatch(UUID);
      }

      // A command the runner never acknowledges waits in the outbox.
      await runner.close();
      await waitFor(
        async () =>
          (await scrape()).find((s) => s.name === 'orch_runner_connections')?.value === 0
            ? true
            : undefined,
        'runner disconnect',
      );
      await api.json('POST', `/api/sessions/${created.id}/prompts`, { text: 'hello' }, [202]);
      const pending = await scrape();
      expect(value(pending, 'orch_runner_command_outbox_pending')).toBe(1);
      expect(
        value(pending, 'orch_runner_command_outbox_oldest_age_seconds'),
      ).toBeGreaterThanOrEqual(0);
    } finally {
      await runner.close();
    }
  });
});

describe('health probes', () => {
  it('keeps a serving replica ready but refuses a startup after a newer migration', async () => {
    const client = new pg.Client({ connectionString: database.url });
    const name = '9999-future-release';
    await client.connect();
    try {
      await client.query('insert into kysely_migration (name, timestamp) values ($1, $2)', [
        name,
        new Date().toISOString(),
      ]);
      expect((await fetch(`${server.url}/api/health/ready`)).status).toBe(200);
      await expect(
        startTestServer(config, provider).then((unexpected) => unexpected.close()),
      ).rejects.toThrow(`Server ${PRODUCT_VERSION} cannot start: database migration ${name}`);
    } finally {
      await client.query('delete from kysely_migration where name = $1', [name]);
      await client.end();
    }
  });

  it('answers live and ready, then not ready (only) while a migration is missing', async () => {
    for (const path of ['/api/health/live', '/api/health/ready', '/api/health']) {
      const response = await fetch(`${server.url}${path}`);
      expect(response.status, path).toBe(200);
      expect(await response.json()).toEqual(
        path.endsWith('/live') ? { status: 'ok', version: PRODUCT_VERSION } : { status: 'ok' },
      );
    }
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    try {
      const { rows } = await client.query<{ name: string; timestamp: string }>(
        'delete from kysely_migration where name = (select max(name) from kysely_migration) returning name, timestamp',
      );
      const removed = rows[0];
      try {
        const ready = await fetch(`${server.url}/api/health/ready`);
        expect(ready.status).toBe(503);
        expect(await ready.json()).toMatchObject({ message: 'Database migrations pending' });
        expect((await fetch(`${server.url}/api/health`)).status).toBe(503);
        expect((await fetch(`${server.url}/api/health/live`)).status).toBe(200);
      } finally {
        await client.query('insert into kysely_migration (name, timestamp) values ($1, $2)', [
          removed?.name,
          removed?.timestamp,
        ]);
      }
      expect((await fetch(`${server.url}/api/health/ready`)).status).toBe(200);
    } finally {
      await client.end();
    }
  });

  it('keeps probes from piling up behind a lock on the migrations table', async () => {
    const locker = new pg.Client({ connectionString: database.url });
    const observer = new pg.Client({ connectionString: database.url });
    await locker.connect();
    await observer.connect();
    const lockWaits = async (): Promise<number> => {
      const { rows } = await observer.query<{ n: number }>(
        `select count(*)::int as n from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`,
      );
      return rows[0]?.n ?? 0;
    };
    try {
      await locker.query('begin');
      await locker.query('lock table kysely_migration in access exclusive mode');
      const probes = await Promise.all(
        Array.from({ length: 4 }, () => fetch(`${server.url}/api/health/ready`)),
      );
      expect(probes.map((probe) => probe.status)).toEqual([503, 503, 503, 503]);
      expect(await lockWaits()).toBeLessThanOrEqual(1);
      expect((await fetch(`${server.url}/api/health/live`)).status).toBe(200);
      // Postgres cancels the waiting check at the deadline: nothing stays queued.
      await waitFor(async () => ((await lockWaits()) === 0 ? true : undefined), 'no lock wait');
      await locker.query('rollback');
      expect((await fetch(`${server.url}/api/health/ready`)).status).toBe(200);
    } finally {
      await locker.end();
      await observer.end();
    }
  });

  it('recovers once a database that stalled the connection handshake answers again', async () => {
    // A TCP proxy to the test database: it first accepts and says nothing.
    const target = new URL(database.url);
    let forward = false;
    const sockets = new Set<Socket>();
    const proxy = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
      if (!forward) return;
      const upstream = connect(Number(target.port), target.hostname);
      upstream.on('error', () => socket.destroy());
      socket.pipe(upstream).pipe(socket);
      sockets.add(upstream);
    });
    await new Promise<void>((resolve) => {
      proxy.listen(0, '127.0.0.1', resolve);
    });
    const proxied = new URL(database.url);
    proxied.host = `127.0.0.1:${(proxy.address() as { port: number }).port.toString()}`;
    const health = new HealthController({ databaseUrl: proxied.toString() } as AppConfig);
    try {
      await expect(health.ready()).rejects.toThrow('Database unavailable');
      forward = true;
      await waitFor(
        () =>
          health.ready().then(
            () => true,
            () => undefined,
          ),
        'readiness after the database answers again',
        8_000,
      );
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => proxy.close(resolve));
    }
  });

  it('runs probe and scrape queries under a statement timeout set after connecting', async () => {
    const { rows } = await withShortLivedClient(database.url, 1_500, (client) =>
      client.query<{ statement_timeout: string; transaction_read_only: string }>(
        'select current_setting($1) as statement_timeout, current_setting($2) as transaction_read_only',
        ['statement_timeout', 'transaction_read_only'],
      ),
    );
    expect(rows[0]).toEqual({ statement_timeout: '1500ms', transaction_read_only: 'on' });
  });
});
