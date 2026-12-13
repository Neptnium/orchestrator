// Shared setup of the project settings, scripts, environment and cues tests.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type {
  Continuation,
  CreateProjectRequest,
  CreateSessionRequest,
  EventBody,
  Project,
  RunnerCommand,
  SessionDetail,
  SessionEvent,
} from '@app/protocol';
import { expect } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import type { JsonLogger } from '../src/common/logger.js';
import type { AppConfig } from '../src/config/config.js';
import { DATABASE, type Db } from '../src/db/database.js';
import type { ExternalSecretsProviders } from '../src/environment/secrets-provider.js';
import { type RunningServer, startServer } from '../src/server.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  StubSandboxProvider,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

/** Repository of the test projects; no test reaches it. */
export const REPO = 'https://example.com/acme/app.git';

/** Email and password of the second user, who owns nothing of the first's. */
const OTHER = { email: 'other@example.com', password: 'other-user-password' };

/** A test server with its database, a logged-in admin and a second user. */
export interface SettingsTestServer {
  database: Awaited<ReturnType<typeof createTestDatabase>>;
  config: AppConfig;
  provider: StubSandboxProvider;
  server: RunningServer;
  db: Db;
  /** The admin. */
  api: ApiClient;
  /** Another user. */
  other: ApiClient;
  /** Runners and readers to close after each test. */
  cleanups: (() => Promise<void>)[];
}

/**
 * Starts a server on a new database (or on an existing one), logs the
 * admin in and creates a second user (once per database).
 *
 * @param overrides - Configuration variables.
 * @param options - An existing database and provider to reuse, and a logger.
 * @returns The server and its clients.
 */
export async function startSettingsServer(
  overrides: Record<string, string> = {},
  options: {
    database?: SettingsTestServer['database'];
    logger?: JsonLogger;
    secretsProviders?: ExternalSecretsProviders;
    /** The provider of a previous server on the database, which knows its sandboxes. */
    provider?: StubSandboxProvider;
  } = {},
): Promise<SettingsTestServer> {
  const database = options.database ?? (await createTestDatabase());
  const config = testConfig(database.url, overrides);
  const provider = options.provider ?? new StubSandboxProvider();
  const server = await startServer(
    config,
    provider,
    options.logger,
    undefined,
    undefined,
    options.secretsProviders,
  );
  const db = server.app.get<Db>(DATABASE);
  const api = new ApiClient(server.url);
  await api.login();
  const known = await db
    .selectFrom('users')
    .select('id')
    .where('email', '=', OTHER.email)
    .executeTakeFirst();
  if (known === undefined) {
    await db
      .insertInto('users')
      .values({
        id: randomUUID(),
        email: OTHER.email,
        password_hash: await hashPassword(OTHER.password),
      })
      .execute();
  }
  const other = new ApiClient(server.url);
  expect((await other.login(OTHER.email, OTHER.password)).status).toBe(200);
  return { database, config, provider, server, db, api, other, cleanups: [] };
}

/**
 * Stops a test server; drops its database unless `keepDatabase`.
 *
 * @param test - The server.
 * @param keepDatabase - Whether another server uses the database next.
 */
export async function stopSettingsServer(
  test: SettingsTestServer,
  keepDatabase = false,
): Promise<void> {
  for (const cleanup of test.cleanups.splice(0).reverse()) await cleanup();
  await test.server.close();
  if (!keepDatabase) await test.database.drop();
  await rm(test.config.blob.dir, { recursive: true, force: true });
}

/**
 * Creates a project.
 *
 * @param api - Client.
 * @param body - Fields to set.
 * @returns The project.
 */
export function createProject(
  api: ApiClient,
  body: Partial<CreateProjectRequest> = {},
): Promise<Project> {
  return api.json<Project>('POST', '/api/projects', {
    name: `project ${randomUUID().slice(0, 8)}`,
    repoUrl: REPO,
    defaultBranch: 'main',
    ...body,
  });
}

/**
 * Creates a session.
 *
 * @param api - Client.
 * @param body - Fields to set.
 * @returns The session.
 */
