import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SpanStatusCode } from '@opentelemetry/api';
import express from 'express';
import { CompiledQuery } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeOtlpCollector, SPAN_KIND } from '../../test/fake-otlp-collector.js';
import { JsonLogger } from '../common/logger.js';
import { httpObservability } from './http-observability.js';
import { startTracing, type TracingHandle } from './tracing-sdk.js';
import { inSpan, tracedFetch, tracer, traceQuery, tracingActive } from './tracing.js';

const collector = new FakeOtlpCollector();
const upstreamHeaders: IncomingHttpHeaders[] = [];
let upstream: Server;
let app: Server;
let base = '';
let upstreamUrl = '';
let tracing: TracingHandle;
const logged: string[] = [];

/** Starts an HTTP server on a random loopback port. */
async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port.toString()}`;
}

function query(sql: string, parameters: unknown[]) {
  traceQuery({
    level: 'query',
    query: CompiledQuery.raw(sql, parameters),
    queryDurationMillis: 3,
  });
}

beforeAll(async () => {
  await collector.start();
  upstream = createServer((request, response) => {
    upstreamHeaders.push(request.headers);
    response.writeHead(502).end();
  });
  upstreamUrl = await listen(upstream);
  tracing = startTracing({
    endpoint: collector.endpoint,
    headers: { authorization: 'Bearer collector-secret' },
    sampleRatio: 1,
    serviceName: 'test-server',
  });
  const logger = new JsonLogger('info', 'test');
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    logged.push(String(chunk));
    return true;
  });
  const handler = express();
  handler.use(httpObservability(null));
  // The body parser reads the request asynchronously, from socket events.
  handler.use(express.json());
  handler.post('/api/things/:id', async (_request, response) => {
    query('select * from things where id = $1', ['a-secret-parameter']);
    logger.info('thing handled');
    const answer = await tracedFetch('github', new URL(`${upstreamUrl}/repos/o/r?token=abc`), {
      method: 'GET',
    });
    response.json({ upstream: answer.status });
  });
  handler.get('/api/health/ready', (_request, response) => {
    query('select 1', []);
    response.json({ status: 'ok' });
  });
  app = createServer(handler);
  base = await listen(app);
});

afterAll(async () => {
  vi.restoreAllMocks();
  await tracing.shutdown();
  for (const server of [app, upstream]) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await collector.stop();
});

describe('tracing', () => {
  it('exports request, query and git host spans of one trace to the OTLP collector', async () => {
    const response = await fetch(`${base}/api/things/42`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // Chosen by the client: ignored, the request starts its own trace.
        traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      },
      body: JSON.stringify({ hello: 'world' }),
    });
    expect(await response.json()).toEqual({ upstream: 502 });
    await fetch(`${base}/api/health/ready`);
    query('select outside any span', []);
    await expect(
      inSpan('runner.message', { root: true }, () => Promise.reject(new TypeError('boom'))),
    ).rejects.toThrow('boom');
    // What pg-boss records for a failed job: the message (here a git host's
    // answer) as the status and in an exception event, with the stack.
    const job = tracer.startSpan('process source_control.cleanup');
    job.setAttribute('error.type', 'GitLabOAuthError');
    job.recordException(new Error('GitLab answered invalid_grant for the revoked grant'));
    job.setStatus({
      code: SpanStatusCode.ERROR,
      message: 'GitLab answered invalid_grant for the revoked grant',
    });
    job.end();
    await tracing.shutdown();
    expect(tracingActive()).toBe(false);

    expect(collector.requests[0]?.authorization).toBe('Bearer collector-secret');
    const [request] = collector.named('POST /api/things/:id');
    expect(request).toMatchObject({
      kind: SPAN_KIND.server,
      parentSpanId: '',
      service: 'test-server',
      scope: '@app/server',
      attributes: {
        'http.request.method': 'POST',
        'http.route': '/api/things/:id',
        'http.response.status_code': 200,
        'url.path': '/api/things/42',
      },
    });
    expect(request?.traceId).not.toBe('0af7651916cd43dd8448eb211c80319c');

    const [select] = collector.named('SELECT');
    expect(select).toMatchObject({
      kind: SPAN_KIND.client,
      traceId: request?.traceId,
      parentSpanId: request?.spanId,
      attributes: {
        'db.system.name': 'postgresql',
        'db.operation.name': 'SELECT',
        'db.query.text': 'select * from things where id = $1',
      },
    });
    expect(JSON.stringify(collector.spans)).not.toContain('a-secret-parameter');

    const [call] = collector.named('GET');
    expect(call).toMatchObject({
      kind: SPAN_KIND.client,
      traceId: request?.traceId,
      parentSpanId: request?.spanId,
      statusCode: 2,
      attributes: {
        'peer.service': 'github',
        'server.address': '127.0.0.1',
        'http.response.status_code': 502,
        'url.full': `${upstreamUrl}/repos/o/r`,
      },
    });
    expect(upstreamHeaders[0]?.traceparent).toBeUndefined();

    const line = logged
      .map((text) => JSON.parse(text) as Record<string, unknown>)
      .find((entry) => entry.msg === 'thing handled');
    expect(line).toMatchObject({ trace_id: request?.traceId, span_id: request?.spanId });

    // Probes and queries outside a span make no span.
    expect(collector.spans.some((span) => span.name.includes('/api/health'))).toBe(false);
    expect(collector.named('SELECT')).toHaveLength(1);
    const [exported] = collector.named('process source_control.cleanup');
    expect(exported).toMatchObject({
      statusCode: 2,
      attributes: { 'error.type': 'GitLabOAuthError' },
    });
    expect(exported?.statusMessage).toBe('GitLabOAuthError');
    expect(exported?.events).toEqual([
      { name: 'exception', attributes: { 'exception.type': 'Error' } },
    ]);
    expect(collector.bodies.join('')).not.toContain('invalid_grant');
    expect(collector.bodies.join('')).not.toContain('tracing.test.ts');
    const [failed] = collector.named('runner.message');
    expect(failed).toMatchObject({
      parentSpanId: '',
      statusCode: 2,
      attributes: { 'error.type': 'TypeError' },
    });
  });

  it('makes no span and adds no trace id once stopped', async () => {
    const before = collector.spans.length;
    logged.length = 0;
    await fetch(`${base}/api/things/43`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(collector.spans).toHaveLength(before);
    expect(logged.join('')).toContain('thing handled');
    expect(logged.join('')).not.toContain('trace_id');
  });
});
