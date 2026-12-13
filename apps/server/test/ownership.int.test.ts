// Every entity route answers 404 to a user who does not own the entity.
// (Kept from the review's regression suite.)
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { Me, Project, SessionDetail } from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { DATABASE, type Db } from '../src/db/database.js';
import type { RunningServer } from '../src/server.js';
import {
  ApiClient,
  createTestDatabase,
  StubSandboxProvider,
  startTestServer,
  testConfig,
} from './harness.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let server: RunningServer;
let config: ReturnType<typeof testConfig>;
let owner: ApiClient;
let other: ApiClient;

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  server = await startTestServer(config, new StubSandboxProvider());
  owner = new ApiClient(server.url);
  await owner.login();
  await server.app
    .get<Db>(DATABASE)
    .insertInto('users')
    .values({
      id: randomUUID(),
      email: 'second@example.com',
      password_hash: await hashPassword('second-user-password'),
    })
    .execute();
  other = new ApiClient(server.url);
  expect((await other.login('second@example.com', 'second-user-password')).status).toBe(200);
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

it('every entity REST route rejects a different owner with 404', async () => {
  const project = await owner.json<Project>('POST', '/api/projects', {
    name: 'mine',
    repoUrl: 'https://example.com/mine.git',
  });
  const session = await owner.json<SessionDetail>('POST', '/api/sessions', {
    name: 'mine',
    projectId: project.id,
  });
  const routes: [string, string, unknown?][] = [
    ['GET', `/api/projects/${project.id}`],
    ['PATCH', `/api/projects/${project.id}`, { archived: true }],
    ['GET', `/api/projects/${project.id}/board`],
    ['GET', `/api/projects/${project.id}/stream`],
    ['GET', `/api/projects/${project.id}/orchestrator`],
    ['POST', `/api/projects/${project.id}/orchestrator`, {}],
    ['POST', `/api/projects/${project.id}/orchestrator/open`, {}],
    ['POST', `/api/projects/${project.id}/orchestrator/clear`, { sessionId: session.id }],
    ['GET', `/api/projects/${project.id}/orchestrator/archive`],
    ['GET', `/api/sessions?projectId=${project.id}`],
    ['POST', '/api/sessions', { name: 'x', projectId: project.id }],
    ['POST', '/api/sessions', { name: 'x', parentSessionId: session.id }],
    ['PATCH', `/api/sessions/${session.id}`, { archived: true }],
    ['GET', `/api/sessions/${session.id}/pull-request`],
    ['GET', `/api/sessions/${session.id}/activity`],
    ['GET', `/api/sessions/${session.id}`],
    ['GET', `/api/sessions/${session.id}/events`],
    ['GET', `/api/sessions/${session.id}/events/1/output`],
    ['GET', `/api/sessions/${session.id}/stream`],
    ['GET', `/api/sessions/${session.id}/workspace/tree`],
    ['GET', `/api/sessions/${session.id}/workspace/file?path=README.md`],
    ['GET', `/api/sessions/${session.id}/workspace/git`],
    ['GET', `/api/sandboxes/${session.sandboxId ?? ''}`],
    ['POST', `/api/sessions/${session.id}/prompts`, { text: 'hello' }],
    ['POST', `/api/sessions/${session.id}/permissions/x`, { decision: 'deny' }],
    ['POST', `/api/sessions/${session.id}/cancel`],
    ['POST', `/api/sessions/${session.id}/stop`],
    ['DELETE', `/api/sessions/${session.id}`],
  ];
  for (const [method, path, body] of routes) {
    expect((await other.request(method, path, body)).status, `${method} ${path}`).toBe(404);
  }
  expect((await other.json<Me>('GET', '/api/auth/me')).email).toBe('second@example.com');
  expect((await other.json<SessionDetail[]>('GET', '/api/sessions')).length).toBe(0);
  expect((await other.json<Project[]>('GET', '/api/projects')).length).toBe(0);
  expect((await owner.json<Project>('GET', `/api/projects/${project.id}`)).archivedAt).toBeNull();
});
