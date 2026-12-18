import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { type Me, type Project, SidebarPinsSchema, type SessionDetail } from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
} from '../../test/harness.js';
import { hashPassword } from '../auth/password.js';
import type { AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import type { RunningServer } from '../server.js';

let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
let config: AppConfig | undefined;
let server: RunningServer | undefined;
let db: Db;
let owner: ApiClient;
let viewer: ApiClient;
let organizationId: string;
const viewerId = randomUUID();

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  server = await startTestServer(config, new StubSandboxProvider());
  db = server.app.get<Db>(DATABASE);
  owner = new ApiClient(server.url);
  expect((await owner.login()).status).toBe(200);
  const me = await owner.json<Me>('GET', '/api/auth/me');
  organizationId = me.currentOrganization!.id;
  await db
    .insertInto('users')
    .values({
      id: viewerId,
      email: 'pin-viewer@example.com',
      password_hash: await hashPassword('viewer-test-password'),
    })
    .execute();
  await db
    .updateTable('organization_members')
    .set({ role: 'viewer' })
    .where('user_id', '=', viewerId)
    .execute();
  viewer = new ApiClient(server.url);
  expect((await viewer.login('pin-viewer@example.com', 'viewer-test-password')).status).toBe(200);
});

afterAll(async () => {
  await server?.close();
  await database?.drop();
  if (config !== undefined) await rm(config.blob.dir, { recursive: true, force: true });
});

async function list(api: ApiClient) {
  return SidebarPinsSchema.parse(
    await api.json<unknown>('GET', `/api/pins?organizationId=${organizationId}`),
  );
}

function project(name: string) {
  return owner.json<Project>('POST', '/api/projects', {
    name,
    repoUrl: 'https://example.com/acme/app.git',
  });
}

it('isolates personal pins and keeps the original time when a viewer pins twice', async () => {
  const item = await project('Personal pins');
  const pin = `/api/pins/project/${item.id}`;
  expect((await viewer.request('PUT', pin)).status).toBe(204);
  const first = (await list(viewer)).pins.find(({ id }) => id === item.id);
  expect(first).toMatchObject({ kind: 'project', id: item.id, position: null });
  expect((await viewer.request('PUT', pin)).status).toBe(204);
  expect((await list(viewer)).pins.filter(({ id }) => id === item.id)).toEqual([first]);
  expect((await list(owner)).pins.some(({ id }) => id === item.id)).toBe(false);
  expect((await owner.request('PUT', pin)).status).toBe(204);
  expect((await viewer.request('DELETE', pin)).status).toBe(204);
  expect((await viewer.request('DELETE', pin)).status).toBe(204);
  expect((await list(viewer)).pins.some(({ id }) => id === item.id)).toBe(false);
  expect((await list(owner)).pins.some(({ id }) => id === item.id)).toBe(true);
  expect((await viewer.request('PUT', `${pin}?organizationId=${randomUUID()}`)).status).toBe(404);
  await db.deleteFrom('projects').where('id', '=', item.id).execute();
  expect(
    await db
      .selectFrom('user_pins')
      .select('resource_id')
      .where('resource_id', '=', item.id)
      .execute(),
  ).toEqual([]);
});

it('hides archived or inaccessible resources without clearing their pins', async () => {
  const item = await project('Pin access');
  const session = await owner.json<SessionDetail>('POST', '/api/sessions', {
    name: 'Viewer can pin',
    projectId: item.id,
  });
  const sessionPin = `/api/pins/session/${session.id}`;
  const projectPin = `/api/pins/project/${item.id}`;
  expect((await viewer.request('PUT', projectPin)).status).toBe(204);
  expect((await viewer.request('PUT', sessionPin)).status).toBe(204);
  expect(
    (await viewer.json<SessionDetail>('GET', `/api/sessions/${session.id}`)).pinnedAt,
  ).toBeTruthy();
  expect(
    (await owner.json<SessionDetail>('GET', `/api/sessions/${session.id}`)).pinnedAt,
  ).toBeNull();

  await owner.json('PATCH', `/api/sessions/${session.id}`, { archived: true, pinned: true });
  expect((await list(viewer)).sessions).toEqual([]);
  expect((await list(viewer)).pins.map(({ id }) => id)).toEqual([item.id]);
  await owner.json('PATCH', `/api/sessions/${session.id}`, { archived: false });
  expect((await list(viewer)).sessions.map(({ id }) => id)).toEqual([session.id]);

  await db
    .updateTable('projects')
    .set({ archived_at: new Date() })
    .where('id', '=', item.id)
    .execute();
  expect((await list(viewer)).pins).toEqual([]);
  await db
    .updateTable('projects')
    .set({ archived_at: null, visibility: 'private' })
    .where('id', '=', item.id)
    .execute();
  expect(await list(viewer)).toEqual({ pins: [], sessions: [] });
  expect((await viewer.request('PUT', sessionPin)).status).toBe(404);
  expect((await viewer.request('DELETE', projectPin)).status).toBe(404);

  await db
    .updateTable('projects')
    .set({ visibility: 'public' })
    .where('id', '=', item.id)
    .execute();
  expect((await list(viewer)).sessions.map(({ id }) => id)).toEqual([session.id]);
  await db.deleteFrom('sessions').where('id', '=', session.id).execute();
  expect(
    await db
      .selectFrom('user_pins')
      .select('resource_id')
      .where('resource_id', '=', session.id)
      .execute(),
  ).toEqual([]);
});

it('stores order within a pinned group and rejects ids outside it', async () => {
  const first = await project('First order');
  const second = await project('Second order');
  for (const id of [first.id, second.id]) {
    expect((await viewer.request('PUT', `/api/pins/project/${id}`)).status).toBe(204);
  }
  const ids = (await list(viewer)).pins
    .filter(({ kind }) => kind === 'project')
    .map(({ id }) => id);
  const order = [second.id, first.id, ...ids.filter((id) => id !== first.id && id !== second.id)];
  expect(
    (await viewer.request('PATCH', '/api/pins/order', { kind: 'project', ids: order })).status,
  ).toBe(204);
  const positions = new Map((await list(viewer)).pins.map((pin) => [pin.id, pin.position]));
  expect(order.map((id) => positions.get(id))).toEqual(order.map((_id, index) => index));
  expect(
    (
      await viewer.request('PATCH', '/api/pins/order', {
        kind: 'project',
        ids: [randomUUID(), ...order.slice(1)],
      })
    ).status,
  ).toBe(409);
});
