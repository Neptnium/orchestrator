import { rm } from 'node:fs/promises';
import type { SessionDetail } from '@app/protocol';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/config.js';
import { DATABASE, type Db } from '../src/db/database.js';
import type { RunningServer } from '../src/server.js';
import {
  ADMIN_EMAIL,
  ApiClient,
  createTestDatabase,
  FakeRunner,
  SseReader,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitFor,
} from './harness.js';

let config: AppConfig;
let server: RunningServer;
let provider: StubSandboxProvider;
const cleanups: (() => Promise<void>)[] = [];

beforeEach(async () => {
  const database = await createTestDatabase();
  cleanups.push(database.drop);
  config = testConfig(database.url);
  cleanups.push(() => rm(config.blob.dir, { recursive: true, force: true }));
  provider = new StubSandboxProvider();
  server = await startTestServer(config, provider);
  cleanups.push(() => server.close());
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startPeer(): Promise<RunningServer> {
  const peer = await startTestServer(config, provider);
  cleanups.push(() => peer.close());
  return peer;
}

async function streamSession() {
  const api = new ApiClient(server.url);
  expect((await api.login()).status).toBe(200);
  const session = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'F17' });
  const path = `/api/sessions/${session.id}/stream`;
  const stream = new SseReader();
  cleanups.push(() => stream.close());
  await stream.open(`${server.url}${path}`, api.cookieHeader);
  await waitFor(() => stream.events.length > 0 || undefined, 'initial history');
  return { api, session, path, stream };
}

describe('F17: login throttling', () => {
  it('shares an atomic per-email limit across servers and email casing', async () => {
    const peer = await startPeer();
    const attempts = await Promise.all(
      Array.from({ length: 8 }, (_, index) => {
        const firstServer = index % 2 === 0;
        const api = new ApiClient(firstServer ? server.url : peer.url);
        const email = firstServer ? ADMIN_EMAIL.toUpperCase() : ADMIN_EMAIL;
        return api.login(email, 'wrong-password');
      }),
    );
    expect(attempts.map(({ status }) => status).sort()).toEqual([
      401, 401, 401, 401, 401, 429, 429, 429,
    ]);

    const api = new ApiClient(peer.url);
    const denied = await api.login();
    expect(denied.status).toBe(429);
    expect(denied.headers.get('retry-after')).toBe('60');
    expect(denied.headers.has('set-cookie')).toBe(false);
    expect((await api.login('unknown@example.com', 'wrong-password')).status).toBe(401);

    const db = server.app.get<Db>(DATABASE);
    await sql`update login_attempts set expires_at = now() - interval '1 second'`.execute(db);
    expect((await api.login()).status).toBe(200);
  });

  it('bounds admitted attempts even when each login uses a different email', async () => {
    const api = new ApiClient(server.url);
    const attempts = await Promise.all(
      Array.from({ length: 31 }, (_, index) =>
        api.login(`unknown-${index.toString()}@example.com`, 'wrong-password'),
      ),
    );
    expect(attempts.filter(({ status }) => status === 401)).toHaveLength(30);
    expect(attempts.filter(({ status }) => status === 429)).toHaveLength(1);
    expect((await api.login()).status).toBe(429);
  });
});

describe('F17: stream authorization', () => {
  it('ends a stream after logout on a peer and withholds new live events', async () => {
    const peer = await startPeer();
    const { api, session, path, stream } = await streamSession();
    const sandboxId = session.sandboxId ?? '';
    await waitFor(() => provider.started(sandboxId) || undefined, 'sandbox started');
    const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
    cleanups.push(() => runner.close());
    await runner.connect();
    await runner.nextCommand('session.attach');
    const peerApi = new ApiClient(peer.url);
    expect(
      (await peerApi.request('POST', '/api/auth/logout', undefined, { cookie: api.cookieHeader }))
        .status,
    ).toBe(204);
    expect((await api.request('GET', path)).status).toBe(401);
    await runner.emit(session.id, 2, [
      {
        type: 'workspace.ready',
        payload: { path: '/data/workspace', repoUrl: null, commit: null },
      },
    ]);

    expect(runner.acked.get(session.id)).toBe(2);
    await waitFor(() => stream.ended || stream.events.length > 1 || undefined, 'stream end', 4_000);
    expect(stream.events.map(({ seq }) => seq)).toEqual([1]);
    expect(stream.ended).toBe(true);
  });

  it('ends an idle stream once the login session expires', async () => {
    const { api, path, stream } = await streamSession();
    const db = server.app.get<Db>(DATABASE);
    await db
      .updateTable('auth_sessions')
      .set({ expires_at: sql<Date>`now() + interval '500 milliseconds'` })
      .execute();

    await waitFor(() => stream.ended || undefined, 'expired stream end', 4_000);
    expect((await api.request('GET', path)).status).toBe(401);
  });
});
