import { rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SessionDetail } from '@app/protocol';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../src/auth/auth.service.js';
import { pruneExpiredAuthAttempts } from '../src/auth/login-attempts.js';
import type { AppConfig } from '../src/config/config.js';
import { DATABASE, type Db } from '../src/db/database.js';
import type { RunningServer } from '../src/server.js';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  ApiClient,
  createTestDatabase,
  FakeRunner,
  SseReader,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

const verificationGate = vi.hoisted(() => ({ pause: null as (() => Promise<void>) | null }));

vi.mock('../src/auth/password.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/auth/password.js')>();
  return {
    ...actual,
    verifyPassword: async (password: string, encoded: string): Promise<boolean> => {
      if (password === 'paused-password') await verificationGate.pause?.();
      return actual.verifyPassword(password, encoded);
    },
  };
});

let config: AppConfig;
let server: RunningServer;
let provider: StubSandboxProvider;
const cleanups: (() => Promise<void>)[] = [];

beforeEach(async () => {
  const database = await createTestDatabase();
  cleanups.push(database.drop);
  config = testConfig(database.url, { ORCH_TRUSTED_PROXIES: '127.0.0.1' });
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

function loginFrom(server: RunningServer, address: string, email: string, password: string) {
  return new ApiClient(server.url).request(
    'POST',
    '/api/auth/login',
    { email, password },
    { 'x-real-ip': address },
  );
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
  it('shares an atomic limit per IPv6 /64 and case-insensitive email across servers', async () => {
    const peer = await startPeer();
    const address = '2001:db8::1';
    for (let index = 0; index < 4; index++) {
      expect((await loginFrom(server, address, ADMIN_EMAIL, 'wrong-password')).status).toBe(401);
    }
    const attempts = await Promise.all([
      loginFrom(server, address, ADMIN_EMAIL.toUpperCase(), 'wrong-password'),
      loginFrom(peer, '2001:0DB8:0:0:0:12:34:2', ADMIN_EMAIL, 'wrong-password'),
    ]);
    expect(attempts.map(({ status }) => status).sort()).toEqual([401, 429]);

    const denied = await loginFrom(peer, '2001:db8::f00', ADMIN_EMAIL, ADMIN_PASSWORD);
    expect(denied.status).toBe(429);
    expect(denied.headers.get('retry-after')).toBe('60');
    expect(denied.headers.has('set-cookie')).toBe(false);
    expect((await loginFrom(peer, address, 'unknown@example.com', 'wrong-password')).status).toBe(
      401,
    );
    const owner = await loginFrom(peer, '2001:db8:0:1::1', ADMIN_EMAIL, ADMIN_PASSWORD);
    expect(owner.status).toBe(200);
    expect(owner.headers.has('set-cookie')).toBe(true);

    const db = server.app.get<Db>(DATABASE);
    await sql`update login_attempts set expires_at = now() - interval '1 second'`.execute(db);
    expect((await loginFrom(peer, address, ADMIN_EMAIL, ADMIN_PASSWORD)).status).toBe(200);
  });

  it.each([
    { address: '192.0.2.1', equivalent: '::ffff:c000:201', separate: '192.0.2.2' },
    {
      address: '2001:db8:22:23::1',
      equivalent: '2001:db8:22:23:abcd::1',
      separate: '2001:db8:22:24::1',
    },
  ])(
    'limits total attempts for $address, including attempts for unknown emails',
    async ({ address, equivalent, separate }) => {
      const peer = await startPeer();
      for (let index = 0; index < 10; index++) {
        const email = `unknown-${index.toString()}@example.com`;
        expect((await loginFrom(server, address, email, 'wrong-password')).status).toBe(401);
      }
      const denied = await loginFrom(peer, equivalent, ADMIN_EMAIL, ADMIN_PASSWORD);
      expect(denied.status).toBe(429);
      expect(denied.headers.get('retry-after')).toBe('60');
      const db = server.app.get<Db>(DATABASE);
      expect(await db.selectFrom('login_attempts').select('bucket').execute()).toHaveLength(11);
      expect((await loginFrom(peer, separate, ADMIN_EMAIL, ADMIN_PASSWORD)).status).toBe(200);
      await sql`update login_attempts set expires_at = now() - interval '1 second'`.execute(db);
      expect((await loginFrom(server, address, ADMIN_EMAIL, ADMIN_PASSWORD)).status).toBe(200);
      // Expired windows restart in place; the periodic prune removes the rest.
      expect(await db.selectFrom('login_attempts').select('bucket').execute()).toHaveLength(14);
      expect(await pruneExpiredAuthAttempts(db)).toBe(12);
      expect(await db.selectFrom('login_attempts').select('bucket').execute()).toHaveLength(2);
    },
  );

  it('uses the socket address for missing, malformed or untrusted address headers', async () => {
    const directConfig = testConfig(config.databaseUrl);
    cleanups.push(() => rm(directConfig.blob.dir, { recursive: true, force: true }));
    const direct = await startTestServer(directConfig, provider);
    cleanups.push(() => direct.close());

    const directApi = new ApiClient(direct.url);
    expect((await directApi.login(ADMIN_EMAIL, 'wrong-password')).status).toBe(401);
    expect((await loginFrom(direct, '192.0.2.1', ADMIN_EMAIL, 'wrong-password')).status).toBe(401);
    for (const header of ['unknown', '192.0.2.1, 192.0.2.2', '192.0.2.1:8080']) {
      expect((await loginFrom(server, header, ADMIN_EMAIL, 'wrong-password')).status).toBe(401);
    }

    const denied = await loginFrom(direct, '192.0.2.2', ADMIN_EMAIL, ADMIN_PASSWORD);
    expect(denied.status).toBe(429);
    expect(denied.headers.get('retry-after')).toBe('60');
    expect((await loginFrom(server, '192.0.2.1', ADMIN_EMAIL, ADMIN_PASSWORD)).status).toBe(200);
  });

  it('uses the proxy header only for the configured peer on a dual-stack listener', async () => {
    const proxyConfig = testConfig(config.databaseUrl, {
      ORCH_LISTEN_HOST: '::',
      ORCH_TRUSTED_PROXIES: '192.0.2.10, 127.0.0.0/24',
    });
    cleanups.push(() => rm(proxyConfig.blob.dir, { recursive: true, force: true }));
    const dualStack = await startTestServer(proxyConfig, provider);
    cleanups.push(() => dualStack.close());
    const { port } = (dualStack.app.getHttpServer() as Server).address() as AddressInfo;
    const trusted = { ...dualStack, url: `http://127.0.0.1:${port.toString()}` };
    const direct = { ...dualStack, url: `http://[::1]:${port.toString()}` };
    const login = vi.spyOn(dualStack.app.get(AuthService), 'login');
    try {
      expect((await loginFrom(trusted, '192.0.2.1', ADMIN_EMAIL, ADMIN_PASSWORD)).status).toBe(200);
      expect((await loginFrom(direct, '192.0.2.1', ADMIN_EMAIL, ADMIN_PASSWORD)).status).toBe(200);
      expect(login).toHaveBeenNthCalledWith(1, ADMIN_EMAIL, ADMIN_PASSWORD, '192.0.2.1');
      expect(login).toHaveBeenNthCalledWith(2, ADMIN_EMAIL, ADMIN_PASSWORD, '::1');
    } finally {
      login.mockRestore();
    }
  });

  it('gives each IPv6 /64 at most one local verification slot', async () => {
    let active = false;
    let resume: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    verificationGate.pause = () => {
      active = true;
      return held;
    };

    const address = '2001:db8::1';
    const attempt = loginFrom(server, address, 'unknown@example.com', 'paused-password');
    try {
      await waitFor(() => active || undefined, 'active verification');
      const owner = await loginFrom(server, '2001:db8:0:1::1', ADMIN_EMAIL, ADMIN_PASSWORD);
      expect(owner.status).toBe(200);
      const concurrent = await loginFrom(server, '2001:db8::2', ADMIN_EMAIL, ADMIN_PASSWORD);
      expect(concurrent.status).toBe(429);
      expect(concurrent.headers.get('retry-after')).toBe('1');
    } finally {
      verificationGate.pause = null;
      resume();
      await attempt;
    }
    expect((await attempt).status).toBe(401);
    expect((await loginFrom(server, address, ADMIN_EMAIL, ADMIN_PASSWORD)).status).toBe(200);
  });

  it('caps concurrent password work across different addresses', async () => {
    let active = 0;
    let resume: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    verificationGate.pause = () => {
      active++;
      return held;
    };

    const heldAttempts = Promise.all(
      ['192.0.2.1', '192.0.2.2', '192.0.2.3', '192.0.2.4'].map((address) =>
        loginFrom(server, address, ADMIN_EMAIL, 'paused-password'),
      ),
    );
    try {
      await waitFor(() => active === 4 || undefined, 'four active verifications');
      const busy = await loginFrom(server, '192.0.2.5', ADMIN_EMAIL, ADMIN_PASSWORD);
      expect(busy.status).toBe(429);
      expect(busy.headers.get('retry-after')).toBe('1');
    } finally {
      verificationGate.pause = null;
      resume();
      await heldAttempts;
    }

    expect((await heldAttempts).map(({ status }) => status)).toEqual([401, 401, 401, 401]);
    expect((await loginFrom(server, '192.0.2.5', ADMIN_EMAIL, ADMIN_PASSWORD)).status).toBe(200);
  });
});

describe('F17: stream authorization', () => {
  it('ends a stream after logout on a peer and withholds new live events', async () => {
    const peer = await startPeer();
    const { api, session, path, stream } = await streamSession();
    const sandboxId = session.sandboxId ?? '';
    await waitForSandboxStart(api, session.id);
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
