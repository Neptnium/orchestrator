import { APP_SLUG, type SessionDetail } from '@app/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/config.js';
import { startTracing, type TracingHandle } from '../src/observability/tracing-sdk.js';
import type { RunningServer } from '../src/server.js';
import { FakeOtlpCollector, SPAN_KIND } from './fake-otlp-collector.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitForSandboxStart,
} from './harness.js';

const collector = new FakeOtlpCollector();
let database: { url: string; drop: () => Promise<void> };
let config: AppConfig;
let provider: StubSandboxProvider;
let server: RunningServer | null = null;
let tracing: TracingHandle | null = null;

beforeAll(async () => {
  await collector.start();
  database = await createTestDatabase();
  config = testConfig(database.url, { ORCH_TRACING_OTLP_ENDPOINT: collector.endpoint });
  if (config.tracing === null) throw new Error('tracing is not configured');
  // Process-wide, before the server, as main.ts does.
  tracing = startTracing(config.tracing);
  provider = new StubSandboxProvider();
  server = await startTestServer(config, provider);
});

afterAll(async () => {
  await server?.close();
  await tracing?.shutdown();
  await database.drop();
  await collector.stop();
});

describe('tracing through the whole server', () => {
  it('exports request, query, job and runner spans, the job in the trace that queued it', async () => {
    if (server === null) throw new Error('no server');
    const api = new ApiClient(server.url);
    await api.login();
    const created = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'traced' });
    const sandboxId = created.sandboxId ?? '';
    await waitForSandboxStart(api, created.id);
    const runner = new FakeRunner(api.baseUrl, sandboxId, provider.tokenOf(sandboxId));
    await runner.connect();
    await runner.nextCommand('session.attach');
    await runner.close();
    expect((await fetch(`${server.url}/api/health/ready`)).status).toBe(200);
    // Closing waits for running jobs; the shutdown exports every span.
    await server.close();
    server = null;
    await tracing?.shutdown();
    tracing = null;

    const [login] = collector.named('POST /api/auth/login');
    expect(login).toMatchObject({ kind: SPAN_KIND.server, service: `${APP_SLUG}-server` });
    const loginQueries = collector.spans.filter(
      (span) =>
        span.parentSpanId === login?.spanId && span.attributes['db.system.name'] === 'postgresql',
    );
    expect(loginQueries.length).toBeGreaterThan(0);
    expect(loginQueries.every((span) => span.traceId === login?.traceId)).toBe(true);

    const [create] = collector.named('POST /api/sessions');
    expect(create).toMatchObject({
      kind: SPAN_KIND.server,
      attributes: { 'http.route': '/api/sessions', 'http.response.status_code': 201 },
    });
    const send = collector
      .named('send sandbox.provision')
      .find((span) => span.traceId === create?.traceId);
    expect(send).toMatchObject({ kind: SPAN_KIND.producer, scope: 'pg-boss' });
    const process = collector.named('process sandbox.provision')[0];
    expect(process).toMatchObject({ kind: SPAN_KIND.consumer, traceId: create?.traceId });
    // The job's own queries are in its span.
    expect(
      collector.spans.some(
        (span) => span.parentSpanId === process?.spanId && span.attributes['db.system.name'],
      ),
    ).toBe(true);

    const [hello] = collector.named('runner.message hello');
    expect(hello).toMatchObject({
      kind: SPAN_KIND.server,
      parentSpanId: '',
      attributes: { 'orch.runner.message_type': 'hello' },
    });
    const [attach] = collector.named('runner.command session.attach');
    expect(attach).toMatchObject({
      kind: SPAN_KIND.producer,
      attributes: { 'orch.runner.command_kind': 'session.attach' },
    });

    // Probes make no span.
    expect(collector.spans.some((span) => span.name.includes('/api/health'))).toBe(false);
  });
});