export function createSession(
  api: ApiClient,
  body: Partial<CreateSessionRequest> = {},
): Promise<SessionDetail> {
  return api.json<SessionDetail>('POST', '/api/sessions', { name: 'task', ...body });
}

/**
 * Connects a scripted runner to a session's sandbox.
 *
 * @param test - The server.
 * @param session - The session.
 * @param capabilities - What the runner announces.
 * @returns The runner (closed after the test).
 */
export async function connectRunner(
  test: SettingsTestServer,
  session: SessionDetail,
  capabilities: string[] = [],
): Promise<FakeRunner> {
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(test.api, session.id);
  const runner = new FakeRunner(test.server.url, sandboxId, test.provider.tokenOf(sandboxId));
  test.cleanups.push(() => runner.close());
  await runner.connect([], capabilities);
  return runner;
}

/**
 * Connects a runner and consumes its attach command.
 *
 * @param test - The server.
 * @param session - The session.
 * @param capabilities - What the runner announces.
 * @returns The runner and the attach command it received.
 */
export async function attach(
  test: SettingsTestServer,
  session: SessionDetail,
  capabilities: string[] = [],
): Promise<{
  runner: FakeRunner;
  command: Extract<RunnerCommand, { kind: 'session.attach' }>;
}> {
  const runner = await connectRunner(test, session, capabilities);
  const command = await runner.nextCommand('session.attach');
  return { runner, command };
}

/** Events of a runner that prepared the workspace and started the agent. */
export const READY: EventBody[] = [
  { type: 'workspace.ready', payload: { path: '/data/workspace', repoUrl: REPO, commit: null } },
  {
    type: 'session.ready',
    payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 't' },
  },
];

/**
 * Reads a session's whole history.
 *
 * @param api - Client.
 * @param sessionId - Session id.
 * @returns The events.
 */
export async function history(api: ApiClient, sessionId: string): Promise<SessionEvent[]> {
  const page = await api.json<{ events: SessionEvent[] }>(
    'GET',
    `/api/sessions/${sessionId}/events?limit=1000`,
  );
  return page.events;
}

/**
 * Waits until a session has a status.
 *
 * @param api - Client.
 * @param sessionId - Session id.
 * @param status - Expected status.
 * @returns The session.
 */
export function waitForStatus(
  api: ApiClient,
  sessionId: string,
  status: string,
): Promise<SessionDetail> {
  return waitFor(async () => {
    const session = await api.json<SessionDetail>('GET', `/api/sessions/${sessionId}`);
    return session.status === status ? session : undefined;
  }, `session ${status}`);
}

/**
 * Requests a note, writes the scripted response and starts a successor.
 * The successor stays unconnected so the source remains available to background jobs.
 * @param api - Session owner's client.
 * @param runner - Source session's scripted runner.
 * @param sessionId - Source worker.
 * @param nextSeq - Source runner's next event sequence.
 */
export async function startHandoffContinuation(
  api: ApiClient,
  runner: FakeRunner,
  sessionId: string,
  nextSeq: number,
): Promise<void> {
  const path = `/api/sessions/${sessionId}/handoff/continuation`;
  const draft = await api.json<Continuation>('POST', path);
  const prompt = await runner.nextCommand('session.prompt');
  const note = 'Continue from the pushed branch.';
  await runner.emit(sessionId, nextSeq, [
    { type: 'user.message', payload: { commandId: prompt.commandId, text: prompt.text } },
    { type: 'turn.started', payload: { turnId: 'handoff-note', commandId: prompt.commandId } },
    { type: 'assistant.delta', payload: { turnId: 'handoff-note', messageId: 'note', text: note } },
    {
      type: 'turn.completed',
      payload: { turnId: 'handoff-note', stopReason: 'end_turn', usage: null },
    },
  ]);
  const started = await api.json<Continuation>('POST', `${path}/start`, {
    draftId: draft.id,
    note,
    driver: 'fake',
    model: null,
  });
  expect(started.status).toBe('starting');
}
