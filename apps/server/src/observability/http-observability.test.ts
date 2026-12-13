import type { Server } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { httpObservability } from './http-observability.js';
import { Metrics } from './metrics.js';

const metrics = new Metrics();
let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(httpObservability(metrics));
  app.get('/api/things/:id', (_request, response) => {
    response.json({ ok: true });
  });
  app.post('/api/fail', (_request, response) => {
    response.status(500).end();
  });
  app.get('/api/stream', (_request, response) => {
    // An event stream: never ends on its own.
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(': open\n\n');
  });
  app.post('/api/upload', (request) => {
    // Reads an upload and answers only at its end, which never comes.
    request.resume();
  });
  app.use((request, response) => {
    response.status(request.path.startsWith('/api') ? 404 : 200).end();
  });
  server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => {
      resolve(listening);
    });
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port.toString()}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

/** Value of the request counter for these labels, 0 when it has none. */
/** Waits until the request counter has a value for these labels. */
async function counted(labels: Partial<Record<'method' | 'route' | 'status', string>>) {
  const deadline = Date.now() + 5_000;
  while ((await requests(labels)) === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function requests(
  labels: Partial<Record<'method' | 'route' | 'status', string>>,
): Promise<number> {
  const { values } = await metrics.httpRequests.get();
  const match = values.find(({ labels: own }) =>
    Object.entries(labels).every(([key, value]) => own[key as keyof typeof labels] === value),
  );
  return match?.value ?? 0;
}

describe('httpObservability', () => {
  it('labels a request with its route template, never with the path', async () => {
    await fetch(`${base}/api/things/123`);
    await fetch(`${base}/api/things/456`);
    expect(await requests({ method: 'GET', route: '/api/things/:id', status: '200' })).toBe(2);
    const { values } = await metrics.httpRequests.get();
    expect(values.some(({ labels }) => String(labels.route).includes('123'))).toBe(false);
    const durations = await metrics.httpDuration.get();
    expect(
      durations.values.find(
        ({ metricName, labels }) =>
          metricName === 'orch_http_request_duration_seconds_count' &&
          labels.route === '/api/things/:id' &&
          labels.status_class === '2xx',
      )?.value,
    ).toBe(2);
  });

  it('labels unmatched API requests, the web app, unknown methods and server errors', async () => {
    await fetch(`${base}/api/nothing/here`);
    await fetch(`${base}/sessions/abc`);
    await fetch(`${base}/api/things/1`, { method: 'PROPFIND' });
    await fetch(`${base}/api/fail`, { method: 'POST' });
    expect(await requests({ method: 'GET', route: 'unmatched', status: '404' })).toBe(1);
    expect(await requests({ method: 'GET', route: 'static', status: '200' })).toBe(1);
    expect(await requests({ method: 'OTHER', route: 'unmatched', status: '404' })).toBe(1);
    expect(await requests({ method: 'POST', route: '/api/fail', status: '500' })).toBe(1);
  });

  it('records a stream when its client goes away', async () => {
    const aborted = new AbortController();
    const response = await fetch(`${base}/api/stream`, { signal: aborted.signal });
    expect(response.status).toBe(200);
    aborted.abort();
    const deadline = Date.now() + 5_000;
    while ((await requests({ route: '/api/stream' })) === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(await requests({ method: 'GET', route: '/api/stream', status: '200' })).toBe(1);
  });

  it('records a request whose client left before any response as aborted, not as its default 200', async () => {
    const { port } = server.address() as AddressInfo;
    const client = connect(port, '127.0.0.1');
    client.on('error', () => undefined);
    await new Promise<void>((resolve) => {
      client.once('connect', () => {
        resolve();
      });
    });
    client.write(
      'POST /api/upload HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/octet-stream\r\nContent-Length: 1000000\r\n\r\n' +
        'x'.repeat(1000),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    client.destroy();
    await counted({ route: '/api/upload' });
    expect(await requests({ method: 'POST', route: '/api/upload', status: 'aborted' })).toBe(1);
    expect(await requests({ route: '/api/upload', status: '200' })).toBe(0);
  });
});
