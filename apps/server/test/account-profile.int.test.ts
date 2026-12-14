import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { MeSchema, type Me } from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { DATABASE, type Db } from '../src/db/database.js';
import type { RunningServer } from '../src/server.js';
import {
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
} from './harness.js';

const profilePath = '/api/auth/me';
const avatarPath = `${profilePath}/avatar`;
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let config: ReturnType<typeof testConfig>;
let server: RunningServer;
let owner: ApiClient;
let other: ApiClient;
let anonymous: ApiClient;

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  server = await startTestServer(config, new StubSandboxProvider());
  owner = new ApiClient(server.url);
  other = new ApiClient(server.url);
  anonymous = new ApiClient(server.url);
  expect((await owner.login()).status).toBe(200);
  const email = 'other@example.com';
  const password = 'another-test-password';
  await server.app
    .get<Db>(DATABASE)
    .insertInto('users')
    .values({ id: randomUUID(), email, password_hash: await hashPassword(password) })
    .execute();
  expect((await other.login(email, password)).status).toBe(200);
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

function upload(
  client: ApiClient,
  data: Uint8Array<ArrayBuffer>,
  contentType = 'application/octet-stream',
) {
  return fetch(`${client.baseUrl}${avatarPath}`, {
    method: 'PUT',
    headers: { cookie: client.cookieHeader, 'content-type': contentType },
    body: data,
  });
}

async function profileAudit(userId: string) {
  return server.app
    .get<Db>(DATABASE)
    .selectFrom('audit_events')
    .select(['metadata', 'outcome'])
    .where('action', '=', 'auth.profile_update')
    .where('actor_user_id', '=', userId)
    .where('target_id', '=', userId)
    .execute();
}

it('updates, trims, and clears only the authenticated account name', async () => {
  const initial = await owner.json<Me>('GET', profilePath);
  expect(initial.displayName).toBeUndefined();
  const updated = await owner.json<Me>('PATCH', profilePath, { displayName: '  Profile Owner  ' });
  expect(updated.displayName).toBe('Profile Owner');
  expect(await owner.json<Me>('GET', profilePath)).toEqual(updated);
  expect((await owner.request('PATCH', profilePath, { displayName: ' ' })).status).toBe(400);
  expect(
    (await other.request('PATCH', profilePath, { id: initial.id, displayName: 'Intruder' })).status,
  ).toBe(400);
  expect((await anonymous.request('PATCH', profilePath, { displayName: 'Intruder' })).status).toBe(
    401,
  );
  await other.json<Me>('PATCH', profilePath, { displayName: 'Another Profile' });
  expect(await owner.json<Me>('GET', profilePath)).toEqual(updated);
  expect(
    (await owner.json<Me>('PATCH', profilePath, { displayName: null })).displayName,
  ).toBeUndefined();
  expect(
    (await profileAudit(initial.id)).filter((event) => event.metadata.field === 'displayName'),
  ).toEqual([
    { metadata: { field: 'displayName' }, outcome: 'success' },
    { metadata: { field: 'displayName' }, outcome: 'success' },
  ]);
});

it('checks image bytes and size, versions replacements, and serves pictures only to their signed-in owner', async () => {
  expect((await anonymous.request('GET', avatarPath)).status).toBe(401);
  expect((await upload(anonymous, Uint8Array.from(png))).status).toBe(401);
  expect((await upload(owner, new TextEncoder().encode('<svg/>'), 'image/png')).status).toBe(415);
  const oversized = new Uint8Array(1024 * 1024 + 1);
  oversized.set(png);
  expect((await upload(owner, oversized)).status).toBe(413);
  expect((await owner.json<Me>('GET', profilePath)).avatarUrl).toBeUndefined();

  const first = await upload(owner, Uint8Array.from(png));
  expect(first.status).toBe(200);
  const updated = MeSchema.parse(await first.json());
  const firstUrl = updated.avatarUrl!;
  expect((await owner.json<Me>('GET', profilePath)).avatarUrl).toBe(firstUrl);
  expect((await anonymous.request('GET', firstUrl)).status).toBe(401);
  expect((await other.request('GET', firstUrl)).status).toBe(404);
  await other.json<Me>('DELETE', firstUrl);
  const image = await owner.request('GET', firstUrl);
  expect(image.status).toBe(200);
  expect(image.headers.get('content-type')).toBe('image/png');
  expect(image.headers.get('cache-control')).toBe('private, no-cache');
  expect(Buffer.from(await image.arrayBuffer())).toEqual(png);

  const replacement = await upload(owner, Uint8Array.from(png));
  expect(replacement.status).toBe(200);
  const nextUrl = MeSchema.parse(await replacement.json()).avatarUrl!;
  expect(nextUrl).not.toBe(firstUrl);
  expect((await owner.request('GET', firstUrl)).status).toBe(404);
  expect((await owner.request('GET', nextUrl)).status).toBe(200);
  expect((await owner.json<Me>('DELETE', avatarPath)).avatarUrl).toBeUndefined();
  expect((await owner.request('GET', nextUrl)).status).toBe(404);
  expect(
    (await profileAudit(updated.id)).filter((event) => event.metadata.field === 'avatar'),
  ).toEqual([
    { metadata: { field: 'avatar' }, outcome: 'success' },
    { metadata: { field: 'avatar' }, outcome: 'success' },
    { metadata: { field: 'avatar' }, outcome: 'success' },
  ]);
});
