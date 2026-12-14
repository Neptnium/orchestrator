import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { JobsService } from '../src/jobs/jobs.service.js';
import { browserStreamPath, type CreatedPersonalToken } from '@app/protocol';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { waitFor } from './harness.js';
import {
  createProject,
  createSession,
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
} from './settings-harness.js';

const settings = { ORCH_MAX_USER_STREAMS: '2', ORCH_MAX_TOKEN_STREAMS: '1' };
const notifications = '/api/notifications/stream';
const readers: { close: () => void; response: Promise<Response> }[] = [];
let primary: SettingsTestServer;
let peer: SettingsTestServer;

beforeAll(async () => {
  primary = await startSettingsServer(settings);
  peer = await startSettingsServer(settings, {
    database: primary.database,
    provider: primary.provider,
  });
});

afterEach(async () => {
  for (const reader of readers.splice(0)) reader.close();
  await waitFor(async () => {
    const row = await primary.db.selectFrom('stream_leases').select('id').executeTakeFirst();
    return row === undefined || undefined;
  }, 'closed streams release their reservations');
});

afterAll(async () => {
  await stopSettingsServer(peer, true);
  await stopSettingsServer(primary);
});

function open(server: SettingsTestServer, path: string, token?: string) {
  const controller = new AbortController();
  const reader = {
    close: () => {
      controller.abort();
    },
    response: fetch(`${server.server.url}${path}`, {
      headers:
        token === undefined
          ? { cookie: server.api.cookieHeader }
          : { authorization: `Bearer ${token}` },
      signal: controller.signal,
    }),
  };
  // Node can cancel an unread body when its Response is collected. Keep it alive until close().
  readers.push(reader);
  return reader;
}

async function refused(response: Response, scope: 'token' | 'user', limit: number) {
  expect(response.status).toBe(429);
  expect(response.headers.get('retry-after')).toBe('5');
  expect(await response.json()).toMatchObject({ scope, limit, code: 'stream_limit_reached' });
}

function viewerStatus(server: SettingsTestServer, id: string): Promise<number> {
  const socket = new WebSocket(
    `${server.server.url.replace(/^http/, 'ws')}${browserStreamPath(id)}`,
    {
      headers: { cookie: server.api.cookieHeader },
    },
  );
  return new Promise((resolve, reject) => {
    socket.once('unexpected-response', (_request, response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    socket.once('error', reject);
    socket.once('open', () => {
      socket.close();
      resolve(101);
    });
  });
}

it('shares admission across replicas and stream types, including upgrades', async () => {
  const project = await createProject(primary.api);
  const session = await createSession(primary.api, { projectId: project.id });
  const sessionEvents = open(primary, `/api/sessions/${session.id}/stream`);
  expect((await sessionEvents.response).status).toBe(200);

  const board = open(peer, `/api/projects/${project.id}/stream`);
  const alerts = open(primary, notifications);
  const [boardResponse, alertsResponse] = await Promise.all([board.response, alerts.response]);
  expect([boardResponse.status, alertsResponse.status].sort()).toEqual([200, 429]);
  await refused(boardResponse.status === 429 ? boardResponse : alertsResponse, 'user', 2);
  expect(await viewerStatus(peer, session.id)).toBe(429);

  sessionEvents.close();
  await waitFor(async () => {
    const active = await primary.db.selectFrom('stream_leases').select('id').execute();
    return active.length === 1 || undefined;
  }, 'session stream released');
  expect((await open(peer, notifications).response).status).toBe(200);
});

it('limits each bearer token independently and counts all its streams against the user', async () => {
  const project = await createProject(primary.api);
  const session = await createSession(primary.api, { projectId: project.id });
  const mint = (name: string) =>
    primary.api.json<CreatedPersonalToken>('POST', '/api/auth/tokens', {
      name,
      scopes: ['session.read', 'project.read'],
      expiresInDays: 1,
    });
  const first = await mint('First reader');
  const second = await mint('Second reader');
  const path = `/api/sessions/${session.id}/stream`;
  expect((await open(primary, path, first.token).response).status).toBe(200);
  const board = `/api/projects/${project.id}/stream`;
  await refused(await open(peer, board, first.token).response, 'token', 1);
  expect((await open(peer, board, second.token).response).status).toBe(200);
  await refused(await open(primary, notifications).response, 'user', 2);
});

it('ignores expired reservations and sweeps them through the lifecycle job', async () => {
  expect((await open(primary, notifications).response).status).toBe(200);
  const lease = await primary.db.selectFrom('stream_leases').selectAll().executeTakeFirstOrThrow();
  const expiredId = randomUUID();
  await primary.db
    .insertInto('stream_leases')
    .values({
      ...lease,
      id: expiredId,
      expires_at: sql<Date>`statement_timestamp() - interval '1 minute'`,
    })
    .execute();

  expect((await open(peer, notifications).response).status).toBe(200);
  await refused(await open(primary, notifications).response, 'user', 2);

  await peer.server.app.get(JobsService).send('data.cleanup', {});
  await waitFor(async () => {
    const rows = await primary.db.selectFrom('stream_leases').select('id').execute();
    return rows.some(({ id }) => id === expiredId) ? undefined : rows;
  }, 'expired reservation swept');
  const active = await primary.db.selectFrom('stream_leases').select('id').execute();
  expect(active).toHaveLength(2);
  expect(active.some(({ id }) => id === lease.id)).toBe(true);
});
