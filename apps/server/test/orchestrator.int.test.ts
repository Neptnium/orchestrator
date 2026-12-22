// The orchestrator agent of a project: its home and session, the five tools
// of its agent, every refusal, idempotency by request id, a server restart,
// the timeline events and the waiting-worker link. Through the HTTP API and
// a scripted runner, against a real Postgres.
import { sql } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  type CommandAccepted,
  type CreateProjectRequest,
  type CreateSessionRequest,
  DEFAULT_ORCHESTRATOR_SUGGESTIONS,
  type EnsureOrchestratorRequest,
  type EventBody,
  MAX_ORCHESTRATOR_LIVE_WORKERS,
  MAX_ORCHESTRATOR_MESSAGE_LENGTH,
  MAX_ORCHESTRATOR_OUTPUT_CHARS,
  MAX_ORCHESTRATOR_OUTPUT_EVENTS,
  MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT,
  NO_AVAILABLE_ROLE_AGENT,
  type OrchestratorHome,
  OrchestratorHomeSchema,
  type OrchestratorToolOp,
  type OrchestratorToolRequest,
  type OrchestratorToolResponse,
  type OrchestratorToolResult,
  type OrchestratorWorker,
  OrchestratorWorkerSchema,
  type Project,
  type ProjectSessionFrame,
  type ProjectSnapshot,
  type PromptSource,
  promptSourceLabel,
  recentWorkerOutput,
  type RunnerCommand,
  SESSION_RECOVERY_CAPABILITY,
  type SessionDetail,
  type SessionEvent,
  type SessionStatus,
  type SessionSummary,
  spawnedWorkerStatus,
  spawnGroups,
  SANDBOX_SETTINGS_ROUTE,
} from '@app/protocol';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { recordRunnerImageCapabilities } from '../src/orchestrator/runner-image-capabilities.js';
import { hashPassword } from '../src/auth/password.js';
import { secrets } from '../src/common/secrets.js';
import type { AppConfig } from '../src/config/config.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { EventLogService } from '../src/events/event-log.service.js';
import { OrchestratorToolsService } from '../src/orchestrator/orchestrator-tools.service.js';
import { WorkerWaitingService } from '../src/orchestrator/worker-waiting.service.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import { CommandsService } from '../src/sessions/commands.service.js';
import { SessionsService } from '../src/sessions/sessions.service.js';
import { WorkerReportsService } from '../src/worker-reports/worker-reports.service.js';
import type { RunningServer } from '../src/server.js';
import { exhaustProjectBudget } from './budget-fixtures.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  ProjectSseReader,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';
import { notificationsFor, subscribeToTestPush } from './notification-fixtures.js';
import { startHandoffContinuation } from './settings-harness.js';

const REPO = 'https://example.com/acme/app.git';
const SECOND_USER = { email: 'second@example.com', password: 'second-user-password' };
/**
 * What a runner that knows the orchestrator announces. The first two are
 * what makes the server send the agent settings in `session.attach`.
 */
const CAPABILITIES = [
  'session.configure',
  'approval_modes',
  'prompt.source',
  'orchestrator.tools',
  'orchestrator.prompts',
];

type AttachCommand = Extract<RunnerCommand, { kind: 'session.attach' }>;
type PromptCommand = Extract<RunnerCommand, { kind: 'session.prompt' }>;
type CreateWorker = Extract<OrchestratorToolRequest, { op: 'create_worker' }>;
/** A page of history, with the events as the protocol types them. */
interface EventsPage {
  events: SessionEvent[];
}

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let config: AppConfig;
let provider: StubSandboxProvider;
let server: RunningServer;
let api: ApiClient;
let other: ApiClient;
let db: Db;
const cleanups: (() => Promise<void>)[] = [];

async function signIn(): Promise<void> {
  db = server.app.get<Db>(DATABASE);
  api = new ApiClient(server.url);
  expect((await api.login()).status).toBe(200);
  other = new ApiClient(server.url);
  expect((await other.login(SECOND_USER.email, SECOND_USER.password)).status).toBe(200);
}

beforeAll(async () => {
  database = await createTestDatabase();
  // Sessions accumulate across cases. Leave room without starting 1,000 stop workers.
  config = testConfig(database.url, {
    ORCH_MAX_SANDBOXES: '200',
    ORCH_SANDBOX_IMAGE: 'test-orchestrator-runner',
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
  });
  provider = new StubSandboxProvider();
  server = await startTestServer(config, provider);
  await server.app
    .get<Db>(DATABASE)
    .insertInto('users')
    .values({
      id: randomUUID(),
      email: SECOND_USER.email,
      password_hash: await hashPassword(SECOND_USER.password),
    })
    .execute();
  await signIn();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

/** Stops the server and starts it again on the same database, as a restart does. */
async function restartServer(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await server.close();
  server = await startTestServer(config, provider);
  await signIn();
}

function createProject(body: Partial<CreateProjectRequest> = {}, client = api): Promise<Project> {
  return client.json<Project>('POST', '/api/projects', {
    name: `project ${randomUUID().slice(0, 8)}`,
    repoUrl: REPO,
    ...body,
  });
}

function createSession(
  body: Partial<CreateSessionRequest> = {},
  client = api,
): Promise<SessionDetail> {
  return client.json<SessionDetail>('POST', '/api/sessions', { name: 'task', ...body });
}

function detailOf(sessionId: string, client = api): Promise<SessionDetail> {
  return client.json<SessionDetail>('GET', `/api/sessions/${sessionId}`);
}

function homePath(projectId: string): string {
  return `/api/projects/${projectId}/orchestrator`;
}

async function readHome(projectId: string): Promise<OrchestratorHome> {
  return OrchestratorHomeSchema.parse(await api.json('GET', homePath(projectId)));
}

/** `POST /api/projects/:id/orchestrator`: the status and the home. */
async function ensure(
  projectId: string,
  body: EnsureOrchestratorRequest = {},
): Promise<{ status: number; session: SessionSummary }> {
  const response = await api.request('POST', homePath(projectId), body);
  const text = await response.text();
  if (![200, 201].includes(response.status)) {
    throw new Error(`POST orchestrator -> ${response.status.toString()}: ${text}`);
  }
  const home = OrchestratorHomeSchema.parse(JSON.parse(text));
  if (home.session === null) throw new Error('POST orchestrator returned no session');
  return { status: response.status, session: home.session };
}

/** A scripted runner attached to one session: numbers that session's events. */
class Attached {
  private seq: number;

  constructor(
    readonly runner: FakeRunner,
    readonly sessionId: string,
    readonly command: AttachCommand,
  ) {
    this.seq = command.nextSeq;
  }

  /** Highest seq this runner wrote (or the server wrote before it). */
  get lastSeq(): number {
    return this.seq - 1;
  }

  async emit(...bodies: EventBody[]): Promise<void> {
    await this.runner.emit(this.sessionId, this.seq, bodies);
    this.seq += bodies.length;
  }

  ask(request: OrchestratorToolRequest, requestId?: string): Promise<OrchestratorToolResult> {
    return this.runner.orchestrate(this.sessionId, request, requestId);
  }

  nextPrompt(): Promise<PromptCommand> {
    return this.runner.nextCommand('session.prompt');
  }
}

/** Connects a scripted runner to a session's sandbox and consumes its attach command. */
async function attach(
  session: { id: string; sandboxId: string | null },
  capabilities: string[] = CAPABILITIES,
  client = api,
): Promise<Attached> {
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(client, session.id);
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  cleanups.push(() => runner.close());
  await runner.connect([], capabilities);
  return new Attached(runner, session.id, await runner.nextCommand('session.attach'));
}

const ready: EventBody[] = [
  { type: 'workspace.ready', payload: { path: '/data/workspace', repoUrl: REPO, commit: null } },
  {
    type: 'session.ready',
    payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 't' },
  },
];

/** Attaches a runner and makes the session ready. */
async function start(
  session: { id: string; sandboxId: string | null },
  capabilities: string[] = CAPABILITIES,
  client = api,
): Promise<Attached> {
  const attached = await attach(session, capabilities, client);
  await attached.emit(...ready);
  return attached;
}

/** A project with its orchestrator session, attached and ready. */
async function startOrchestrator(
  body: EnsureOrchestratorRequest = {},
  capabilities: string[] = CAPABILITIES,
): Promise<{ project: Project; lead: Attached }> {
  const project = await createProject();
  const { status, session } = await ensure(project.id, body);
  expect(status).toBe(201);
  return { project, lead: await start(session, capabilities) };
}

function okOf<O extends OrchestratorToolOp>(
  result: OrchestratorToolResult,
  op: O,
): Extract<OrchestratorToolResponse, { op: O }> {
  if (result.status !== 'ok') {
    throw new Error(`Expected ${op} to succeed: ${result.error.code}: ${result.error.message}`);
  }
  expect(result.response.op).toBe(op);
  return result.response as Extract<OrchestratorToolResponse, { op: O }>;
}

/**
 * A current runner of the configured image announces its capabilities. Some
 * tests connect an older runner on the shared test image; when it is the
 * first runner of that image the file has seen (a test run alone), the image
 * would count as lacking `orchestrator.prompts`. This makes the image's
 * support known, so only the older runner's own connection lacks it.
 */
async function currentRunnerAnnounces(): Promise<void> {
  await recordRunnerImageCapabilities(db, config.sandbox.image, CAPABILITIES);
}

function codeOf(result: OrchestratorToolResult): string {
  return result.status === 'ok' ? 'ok' : result.error.code;
}

function creation(overrides: Partial<CreateWorker> = {}): CreateWorker {
  return {
    op: 'create_worker',
    title: `task ${randomUUID().slice(0, 8)}`,
    name: null,
    prompt: 'Do the task.',
    driver: null,
    model: null,
    effort: null,
    approvalMode: null,
    ...overrides,
  };
}

it.each([
  { gatewayOnly: 'false', expected: 'starts the orchestrator and its worker with Codex' },
  { gatewayOnly: 'true', expected: 'explains how to configure a role when no driver can run' },
])('$expected when Fake is off', async ({ gatewayOnly }) => {
  const isolated = await createTestDatabase();
  const image = 'test-role-agent-runner';
  const configuration = testConfig(isolated.url, {
    ORCH_FAKE_AGENT_ENABLED: 'false',
    ORCH_MODEL_GATEWAY_ONLY: gatewayOnly,
    ORCH_SANDBOX_AGENTS_IMAGE: image,
  });
  const stub = new StubSandboxProvider();
  const running = await startTestServer(configuration, stub);
  try {
    const client = new ApiClient(running.url);
    await client.login();
    const project = await createProject({}, client);
    const path = homePath(project.id);
    const reserved = await client.json<OrchestratorHome>('POST', `${path}/open`, {});
    if (gatewayOnly === 'true') {
      const response = await client.request('POST', path, { sessionId: reserved.session?.id });
      expect(response.status).toBe(409);
      expect(await response.text()).toContain(NO_AVAILABLE_ROLE_AGENT);
      return;
    }
    const home = await client.json<OrchestratorHome>('POST', path, {
      sessionId: reserved.session?.id,
    });
    expect(home.session?.id).toBe(reserved.session?.id);
    expect(home.session?.driver).toBe('codex');
    const sessionId = home.session?.id ?? '';
    const sandboxId = home.session?.sandboxId ?? '';
    await waitForSandboxStart(client, sessionId);
    const runner = new FakeRunner(running.url, sandboxId, stub.tokenOf(sandboxId));
    try {
      await runner.connect([], CAPABILITIES);
      const command = await runner.nextCommand('session.attach');
      expect(command.driver).toBe('codex');
      const lead = new Attached(runner, sessionId, command);
      await lead.emit(ready[0]!, {
        type: 'session.ready',
        payload: { workdir: '/data/workspace', driver: 'codex', runnerVersion: 't' },
      });
      const worker = okOf(await lead.ask(creation()), 'create_worker').worker;
      expect((await detailOf(worker.sessionId, client)).driver).toBe('codex');
    } finally {
      await runner.close();
    }
  } finally {
    await running.close();
    await isolated.drop();
    await rm(configuration.blob.dir, { recursive: true, force: true });
  }
});

async function spawn(
  lead: Attached,
  overrides: Partial<CreateWorker> = {},
): Promise<OrchestratorWorker> {
  return okOf(await lead.ask(creation(overrides)), 'create_worker').worker;
}

/** A spawned worker with its own runner, ready. */
async function startWorker(
  worker: OrchestratorWorker,
  capabilities: string[] = CAPABILITIES,
): Promise<Attached> {
  return start(await detailOf(worker.sessionId), capabilities);
}

/** One request of every tool, naming `target` where a tool names a worker. */
function everyRequest(target: string): OrchestratorToolRequest[] {
  return [{ op: 'list_workers', includeArchived: false }, creation(), ...targeted(target)];
}

/** The requests that name a worker. */
function targeted(target: string): OrchestratorToolRequest[] {
  return [
    { op: 'message_worker', workerSessionId: target, text: 'Hello' },
    { op: 'stop_worker', workerSessionId: target },
    { op: 'read_worker_output', workerSessionId: target, maxChars: 1000 },
  ];
}

const userMessage = (prompt: PromptCommand): EventBody => ({
  type: 'user.message',
  payload: {
    commandId: prompt.commandId,
    text: prompt.text,
    ...(prompt.source === undefined ? {} : { source: prompt.source }),
  },
});

const turnStarted = (turnId: string, commandId?: string): EventBody => ({
  type: 'turn.started',
  payload: { turnId, ...(commandId === undefined ? {} : { commandId }) },
});

const turnCompleted = (
  turnId: string,
  stopReason: 'end_turn' | 'cancelled' | 'error' = 'end_turn',
): EventBody => ({ type: 'turn.completed', payload: { turnId, stopReason, usage: null } });

const assistant = (turnId: string, messageId: string, text: string): EventBody => ({
  type: 'assistant.delta',
  payload: { turnId, messageId, text },
});

const permissionRequested = (turnId: string, requestId: string, title = 'Run ls'): EventBody => ({
  type: 'permission.requested',
  payload: {
    turnId,
    requestId,
    toolCallId: null,
    title,
    description: null,
    options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }],
  },
});

const permissionResolved = (turnId: string, requestId: string): EventBody => ({
  type: 'permission.resolved',
  payload: { turnId, requestId, decision: 'allow', optionId: 'allow', source: 'user' },
});

async function waitForStatus(sessionId: string, status: SessionStatus, client = api) {
  await waitFor(async () => {
    const detail = await detailOf(sessionId, client);
    return detail.status === status ? true : undefined;
  }, `session ${status}`);
}

async function stopAndWait(sessionId: string): Promise<void> {
  await api.json('POST', `/api/sessions/${sessionId}/stop`);
  await waitForStatus(sessionId, 'stopped');
}

/** The sessions of a project with a role, straight from the rows. */
async function sessionIds(projectId: string, role: 'worker' | 'orchestrator'): Promise<string[]> {
  const rows = await db
    .selectFrom('sessions')
    .select('id')
    .where('project_id', '=', projectId)
    .where('role', '=', role)
    .execute();
  return rows.map((row) => row.id);
}

/** The prompt commands stored for a session, oldest first, whatever their state. */
async function promptCommands(sessionId: string): Promise<PromptCommand[]> {
  const rows = await db
    .selectFrom('runner_commands')
    .select('command')
    .where('session_id', '=', sessionId)
    .where('kind', '=', 'session.prompt')
    .orderBy('position')
    .execute();
  return rows.map((row) => row.command as PromptCommand);
}

/** The `worker_waiting` notices stored for an orchestrator session, oldest first. */
async function notices(sessionId: string): Promise<PromptSource[]> {
  const sources = (await promptCommands(sessionId)).map((command) => command.source);
  return sources.filter((source) => source?.kind === 'worker_waiting');
}

/** Waits until the waiting-worker link has checked every session that changed. */
async function settled(): Promise<void> {
  await server.app.get(WorkerWaitingService).idle();
}

async function openStream(projectId: string): Promise<ProjectSseReader> {
  const reader = new ProjectSseReader();
  await reader.open(`${server.url}/api/projects/${projectId}/stream`, api.cookieHeader);
  cleanups.push(() => reader.close());
  await waitFor(() => (reader.of('snapshot').length > 0 ? true : undefined), 'snapshot');
  return reader;
}

/** The latest state of a session a project stream reader holds, as the web app would. */
function streamed(reader: ProjectSseReader, sessionId: string): SessionSummary | undefined {
  const frames = reader
    .of<ProjectSessionFrame>('session')
    .filter((frame) => frame.session.id === sessionId);
  return (
    frames.at(-1)?.session ??
    reader.of<ProjectSnapshot>('snapshot')[0]?.sessions.find((session) => session.id === sessionId)
  );
}

describe('orchestrator home', () => {
  it('returns the suggestions and no session, and starts nothing', async () => {
    const project = await createProject();
    expect(await readHome(project.id)).toEqual({
      projectId: project.id,
      session: null,
      suggestions: DEFAULT_ORCHESTRATOR_SUGGESTIONS,
    });
    expect(await api.json('GET', `/api/sessions?projectId=${project.id}`)).toEqual([]);
  });

  it('creates the session once, with the settings of the call that creates it', async () => {
    const project = await createProject();
    const created = await ensure(project.id, {
      model: 'model-x',
      effort: 'high',
      approvalMode: 'auto',
    });
    expect(created.status).toBe(201);
    expect(created.session).toMatchObject({
      projectId: project.id,
      role: 'orchestrator',
      name: 'Orchestrator',
      title: null,
      branch: null,
      parentSessionId: null,
      repoUrl: REPO,
      driver: 'fake',
      model: 'model-x',
      effort: 'high',
      approvalMode: 'auto',
      status: 'provisioning',
      archivedAt: null,
    });

    // An existing session is returned as it is: the settings apply to a creation only.
    const existing = await ensure(project.id, { model: 'other', approvalMode: 'auto_approve' });
    expect(existing.status).toBe(200);
    expect(existing.session.id).toBe(created.session.id);
    expect(existing.session).toMatchObject({ model: 'model-x', approvalMode: 'auto' });
    expect((await readHome(project.id)).session?.id).toBe(created.session.id);

    // The conversation has its own home, outside ordinary lists and the board.
    const listed = await api.json<SessionSummary[]>('GET', `/api/sessions?projectId=${project.id}`);
    expect(listed).toEqual([]);
    const board = await api.json<{ columns: { cards: unknown[] }[] }>(
      'GET',
      `/api/projects/${project.id}/board`,
    );
    expect(board.columns.flatMap((column) => column.cards)).toEqual([]);

    // Its runner is told the role: that is what offers the agent its tools.
    const lead = await attach(created.session);
    expect(lead.command).toMatchObject({
      role: 'orchestrator',
      model: 'model-x',
      effort: 'high',
      approvalMode: 'auto',
    });
  });

  it('uses the protocol defaults for an empty body', async () => {
    const project = await createProject();
    const { status, session } = await ensure(project.id, {});
    expect(status).toBe(201);
    // A new session of a role never set starts in Auto.
    expect(session).toMatchObject({
      driver: 'fake',
      model: null,
      effort: null,
      approvalMode: 'auto',
    });
  });

  it("inherits the project's orchestrator agent for fields the home request omits", async () => {
    const project = await createProject();
    await api.json('PATCH', `/api/projects/${project.id}`, {
      settings: {
        agents: {
          orchestrator: { driver: 'fake', model: 'lead', effort: 'high', approvalMode: 'auto' },
        },
      },
    });
    const { session } = await ensure(project.id, { effort: null });
    expect(session).toMatchObject({
      driver: 'fake',
      model: 'lead',
      effort: null,
      approvalMode: 'auto',
    });
  });

  it('creates the session with the settings the project has when the request comes', async () => {
    // What the home sends when the user changed nothing: every field from the settings, read
    // at creation, so a change made after the home loaded applies.
    const project = await createProject();
    const orchestrator = { driver: 'fake', model: 'lead', effort: 'high', approvalMode: 'auto' };
    await api.json('PATCH', `/api/projects/${project.id}`, {
      settings: { agents: { orchestrator: { ...orchestrator, approvalMode: 'auto_approve' } } },
    });
    await api.json('PATCH', `/api/projects/${project.id}`, {
      settings: { agents: { orchestrator } },
    });
    const { status, session } = await ensure(project.id, {});
    expect(status).toBe(201);
    expect(session).toMatchObject(orchestrator);
    const { events } = await api.json<{ events: { type: string; payload: unknown }[] }>(
      'GET',
      `/api/sessions/${session.id}/events?limit=10`,
    );
    const created = events[0];
    expect(created?.type).toBe('session.created');
    expect(created?.payload).toMatchObject({ model: 'lead', effort: 'high', approvalMode: 'auto' });
  });

  it('creates one session for requests that arrive at once', async () => {
    const project = await createProject();
    const responses = await Promise.all(
      Array.from({ length: 8 }, () => api.request('POST', homePath(project.id), {})),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([
      200, 200, 200, 200, 200, 200, 200, 201,
    ]);
    const homes = await Promise.all(
      responses.map(async (response) => OrchestratorHomeSchema.parse(await response.json())),
    );
    expect(new Set(homes.map((home) => home.session?.id)).size).toBe(1);
    expect(await sessionIds(project.id, 'orchestrator')).toHaveLength(1);
  });

  it('reserves one dormant conversation on first open, independently for each owner', async () => {
    const project = await createProject();
    const openPath = `${homePath(project.id)}/open`;
    const opens = await Promise.all(
      Array.from({ length: 8 }, () => api.json('POST', openPath, {})),
    );
    const reservations = opens.map((result) => OrchestratorHomeSchema.parse(result).session);
    const first = reservations[0];
    expect(first).toMatchObject({ status: 'stopped', sandboxId: null, lastSeq: 0 });
    expect(new Set(reservations.map((session) => session?.id)).size).toBe(1);
    expect(await sessionIds(project.id, 'orchestrator')).toEqual([first?.id]);
    const theirs = OrchestratorHomeSchema.parse(await other.json('POST', openPath, {}));
    expect(theirs.session?.id).not.toBe(first?.id);
    expect(await sessionIds(project.id, 'orchestrator')).toEqual(
      expect.arrayContaining([first?.id, theirs.session?.id]),
    );

    const started = await ensure(project.id, { model: 'chosen-at-first-prompt' });
    expect(started.status).toBe(200);
    expect(started.session).toMatchObject({ id: first?.id, model: 'chosen-at-first-prompt' });
    expect(started.session.sandboxId).not.toBeNull();
  });

  it('starts with the agent options the home chose, on a new conversation and on a reserved one', async () => {
    const agentOptions = { fastMode: true, ultracode: true, autoCompactWindow: '500k' as const };
    // No conversation yet: the call creates it with the options.
    const created = await ensure((await createProject()).id, {
      model: 'fake-reasoning',
      agentOptions,
    });
    expect(created.status).toBe(201);
    expect(created.session).toMatchObject({ model: 'fake-reasoning', agentOptions });
    // A runner that takes agent options gets them in its first configuration.
    const withOptions = [...CAPABILITIES, 'agent_options'];
    expect((await attach(created.session, withOptions)).command).toMatchObject({
      role: 'orchestrator',
      model: 'fake-reasoning',
      agentOptions,
    });

    // Opening the home reserved a dormant conversation: the first prompt
    // starts that one, with the options chosen meanwhile.
    const project = await createProject();
    await api.json('POST', `${homePath(project.id)}/open`, {});
    const started = await ensure(project.id, { model: 'fake-reasoning', agentOptions });
    expect(started.status).toBe(200);
    expect(started.session).toMatchObject({ model: 'fake-reasoning', agentOptions });
    const lead = await attach(started.session, withOptions);
    expect(lead.command).toMatchObject({ model: 'fake-reasoning', agentOptions });
    const history = await api.json<EventsPage>('GET', `/api/sessions/${started.session.id}/events`);
    expect(history.events[0]).toMatchObject({
      type: 'session.created',
      payload: { model: 'fake-reasoning', agentOptions },
    });

    // An existing conversation keeps its options, like its other settings:
    // a later call with other options, or without the field, changes nothing.
    const again = await ensure(project.id, { agentOptions: { fastMode: true } });
    expect(again.session.agentOptions).toEqual(agentOptions);
    expect((await ensure(project.id, {})).session.agentOptions).toEqual(agentOptions);

    // Stopped, then started again by a call without the field: the same
    // conversation, restarted with the options it had.
    await lead.emit({
      type: 'session.ready',
      payload: { workdir: '/w', runnerVersion: 'test', driver: 'fake' },
    });
    await api.json('POST', `/api/sessions/${started.session.id}/stop`);
    await lead.runner.nextCommand('session.detach');
    await lead.emit({ type: 'session.detached', payload: { reason: 'stop_requested' } });
    await waitForStatus(started.session.id, 'stopped');
    const restarted = await ensure(project.id, { sessionId: started.session.id });
    expect(restarted.session).toMatchObject({
      id: started.session.id,
      status: 'provisioning',
      model: 'fake-reasoning',
      agentOptions,
    });
    expect((await attach(restarted.session, withOptions)).command).toMatchObject({
      model: 'fake-reasoning',
      agentOptions,
    });
  });

  it('archives the confirmed conversation and keeps its history and workers', async () => {
    const { project, lead } = await startOrchestrator();
    const first = await detailOf(lead.sessionId);
    const child = await createSession({ projectId: project.id, parentSessionId: first.id });
    const path = `${homePath(project.id)}/clear`;
    const historyPath = `/api/sessions/${first.id}/events?limit=100`;
    const history = await api.json<EventsPage>('GET', historyPath);

    const duplicate = await api.request('POST', '/api/sessions', {
      name: 'lead',
      projectId: project.id,
      role: 'orchestrator',
    });
    expect(duplicate.status).toBe(409);
    expect(
      (await api.request('PATCH', `/api/sessions/${first.id}`, { archived: true })).status,
    ).toBe(409);
    expect((await other.request('POST', path, { sessionId: first.id })).status).toBe(409);
    expect((await api.request('POST', path, { sessionId: child.id })).status).toBe(409);

    const replacements = await Promise.all(
      Array.from(
        { length: 4 },
        async () =>
          OrchestratorHomeSchema.parse(await api.json('POST', path, { sessionId: first.id }))
            .session,
      ),
    );
    const replacement = replacements[0];
    expect(replacement).toMatchObject({ status: 'stopped', sandboxId: null, lastSeq: 0 });
    expect(replacement?.id).not.toBe(first.id);
    expect(new Set(replacements.map((session) => session?.id)).size).toBe(1);
    expect((await readHome(project.id)).session?.id).toBe(replacement?.id);
    expect((await detailOf(first.id)).archivedAt).not.toBeNull();
    expect((await detailOf(child.id)).parentSessionId).toBe(first.id);
    expect(
      (await api.json<EventsPage>('GET', historyPath)).events.slice(0, history.events.length),
    ).toEqual(history.events);
    expect((await api.request('POST', homePath(project.id), { sessionId: first.id })).status).toBe(
      409,
    );
    expect(
      (await api.request('PATCH', `/api/sessions/${first.id}`, { archived: false })).status,
    ).toBe(409);
    expect((await api.request('DELETE', `/api/sessions/${first.id}`)).status).toBe(409);
    expect(await api.json('GET', `/api/sessions?projectId=${project.id}&archived=true`)).toEqual(
      [],
    );
    const archivePath = `${homePath(project.id)}/archive`;
    expect(await api.json('GET', archivePath)).toEqual([
      { sessionId: first.id, archivedAt: (await detailOf(first.id)).archivedAt },
    ]);
    expect(await other.json('GET', archivePath)).toMatchObject([]);
    const all = await api.json<SessionSummary[]>('GET', '/api/sessions');
    expect(all.some((session) => session.id === first.id || session.id === replacement?.id)).toBe(
      false,
    );
    await lead.runner.nextCommand('session.detach');
    await lead.emit({ type: 'session.detached', payload: { reason: 'stop_requested' } });
    await waitForStatus(first.id, 'stopped');
    await waitFor(
      () =>
        provider.removed.some(
          ({ sandboxId, removeVolume }) => sandboxId === first.sandboxId && removeVolume,
        ) || undefined,
      'cleared workspace removed',
    );
    expect((await detailOf(child.id)).status).toBe('provisioning');
    expect(
      provider.removed.some(
        ({ sandboxId, removeVolume }) => sandboxId === child.sandboxId && removeVolume,
      ),
    ).toBe(false);

    // Sessions outside a project are not concerned.
    await createSession({ name: 'lead', role: 'orchestrator' });
    await createSession({ name: 'lead', role: 'orchestrator' });
  });

  it('restarts the same conversation with an unbroken history and fresh sandbox', async () => {
    const project = await createProject();
    const first = (await ensure(project.id, { model: 'kept' })).session;
    const original = await start(first);
    const prompt = await api.json<{ commandId: string }>(
      'POST',
      `/api/sessions/${first.id}/prompts`,
      { text: 'Keep my work' },
    );
    const firstCommand = await original.nextPrompt();
    expect(firstCommand.commandId).toBe(prompt.commandId);
    await original.emit(userMessage(firstCommand), turnStarted('original', prompt.commandId));
    const chunk = 'remember ';
    const chunks: EventBody[] = Array.from({ length: 160 }, () => ({
      type: 'assistant.delta',
      payload: { turnId: 'original', messageId: 'm', text: chunk },
    }));
    for (let offset = 0; offset < chunks.length; offset += 32) {
      await original.emit(...chunks.slice(offset, offset + 32));
    }
    await original.emit({
      type: 'turn.completed',
      payload: { turnId: 'original', stopReason: 'end_turn', usage: null },
    });
    await api.json('POST', `/api/sessions/${first.id}/stop`);
    await original.runner.nextCommand('session.detach');
    await original.emit({ type: 'session.detached', payload: { reason: 'stop_requested' } });
    await waitForStatus(first.id, 'stopped');
    expect((await readHome(project.id)).session).toMatchObject({ id: first.id, status: 'stopped' });
    const historyPath = `/api/sessions/${first.id}/events?limit=1000`;
    const before = (await api.json<EventsPage>('GET', historyPath)).events;
    expect(before.at(-1)?.type).toBe('session.stopped');

    const starts = await Promise.all([
      ensure(project.id, { sessionId: first.id, model: 'ignored' }),
      ensure(project.id, { sessionId: first.id }),
    ]);
    const [second] = starts;
    expect(second.status).toBe(200);
    expect(second.session).toMatchObject({ id: first.id, status: 'provisioning', model: 'kept' });
    expect(second.session.sandboxId).not.toBe(first.sandboxId);
    expect(starts[1].session.sandboxId).toBe(second.session.sandboxId);
    expect(await sessionIds(project.id, 'orchestrator')).toEqual([first.id]);
    const after = (await api.json<EventsPage>('GET', historyPath)).events;
    expect(after.slice(0, -1)).toEqual(before);
    expect(after.at(-1)).toMatchObject({
      type: 'session.restarted',
      seq: before.length + 1,
      payload: { sandboxId: second.session.sandboxId },
    });
    const attached = await start(second.session);
    expect(attached.command.nextSeq).toBe(before.length + 2);
    expect(attached.command.conversationContext).toBe(
      JSON.stringify([
        { role: 'user', text: 'Keep my work' },
        { role: 'assistant', text: chunk.repeat(chunks.length) },
      ]),
    );
    expect((await detailOf(first.id)).status).toBe('ready');
    await api.json('POST', `/api/sessions/${first.id}/prompts`, { text: 'Continue' });
    expect(await attached.runner.nextCommand('session.prompt')).toMatchObject({ text: 'Continue' });
  });

  it('retires the previous workspace after restarting a stopped conversation', async () => {
    const project = await createProject();
    const first = (await ensure(project.id)).session;
    const sandboxId = first.sandboxId;
    if (sandboxId === null) throw new Error('Missing first sandbox');
    await waitForSandboxStart(api, first.id);
    await stopAndWait(first.id);
    expect(
      provider.removed.some((removal) => removal.sandboxId === sandboxId && removal.removeVolume),
    ).toBe(false);

    const remove = provider.remove.bind(provider);
    let attempts = 0;
    const spy = vi.spyOn(provider, 'remove').mockImplementation(async (id, options) => {
      if (id === sandboxId && options.removeVolume && ++attempts === 1) {
        throw new Error('Temporary workspace removal failure');
      }
      await remove(id, options);
    });
    try {
      const restarted = (await ensure(project.id, { sessionId: first.id })).session;
      await waitFor(async () => {
        const row = await db
          .selectFrom('sandboxes')
          .select('id')
          .where('id', '=', sandboxId)
          .executeTakeFirst();
        return row === undefined ? true : undefined;
      }, 'replaced sandbox retired');
      expect(provider.removed).toContainEqual({ sandboxId, removeVolume: true });
      expect(restarted.id).toBe(first.id);
      expect(restarted.sandboxId).not.toBe(sandboxId);
      expect(attempts).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('answers 404 for a missing project and refuses bad requests', async () => {
    const project = await createProject();
    const path = homePath(project.id);
    expect((await api.request('GET', homePath(randomUUID()))).status).toBe(404);
    expect((await api.request('POST', homePath(randomUUID()), {})).status).toBe(404);
    expect((await api.request('GET', homePath('not-a-uuid'))).status).toBe(400);
    expect((await api.request('POST', path, { driver: 'nope' })).status).toBe(400);
    expect((await api.request('POST', path, { approvalMode: 'always' })).status).toBe(400);
    expect((await new ApiClient(server.url).request('GET', path)).status).toBe(401);
    const noJson = await fetch(`${server.url}${path}`, {
      method: 'POST',
      headers: { cookie: api.cookieHeader },
    });
    expect(noJson.status).toBe(415);
    const crossSite = await api.request('POST', path, {}, { origin: 'https://evil.example' });
    expect(crossSite.status).toBe(403);
    // A driver the server cannot start, and an archived project: nothing is created.
    expect((await api.request('POST', path, { driver: 'claude-code' })).status).toBe(409);
    await api.json('PATCH', `/api/projects/${project.id}`, { archived: true });
    expect((await readHome(project.id)).session).toBeNull();
    expect((await api.request('POST', path, {})).status).toBe(409);
    expect(await sessionIds(project.id, 'orchestrator')).toEqual([]);
  });
});

describe('orchestrator tools', () => {
  it('lists the workers of the project and of the owner, newest first', async () => {
    const { project, lead } = await startOrchestrator();
    const older = await createSession({
      name: 'older',
      projectId: project.id,
      title: 'Older task',
    });
    const spawned = await spawn(lead, { title: 'Spawned task' });
    const archived = await createSession({ name: 'archived', projectId: project.id });
    await api.json('PATCH', `/api/sessions/${archived.id}`, { archived: true });
    // Not workers of this project: none of them is listed.
    await createSession({ name: 'review', projectId: project.id, role: 'reviewer' });
    await createSession({ name: 'chat' });
    await createSession({ name: 'elsewhere', projectId: (await createProject()).id });

    const listed = okOf(
      await lead.ask({ op: 'list_workers', includeArchived: false }),
      'list_workers',
    );
    expect(listed.truncated).toBe(false);
    expect(listed.workers.map((worker) => worker.sessionId)).toEqual([spawned.sessionId, older.id]);
    expect(listed.workers[0]).toMatchObject({
      title: 'Spawned task',
      driver: 'fake',
      status: 'provisioning',
      activity: 'starting',
      pullRequest: null,
      spawnedByCaller: true,
      archived: false,
    });
    expect(listed.workers[1]).toMatchObject({
      name: 'older',
      title: 'Older task',
      branch: 'orch/older/root',
      spawnedByCaller: false,
    });
    // What the agent needs to follow a worker, and nothing about the
    // sandbox, the repository's address or the owner.
    expect(Object.keys(listed.workers[0] ?? {}).sort()).toEqual(
      Object.keys(OrchestratorWorkerSchema.shape)
        .filter((key) => key !== 'latestWorkerReport')
        .sort(),
    );

    const all = okOf(await lead.ask({ op: 'list_workers', includeArchived: true }), 'list_workers');
    expect(all.workers.map((worker) => worker.sessionId)).toEqual([
      archived.id,
      spawned.sessionId,
      older.id,
    ]);
    expect(all.workers[0]?.archived).toBe(true);
  });

  it('only shares the orchestrator sandbox after the project opts in', async () => {
    const { project, lead } = await startOrchestrator({}, [...CAPABILITIES, 'sandbox.shared']);
    const dedicated = await spawn(lead);
    expect((await detailOf(dedicated.sessionId)).sandboxId).not.toBe(lead.runner.sandboxId);
    await api.json('PATCH', `/api/projects/${project.id}`, {
      settings: { shareOrchestratorSandbox: true },
      visibility: 'public',
    });
    const shared = await spawn(lead);
    expect((await detailOf(shared.sessionId)).sandboxId).toBe(lead.runner.sandboxId);
    expect(await lead.runner.nextCommand('session.attach')).toMatchObject({
      sessionId: shared.sessionId,
      sharedWorkspace: true,
    });
    expect(await lead.nextPrompt()).toMatchObject({ sessionId: shared.sessionId });
    const viewer = await other.json<{ id: string }>('GET', '/api/auth/me');
    const membership = { organization_id: project.organizationId!, user_id: viewer.id };
    const previous = await db
      .selectFrom('organization_members')
      .select('role')
      .where((eb) => eb.and(membership))
      .executeTakeFirst();
    await db
      .insertInto('organization_members')
      .values({ ...membership, role: 'member' })
      .onConflict((conflict) =>
        conflict.columns(['organization_id', 'user_id']).doUpdateSet({ role: 'member' }),
      )
      .execute();
    try {
      const detail = await other.json<SessionDetail>('GET', `/api/sessions/${shared.sessionId}`);
      expect(detail.sandboxSharing?.sessions.map(({ id }) => id)).toEqual([shared.sessionId]);
      const refused = await other.request('POST', '/api/sessions', {
        name: 'other member',
        projectId: project.id,
        shareSandboxWithSessionId: shared.sessionId,
      });
      expect(refused.status).toBe(404);
    } finally {
      if (previous === undefined) {
        await db
          .deleteFrom('organization_members')
          .where((eb) => eb.and(membership))
          .execute();
      } else {
        await db
          .updateTable('organization_members')
          .set({ role: previous.role })
          .where((eb) => eb.and(membership))
          .execute();
      }
    }
  });

  it('creates a worker as "+ Task" does, with the orchestrator as its parent', async () => {
    const { project, lead } = await startOrchestrator({ approvalMode: 'auto' });
    const stream = await openStream(project.id);
    const elsewhere = await createProject();
    const result = await lead.ask({
      ...creation({
        title: 'OSINT easy: the elf run (elf-run)',
        name: 'elf-run',
        prompt: '  Build the challenge.  ',
        model: 'model-x',
        effort: 'high',
      }),
      // A request names no project, no owner and no role: such fields are dropped.
      ...({ projectId: elsewhere.id, ownerId: randomUUID(), role: 'orchestrator' } as object),
    });
    const worker = okOf(result, 'create_worker').worker;
    expect(worker).toMatchObject({
      name: 'elf-run',
      title: 'OSINT easy: the elf run (elf-run)',
      driver: 'fake',
      model: 'model-x',
      effort: 'high',
      approvalMode: 'auto',
      status: 'provisioning',
      activity: 'starting',
      branch: 'orch/elf-run/root',
      pullRequest: null,
      spawnedByCaller: true,
      archived: false,
    });
    const detail = await detailOf(worker.sessionId);
    expect(detail).toMatchObject({
      projectId: project.id,
      role: 'worker',
      parentSessionId: lead.sessionId,
      repoUrl: REPO,
    });
    expect(await sessionIds(elsewhere.id, 'worker')).toEqual([]);

    // The project stream carries the worker with its parent: what a row of
    // "Spawned N agents" resolves its state from.
    await waitFor(
      () =>
        streamed(stream, worker.sessionId)?.parentSessionId === lead.sessionId ? true : undefined,
      'the spawned worker on the project stream',
    );

    // Its runner is attached as for any session, then gets the first prompt,
    // marked as the orchestrator's.
    const attached = await attach(detail);
    expect(attached.command).toMatchObject({
      role: 'worker',
      model: 'model-x',
      effort: 'high',
      approvalMode: 'auto',
    });
    expect(await attached.nextPrompt()).toMatchObject({
      sessionId: worker.sessionId,
      text: 'Build the challenge.',
      source: { kind: 'orchestrator', sessionId: lead.sessionId },
    });
    const events = await api.json<EventsPage>('GET', `/api/sessions/${worker.sessionId}/events`);
    expect(events.events[0]).toMatchObject({
      type: 'session.created',
      payload: { name: 'elf-run', model: 'model-x', effort: 'high', approvalMode: 'auto' },
    });

    // Without a name, it comes from the title; the branch stays unique in the project.
    const named = await spawn(lead, { title: 'Fix login (v2)' });
    expect(named).toMatchObject({ name: 'Fix login (v2)', branch: 'orch/fix-login-v2/root' });
    expect((await spawn(lead, { title: 'Fix login (v2)' })).branch).toBe(
      'orch/fix-login-v2-2/root',
    );
    const long = await spawn(lead, { title: 'x'.repeat(200) });
    expect(long.name).toBe('x'.repeat(100));
    expect(long.title).toBe('x'.repeat(200));
  });

  it('never gives a worker more freedom than the orchestrator session has', async () => {
    const { project, lead } = await startOrchestrator({ approvalMode: 'auto' });
    await api.json('PATCH', `/api/projects/${project.id}`, {
      settings: {
        agents: {
          worker: { driver: 'fake', model: 'worker', effort: 'high', approvalMode: 'auto_approve' },
        },
        workerAutomation: { autoReview: true },
      },
    });
    const inherited = await spawn(lead, { approvalMode: 'auto_approve' });
    expect(inherited).toMatchObject({ model: 'worker', effort: 'high', approvalMode: 'auto' });
    expect((await detailOf(inherited.sessionId)).automation.autoReview).toBe(true);
    expect((await spawn(lead, { approvalMode: 'approve_for_me' })).approvalMode).toBe(
      'approve_for_me',
    );
    expect((await spawn(lead, { approvalMode: null })).approvalMode).toBe('auto');
    // The session's own mode at that moment: after a change its runner applied.
    await lead.emit({
      type: 'session.configured',
      payload: {
        commandId: randomUUID(),
        model: null,
        effort: null,
        approvalMode: 'approve_for_me',
      },
    });
    const capped = await spawn(lead, { approvalMode: 'auto' });
    expect(capped.approvalMode).toBe('approve_for_me');
    expect((await detailOf(capped.sessionId)).approvalMode).toBe('approve_for_me');
    // Without a requested mode, the worker role's stored Never ask is capped
    // by the Ask me orchestrator too.
    const unasked = await spawn(lead, { approvalMode: null });
    expect((await detailOf(unasked.sessionId)).approvalMode).toBe('approve_for_me');
  });

  it('answers driver_unavailable for a driver the server cannot start', async () => {
    const { project, lead } = await startOrchestrator();
    const result = await lead.ask(creation({ driver: 'claude-code' }));
    expect(result).toMatchObject({ status: 'error', error: { code: 'driver_unavailable' } });
    expect(await sessionIds(project.id, 'worker')).toEqual([]);
  });

  it('explains an exhausted monthly budget when creating or messaging a worker', async () => {
    const { project, lead } = await startOrchestrator();
    const worker = await spawn(lead);
    const clear = await exhaustProjectBudget(api, db, project.id);
    try {
      const create = await lead.ask(creation());
      const message = await lead.ask({
        op: 'message_worker',
        workerSessionId: worker.sessionId,
        text: 'Follow up on the task.',
      });
      const refusal = {
        status: 'error',
        error: {
          code: 'limit_reached',
          message: expect.stringMatching(
            /^The project ".+" monthly token limit \([\d,]+\) has been reached\. It resets at \d{4}-\d\d-01 00:00 UTC\.$/,
          ) as string,
        },
      };
      expect({ create, message }).toEqual({ create: refusal, message: refusal });
      expect(await sessionIds(project.id, 'worker')).toEqual([worker.sessionId]);
      expect(await promptCommands(worker.sessionId)).toHaveLength(1);
    } finally {
      await clear();
    }
  });

  it('explains an organization sandbox quota when creating a worker', async () => {
    const { project, lead } = await startOrchestrator();
    // Settings › Sandboxes › Running at once, where the organization's quota moved.
    await api.json('PUT', SANDBOX_SETTINGS_ROUTE, { 'sandboxes.runningTotal': 1 });
    try {
      expect(await lead.ask(creation())).toEqual({
        status: 'error',
        error: {
          code: 'limit_reached',
          message:
            'Limit reached: 1 sandbox running at once, set on Settings › Sandboxes › Running at once. Stop a session to free capacity.',
        },
      });
      expect(await sessionIds(project.id, 'worker')).toEqual([]);
    } finally {
      await api.json('PUT', SANDBOX_SETTINGS_ROUTE, { 'sandboxes.runningTotal': null });
    }
  });

  it('refuses a worker whose image last announced no orchestrator prompt support', async () => {
    const { project, lead } = await startOrchestrator();
    const active = await server.app.get(SandboxesService).countActive();
    const image = config.sandbox.image;
    const old = `old-orchestrator-runner-${randomUUID().slice(0, 8)}`;
    await db
      .insertInto('runner_image_capabilities')
      .values({ image: old, capabilities: ['orchestrator.tools'] })
      .execute();
    config.sandbox.image = old;
    try {
      const result = await lead.ask(creation());
      expect(codeOf(result)).toBe('unsupported');
      expect(result.status === 'error' ? result.error.message : '').toContain(old);
      expect(await sessionIds(project.id, 'worker')).toEqual([]);
      expect(await server.app.get(SandboxesService).countActive()).toBe(active);
    } finally {
      config.sandbox.image = image;
    }
  });

  it('starts a worker on an image no runner has announced yet (start once and learn)', async () => {
    const { project, lead } = await startOrchestrator();
    const image = config.sandbox.image;
    config.sandbox.image = `new-orchestrator-runner-${randomUUID().slice(0, 8)}`;
    try {
      const worker = okOf(await lead.ask(creation()), 'create_worker').worker;
      expect(await sessionIds(project.id, 'worker')).toEqual([worker.sessionId]);
    } finally {
      config.sandbox.image = image;
    }
  });

  it('keeps an image supported when an older container of its rebuilt tag reconnects', async () => {
    const { lead } = await startOrchestrator();
    const image = config.sandbox.image;
    const tag = `rebuilt-runner-${randomUUID().slice(0, 8)}`;
    const sandboxes = server.app.get(SandboxesService);
    const sandboxId = lead.runner.sandboxId;
    const { generation } = await db
      .selectFrom('sandboxes')
      .select('generation')
      .where('id', '=', sandboxId)
      .executeTakeFirstOrThrow();
    await sql`update sandboxes set image = ${tag} where id = ${sandboxId}`.execute(db);
    // The old build announces no support; the rebuilt one does; then a
    // container of the old build reconnects.
    for (const announced of [['orchestrator.tools'], CAPABILITIES, ['orchestrator.tools']]) {
      expect(
        await sandboxes.runnerConnected({ sandboxId, generation }, announced, randomUUID()),
      ).toBe(true);
    }
    const row = await db
      .selectFrom('runner_image_capabilities')
      .select('capabilities')
      .where('image', '=', tag)
      .executeTakeFirstOrThrow();
    expect(row.capabilities).toContain('orchestrator.prompts');
    // A worker on that tag is not refused before it starts.
    const other = await startOrchestrator();
    config.sandbox.image = tag;
    try {
      expect(codeOf(await other.lead.ask(creation()))).toBe('ok');
    } finally {
      config.sandbox.image = image;
    }
  });

  it('remembers what the runner of a configured image announced, never of a project image', async () => {
    const { lead } = await startOrchestrator();
    const announced = () =>
      db
        .selectFrom('runner_image_capabilities')
        .select(['image', 'capabilities'])
        .where('image', 'in', ['learned-runner', 'project-runner'])
        .execute();
    expect(
      await db
        .selectFrom('runner_image_capabilities')
        .select('capabilities')
        .where('image', '=', config.sandbox.image)
        .executeTakeFirstOrThrow(),
    ).toEqual({ capabilities: expect.arrayContaining(CAPABILITIES) as unknown });
    const sandboxId = lead.runner.sandboxId;
    const { generation } = await db
      .selectFrom('sandboxes')
      .select('generation')
      .where('id', '=', sandboxId)
      .executeTakeFirstOrThrow();
    const sandboxes = server.app.get(SandboxesService);
    await sql`update sandboxes set image = 'project-runner',
      image_source = '{"kind":"image","reference":"registry.example.com/team/runner:1"}'::jsonb
      where id = ${sandboxId}`.execute(db);
    expect(
      await sandboxes.runnerConnected(
        { sandboxId, generation },
        ['session.configure'],
        randomUUID(),
      ),
    ).toBe(true);
    expect(await announced()).toEqual([]);
    await sql`update sandboxes set image = 'learned-runner', image_source = null
      where id = ${sandboxId}`.execute(db);
    expect(
      await sandboxes.runnerConnected(
        { sandboxId, generation },
        ['session.configure'],
        randomUUID(),
      ),
    ).toBe(true);
    expect(
      await sandboxes.runnerConnected({ sandboxId, generation }, CAPABILITIES, randomUUID()),
    ).toBe(true);
    // Announcements are merged.
    expect(await announced()).toEqual([
      { image: 'learned-runner', capabilities: [...CAPABILITIES].sort() },
    ]);
  });

  it.each(['missing capability', 'rejected prompt'])(
    'fails a worker just once when its first prompt cannot start (%s)',
    async (failure) => {
      const { project, lead } = await startOrchestrator();
      const stream = await openStream(project.id);
      const active = await server.app.get(SandboxesService).countActive();
      const request = creation({ title: 'Initial prompt fails' });
      const requestId = randomUUID();
      const answer = await lead.ask(request, requestId);
      const { worker } = okOf(answer, 'create_worker');
      const workerDetail = await detailOf(worker.sessionId);
      const first = (await promptCommands(worker.sessionId))[0]!;
      const attached = await attach(
        workerDetail,
        failure === 'missing capability' ? ['prompt.source'] : CAPABILITIES,
      );
      const reject = () => {
        attached.runner.send({
          type: 'command.reject',
          commandId: first.commandId,
          message: 'Cannot queue the initial prompt',
        });
      };
      if (failure === 'rejected prompt') {
        await waitFor(
          () =>
            attached.runner.received.find(
              (message) =>
                message.type === 'command' && message.command.commandId === first.commandId,
            ),
          'initial prompt delivery',
        );
        reject();
        reject();
      }

      await waitForStatus(worker.sessionId, 'failed');
      await waitFor(
        () => (streamed(stream, worker.sessionId)?.status === 'failed' ? true : undefined),
        'failed worker on the project stream',
      );
      expect(await server.app.get(SandboxesService).countActive()).toBe(active);
      const rejected = await db
        .selectFrom('runner_commands')
        .select(['status', 'error'])
        .where('id', '=', first.commandId)
        .executeTakeFirstOrThrow();
      expect(rejected.status).toBe('rejected');
      expect(rejected.error).toMatch(/initial prompt failed/i);
      const notice = await lead.nextPrompt();
      expect(notice.text).toMatch(/Initial prompt fails.*initial prompt failed/i);
      expect(notice.source).toMatchObject({
        kind: 'worker_waiting',
        sessionId: worker.sessionId,
        reason: 'failed',
      });
      const reconnect = new FakeRunner(
        server.url,
        attached.runner.sandboxId,
        provider.tokenOf(attached.runner.sandboxId),
      );
      await expect(reconnect.connect([], CAPABILITIES)).rejects.toThrow('HTTP 401');
      expect(await lead.ask(request, requestId)).toEqual(answer);
      const listed = okOf(
        await lead.ask({ op: 'list_workers', includeArchived: false }),
        'list_workers',
      );
      expect(listed.workers).toEqual([
        expect.objectContaining({ sessionId: worker.sessionId, status: 'failed' }),
      ]);
      const page = await api.json<EventsPage>('GET', `/api/sessions/${worker.sessionId}/events`);
      const failures = page.events.filter((event) => event.type === 'session.failed');
      expect(failures.map((failure) => failure.payload.reason)).toEqual(['protocol_error']);
      await settled();
      expect(await notices(lead.sessionId)).toHaveLength(1);
    },
  );

  it('returns worker_closed when the worker is continuing in a new session', async () => {
    const { lead } = await startOrchestrator();
    const worker = await spawn(lead);
    const attached = await startWorker(worker);
    const initial = await attached.nextPrompt();
    await attached.emit(
      userMessage(initial),
      turnStarted('initial-worker-turn', initial.commandId),
      turnCompleted('initial-worker-turn'),
    );
    await startHandoffContinuation(api, attached.runner, worker.sessionId, attached.lastSeq + 1);

    expect(
      codeOf(
        await lead.ask({
          op: 'message_worker',
          workerSessionId: worker.sessionId,
          text: 'Follow up on the tests.',
        }),
      ),
    ).toBe('worker_closed');
  });

  it('queues concurrent orchestrator prompts for the same worker', async () => {
    const { lead } = await startOrchestrator();
    const worker = await spawn(lead);
    const attached = await startWorker(worker);
    await attached.nextPrompt();

    const commands = server.app.get(CommandsService);
    const enqueue = commands.enqueue.bind(commands);
    let release = (): void => undefined;
    const bothAtEnqueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requests = 0;
    const spy = vi
      .spyOn(commands, 'enqueue')
      .mockImplementation(async (tx, sandboxId, body, seq) => {
        if (body.kind === 'session.prompt' && body.sessionId === worker.sessionId) {
          // Both message_worker transactions already hold a share lock on the worker.
          requests += 1;
          if (requests === 2) release();
          await bothAtEnqueue;
        }
        return enqueue(tx, sandboxId, body, seq);
      });
    try {
      const prompts = ['Check the branch.', 'Run the tests.'];
      const results = await Promise.all(
        prompts.map((text) =>
          lead.ask({ op: 'message_worker', workerSessionId: worker.sessionId, text }),
        ),
      );
      expect(results.map(codeOf)).toEqual(['ok', 'ok']);
      const queued = [(await attached.nextPrompt()).text, (await attached.nextPrompt()).text];
      expect(queued.sort()).toEqual(prompts);
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it('sends a worker a prompt marked as the orchestrator’s', async () => {
    const { lead } = await startOrchestrator();
    const worker = await spawn(lead);
    const attached = await startWorker(worker);
    const first = await attached.nextPrompt();
    const sent = okOf(
      await lead.ask({
        op: 'message_worker',
        workerSessionId: worker.sessionId,
        text: ' Limit the flag to 3 tries. ',
      }),
      'message_worker',
    );
    expect(sent.worker).toMatchObject({
      sessionId: worker.sessionId,
      status: 'ready',
      activity: 'idle',
    });
    const command = await attached.nextPrompt();
    expect(command).toMatchObject({
      commandId: sent.commandId,
      text: 'Limit the flag to 3 tries.',
      source: { kind: 'orchestrator', sessionId: lead.sessionId },
    });

    // The worker's runner writes both messages in the worker's log, numbered
    // by that runner: the timeline shows the orchestrator as their author.
    await attached.emit(
      userMessage(first),
      turnStarted('t1', first.commandId),
      assistant('t1', 'm1', 'On it.'),
      turnCompleted('t1'),
      userMessage(command),
    );
    const { events } = await api.json<EventsPage>(
      'GET',
      `/api/sessions/${worker.sessionId}/events`,
    );
    const messages = events.flatMap((event) => (event.type === 'user.message' ? [event] : []));
    expect(messages.map((event) => event.payload.source)).toEqual([
      { kind: 'orchestrator', sessionId: lead.sessionId },
      { kind: 'orchestrator', sessionId: lead.sessionId },
    ]);
    expect(messages.map((event) => event.seq)).toEqual([4, 8]);
  });

  it('refuses a message a worker cannot take', async () => {
    const { lead, project } = await startOrchestrator();
    const message = (worker: OrchestratorWorker): OrchestratorToolRequest => ({
      op: 'message_worker',
      workerSessionId: worker.sessionId,
      text: 'Hello',
    });

    // A runner that connected without `orchestrator.prompts` cannot record it.
    const legacy = await createSession({ projectId: project.id });
    await start(legacy, ['prompt.source']);
    await currentRunnerAnnounces();
    expect(
      codeOf(await lead.ask({ op: 'message_worker', workerSessionId: legacy.id, text: 'Hello' })),
    ).toBe('unsupported');
    expect(await promptCommands(legacy.id)).toHaveLength(0);

    // A runner that never connected has announced nothing: the message is
    // queued like the first prompt. When the initial prompt is rejected at
    // delivery, ending the worker also settles the queued message.
    const cold = await spawn(lead);
    const queued = okOf(await lead.ask(message(cold)), 'message_worker');
    const coldRunner = await attach(await detailOf(cold.sessionId), []);
    await waitFor(async () => {
      const rows = await db
        .selectFrom('runner_commands')
        .select(['id', 'status'])
        .where('session_id', '=', cold.sessionId)
        .where('kind', '=', 'session.prompt')
        .execute();
      const rejected = rows.filter((row) => row.status === 'rejected').map((row) => row.id);
      return rejected.length === 2 && rejected.includes(queued.commandId) ? true : undefined;
    }, 'both prompts rejected at delivery');
    expect(
      coldRunner.runner.received.some(
        (m) => m.type === 'command' && m.command.kind === 'session.prompt',
      ),
    ).toBe(false);
    await currentRunnerAnnounces();

    // A worker that is stopping or ended takes no message.
    const closing = await spawn(lead);
    await api.json('POST', `/api/sessions/${closing.sessionId}/stop`);
    expect(codeOf(await lead.ask(message(closing)))).toBe('worker_closed');
    await waitForStatus(closing.sessionId, 'stopped');
    expect(codeOf(await lead.ask(message(closing)))).toBe('worker_closed');
    expect(await promptCommands(closing.sessionId)).toHaveLength(1);
  });

  it('stops a worker as the user does; stopping it again is not an error', async () => {
    const { lead } = await startOrchestrator();
    const worker = await spawn(lead);
    const attached = await startWorker(worker);
    const stop: OrchestratorToolRequest = { op: 'stop_worker', workerSessionId: worker.sessionId };
    const stopped = okOf(await lead.ask(stop), 'stop_worker');
    expect(stopped.worker).toMatchObject({
      sessionId: worker.sessionId,
      status: 'ready',
      activity: 'idle',
    });
    expect(okOf(await lead.ask(stop), 'stop_worker')).toEqual(stopped);
    expect((await attached.runner.nextCommand('session.detach')).sessionId).toBe(worker.sessionId);
    const detail = await detailOf(worker.sessionId);
    await attached.runner.emit(worker.sessionId, detail.lastSeq + 1, [
      { type: 'session.detached', payload: { reason: 'stop_requested' } },
    ]);
    await waitForStatus(worker.sessionId, 'stopped');
    expect(okOf(await lead.ask(stop), 'stop_worker').worker).toMatchObject({
      status: 'stopped',
      activity: 'stopped',
    });
  });

  it('reads the end of a worker’s conversation', async () => {
    const { lead } = await startOrchestrator();
    const worker = await spawn(lead, { prompt: 'List the files.' });
    const attached = await startWorker(worker, [...CAPABILITIES, 'redaction.stream']);
    const first = await attached.nextPrompt();
    const read = async (maxChars = 12_000) =>
      okOf(
        await lead.ask({ op: 'read_worker_output', workerSessionId: worker.sessionId, maxChars }),
        'read_worker_output',
      );
    /** The protocol's fold over the worker's whole log, as the API stores it. */
    const folded = async (maxChars = 12_000) => {
      const page = await api.json<EventsPage>(
        'GET',
        `/api/sessions/${worker.sessionId}/events?limit=1000`,
      );
      return recentWorkerOutput(page.events, { redactor: secrets, maxChars, streamRedacted: true });
    };
    expect(await read()).toMatchObject({ entries: [], truncated: false });

    const longInput = `input-${'i'.repeat(3000)}`;
    const longOutput = `output-${'o'.repeat(3000)}`;
    await attached.emit(
      userMessage(first),
      turnStarted('t1', first.commandId),
      {
        type: 'reasoning.delta',
        payload: { turnId: 't1', messageId: 'r1', text: `thinking-${'r'.repeat(3000)}` },
      },
      assistant('t1', 'm1', 'I will list '),
      assistant('t1', 'm1', 'the files.'),
      {
        type: 'tool.call',
        payload: {
          turnId: 't1',
          toolCallId: 'c1',
          name: 'Bash',
          title: 'Run a command',
          kind: 'execute',
          input: { command: longInput },
        },
      },
      { type: 'tool.updated', payload: { turnId: 't1', toolCallId: 'c1', title: 'ls -la' } },
      {
        type: 'tool.result',
        payload: {
          turnId: 't1',
          toolCallId: 'c1',
          status: 'failed',
          output: longOutput,
          truncated: false,
          blobKey: null,
        },
      },
      permissionRequested('t1', 'r1', 'Run rm -rf build'),
    );
    const waiting = await read();
    expect(waiting.worker).toMatchObject({ sessionId: worker.sessionId, activity: 'needs_input' });
    // Every event of the log was given to the fold: nothing is missing.
    expect(waiting.truncated).toBe(false);
    expect(waiting.entries.map((entry) => [entry.kind, entry.text])).toEqual([
      ['orchestrator_prompt', 'List the files.'],
      ['assistant', 'I will list the files.'],
      ['tool', 'ls -la (failed)'],
      ['permission', 'Run rm -rf build'],
    ]);
    expect(waiting.entries.map((entry) => entry.seq)).toEqual([4, 7, 9, 12]);
    // Reasoning, tool inputs and tool outputs are left out, and not reading
    // them from the database changes nothing to what the fold returns.
    for (const left of ['rrr', 'iii', 'ooo']) expect(JSON.stringify(waiting)).not.toContain(left);
    expect(await folded()).toEqual({
      entries: waiting.entries,
      truncated: waiting.truncated,
      textOmitted: waiting.textOmitted,
    });

    // A secret the server knows, written by the agent in two chunks: each
    // stored event holds half of it, and the output must not rebuild it.
    const secret = 'split-secret-fixture-value';
    secrets.add(secret);
    await attached.emit(
      permissionResolved('t1', 'r1'),
      assistant('t1', 'm2', 'The token is split-secret-'),
      assistant('t1', 'm2', 'fixture-value, keep it safe.'),
      {
        type: 'agent.error',
        payload: { turnId: 't1', message: 'Network glitch', code: null, fatal: false },
      },
      turnCompleted('t1'),
      { type: 'user.message', payload: { commandId: randomUUID(), text: 'thanks' } },
    );
    const done = await read();
    expect(done.entries.map((entry) => [entry.kind, entry.text])).toEqual([
      ['orchestrator_prompt', 'List the files.'],
      ['assistant', 'I will list the files.'],
      ['tool', 'ls -la (failed)'],
      ['assistant', 'The token is [redacted], keep it safe.'],
      ['error', 'Network glitch'],
      ['user_prompt', 'thanks'],
    ]);
    expect(JSON.stringify(done)).not.toContain('fixture-value');
    expect(await folded()).toEqual({
      entries: done.entries,
      truncated: done.truncated,
      textOmitted: done.textOmitted,
    });

    // The newest entries are kept within the size asked; a longer text keeps its end.
    const short = await read(10);
    expect(short.truncated).toBe(true);
    expect(short.entries.map((entry) => [entry.kind, entry.text, entry.truncated])).toEqual([
      ['error', 'itch', true],
      ['user_prompt', 'thanks', false],
    ]);
  });

  it('withholds assistant text when any connection lacks stream redaction, even after restart', async () => {
    const { lead } = await startOrchestrator();
    const worker = await spawn(lead);
    const capable = [...CAPABILITIES, 'redaction.stream'];
    const attached = await startWorker(worker, capable);
    const first = await attached.nextPrompt();
    await attached.emit(
      userMessage(first),
      turnStarted('t1'),
      assistant('t1', 'm1', 'Worker text'),
    );
    const request = {
      op: 'read_worker_output',
      workerSessionId: worker.sessionId,
      maxChars: 1000,
    } as const;
    expect(okOf(await lead.ask(request), request.op)).toMatchObject({
      textOmitted: false,
      entries: [
        expect.objectContaining({ kind: 'orchestrator_prompt' }),
        expect.objectContaining({ kind: 'assistant' }),
      ],
    });

    await attached.runner.close();
    await attached.runner.connect(
      [{ sessionId: worker.sessionId, lastSeq: attached.lastSeq }],
      CAPABILITIES,
    );
    expect(okOf(await lead.ask(request), request.op)).toMatchObject({
      textOmitted: true,
      entries: [expect.objectContaining({ kind: 'orchestrator_prompt' })],
    });

    await restartServer();
    const reconnect = async (session: Attached, capabilities: string[]) => {
      const sandboxId = session.runner.sandboxId;
      const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
      cleanups.push(() => runner.close());
      await runner.connect(
        [{ sessionId: session.sessionId, lastSeq: session.lastSeq }],
        capabilities,
      );
      return runner;
    };
    await reconnect(attached, capable);
    const leadRunner = await reconnect(lead, CAPABILITIES);
    expect(okOf(await leadRunner.orchestrate(lead.sessionId, request), request.op)).toMatchObject({
      textOmitted: true,
      entries: [expect.objectContaining({ kind: 'orchestrator_prompt' })],
    });
  });

  it('reads the last 2,000 events of a worker only, and says the output is partial', async () => {
    const { lead } = await startOrchestrator();
    const worker = await spawn(lead);
    const attached = await startWorker(worker, [...CAPABILITIES, 'redaction.stream']);
    await attached.emit(
      { type: 'user.message', payload: { commandId: randomUUID(), text: 'An old prompt' } },
      turnStarted('t1'),
    );
    // The first retained chunk starts with the suffix of a server-known secret.
    const chunks = MAX_ORCHESTRATOR_OUTPUT_EVENTS + 20;
    const firstRetained = chunks - (MAX_ORCHESTRATOR_OUTPUT_EVENTS - 4);
    const secretHead = 'window-secret-';
    const secretTail = 'suffix-fixture';
    secrets.add(secretHead + secretTail);
    for (let sent = 0; sent < chunks; sent += 500) {
      const count = Math.min(500, chunks - sent);
      await attached.emit(
        ...Array.from({ length: count }, (_, index) => {
          const position = sent + index;
          if (position === firstRetained - 1) return assistant('t1', 'm1', secretHead);
          if (position === firstRetained) return assistant('t1', 'm1', secretTail);
          return assistant('t1', 'm1', 'x');
        }),
      );
    }
    await attached.emit(
      turnCompleted('t1'),
      turnStarted('t2'),
      assistant('t2', 'm2', 'A recent answer.'),
      turnCompleted('t2'),
    );
    const output = okOf(
      await lead.ask({
        op: 'read_worker_output',
        workerSessionId: worker.sessionId,
        maxChars: MAX_ORCHESTRATOR_OUTPUT_CHARS,
      }),
      'read_worker_output',
    );
    // Events are missing before the ones read: the fold says so by itself.
    expect(output.truncated).toBe(true);
    expect(output.textOmitted).toBe(false);
    expect(output.entries.map((entry) => [entry.kind, entry.text])).toEqual([
      ['assistant', `[redacted]${'x'.repeat(chunks - firstRetained - 1)}`],
      ['assistant', 'A recent answer.'],
    ]);
    expect(output.entries.at(-1)?.seq).toBe(attached.lastSeq - 1);
  });
});

describe('what an orchestrator may not do', () => {
  it('gives no tool to a session that is not the orchestrator of a project', async () => {
    const project = await createProject();
    const callers = [
      await start(await createSession({ name: 'worker', projectId: project.id })),
      await start(await createSession({ name: 'review', projectId: project.id, role: 'reviewer' })),
      // The role without a project.
      await start(await createSession({ name: 'lead', role: 'orchestrator' })),
    ];
    const target = await createSession({ name: 'target', projectId: project.id });
    for (const caller of callers) {
      for (const request of everyRequest(target.id)) {
        expect(await caller.ask(request), request.op).toMatchObject({
          status: 'error',
          error: { code: 'forbidden' },
        });
      }
    }
    expect(await sessionIds(project.id, 'worker')).toHaveLength(2);
    expect(await promptCommands(target.id)).toEqual([]);
    expect((await detailOf(target.id)).status).toBe('provisioning');
  });

  it('believes a runner only for the sessions attached to its sandbox', async () => {
    const { project, lead } = await startOrchestrator();
    const { lead: stranger } = await startOrchestrator();
    const worker = await spawn(lead);
    const attached = await startWorker(worker);
    // Another orchestrator's runner, and the runner of a worker of the same
    // project, name the orchestrator session: neither is attached to it.
    for (const runner of [stranger.runner, attached.runner]) {
      for (const request of everyRequest(worker.sessionId)) {
        expect(codeOf(await runner.orchestrate(lead.sessionId, request)), request.op).toBe(
          'forbidden',
        );
      }
    }
    // A session nobody knows gets the same answer.
    expect(
      await stranger.runner.orchestrate(randomUUID(), {
        op: 'list_workers',
        includeArchived: false,
      }),
    ).toEqual(
      await stranger.runner.orchestrate(lead.sessionId, {
        op: 'list_workers',
        includeArchived: false,
      }),
    );
    expect(await sessionIds(project.id, 'worker')).toEqual([worker.sessionId]);
    expect((await detailOf(worker.sessionId)).status).toBe('ready');
    expect(await promptCommands(worker.sessionId)).toHaveLength(1);
  });

  it('reaches only workers of the same project and owner', async () => {
    const { project, lead } = await startOrchestrator();
    const mine = await createSession({ name: 'mine', projectId: project.id });
    const elsewhere = await createSession({
      name: 'elsewhere',
      projectId: (await createProject()).id,
    });
    const chat = await createSession({ name: 'chat' });
    const reviewer = await createSession({
      name: 'review',
      projectId: project.id,
      role: 'reviewer',
    });
    const theirProject = await createProject();
    const theirs = await createSession({ name: 'theirs', projectId: theirProject.id }, other);
    const unreachable = [
      elsewhere.id,
      chat.id,
      reviewer.id,
      theirs.id,
      // An orchestrator session, so never the asking session itself.
      lead.sessionId,
      randomUUID(),
    ];
    for (const target of unreachable) {
      for (const request of targeted(target)) {
        // One answer whatever the reason, with no detail.
        expect(await lead.ask(request), `${request.op} ${target}`).toEqual({
          status: 'error',
          error: { code: 'not_found', message: 'No such worker in this project.' },
        });
      }
    }
    for (const id of [elsewhere.id, chat.id, reviewer.id, lead.sessionId]) {
      expect(await promptCommands(id)).toEqual([]);
    }
    expect((await detailOf(elsewhere.id)).status).toBe('provisioning');
    expect((await detailOf(reviewer.id)).status).toBe('provisioning');
    expect((await detailOf(theirs.id, other)).status).toBe('provisioning');
    expect((await detailOf(lead.sessionId)).status).toBe('ready');
    // A worker of its own project, even one it did not create, is reached.
    for (const request of targeted(mine.id)) expect(codeOf(await lead.ask(request))).toBe('ok');
  });

  it('lets a stopping orchestrator read only, and gives an ended one nothing', async () => {
    const { project, lead } = await startOrchestrator();
    const worker = await spawn(lead);
    const servedId = randomUUID();
    const served = creation({ title: 'Served before the stop' });
    const answer = await lead.ask(served, servedId);
    expect(codeOf(answer)).toBe('ok');
    const reads: OrchestratorToolRequest[] = [
      { op: 'list_workers', includeArchived: false },
      { op: 'read_worker_output', workerSessionId: worker.sessionId, maxChars: 1000 },
    ];
    const changes = (): OrchestratorToolRequest[] => [
      creation(),
      { op: 'message_worker', workerSessionId: worker.sessionId, text: 'Hello' },
      { op: 'stop_worker', workerSessionId: worker.sessionId },
    ];
    const closed = {
      status: 'error',
      error: {
        code: 'session_closed',
        message: 'This orchestrator session has ended or is stopping.',
      },
    };

    // The user asks to stop it: its runner stays attached until it detaches,
    // and its agent creates, messages and stops no worker any more.
    await api.json('POST', `/api/sessions/${lead.sessionId}/stop`);
    for (const request of changes()) expect(await lead.ask(request), request.op).toEqual(closed);
    for (const request of reads) expect(codeOf(await lead.ask(request)), request.op).toBe('ok');
    // A request it served before is answered again as it was: that changes nothing.
    expect(await lead.ask(served, servedId)).toEqual(answer);

    // Detached, then ended: its sandbox's runner keeps no connection
    // (SEC-15), and a request that reaches the server anyway gets nothing
    // but the stored answer.
    await lead.runner.nextCommand('session.detach');
    await lead.emit({ type: 'session.detached', payload: { reason: 'stop_requested' } });
    await waitForStatus(lead.sessionId, 'stopped');
    await waitFor(
      () => (lead.runner.socket?.readyState === WebSocket.CLOSED ? true : undefined),
      'runner connection closed',
    );
    const tools = server.app.get(OrchestratorToolsService);
    const ask = (request: OrchestratorToolRequest, requestId: string = randomUUID()) =>
      tools.handle(lead.runner.sandboxId, {
        type: 'orchestrator.request',
        requestId,
        sessionId: lead.sessionId,
        request,
      });
    for (const request of [...reads, ...changes()]) {
      expect(await ask(request), request.op).toEqual(closed);
    }
    expect(await ask(served, servedId)).toEqual(answer);

    expect(await sessionIds(project.id, 'worker')).toHaveLength(2);
    expect((await detailOf(worker.sessionId)).status).toBe('provisioning');
    expect(await promptCommands(worker.sessionId)).toHaveLength(1);
  });

  it('keeps at most 16 workers alive per orchestrator session', async () => {
    const { project, lead } = await startOrchestrator();
    // A worker of the project the orchestrator did not create does not count.
    await createSession({ name: 'by the user', projectId: project.id });
    const workers: OrchestratorWorker[] = [];
    for (let index = 0; index < MAX_ORCHESTRATOR_LIVE_WORKERS; index++) {
      workers.push(await spawn(lead));
    }
    expect(await lead.ask(creation())).toEqual({
      status: 'error',
      error: { code: 'limit_reached', message: 'This orchestrator already has 16 workers alive.' },
    });
    expect(await sessionIds(project.id, 'worker')).toHaveLength(MAX_ORCHESTRATOR_LIVE_WORKERS + 1);
    // A worker that ended leaves its place.
    await stopAndWait(workers[0]?.sessionId ?? '');
    expect(codeOf(await lead.ask(creation()))).toBe('ok');
    expect(codeOf(await lead.ask(creation()))).toBe('limit_reached');
  });

  it('refuses a request that is not valid, without closing the connection', async () => {
    const { project, lead } = await startOrchestrator();
    const worker = await spawn(lead);
    const send = (request: unknown): Promise<OrchestratorToolResult> => {
      const requestId = randomUUID();
      lead.runner.sendRaw(
        JSON.stringify({
          type: 'orchestrator.request',
          requestId,
          sessionId: lead.sessionId,
          request,
        }),
      );
      return lead.runner.orchestratorResult(requestId);
    };
    const tooLong = 'x'.repeat(MAX_ORCHESTRATOR_MESSAGE_LENGTH + 1);
    const target = { workerSessionId: worker.sessionId };
    const invalid: unknown[] = [
      // Message size.
      { op: 'message_worker', ...target, text: tooLong },
      { op: 'message_worker', ...target, text: '   ' },
      { ...creation(), prompt: tooLong },
      { ...creation(), title: 'x'.repeat(201) },
      // Output size.
      { op: 'read_worker_output', ...target, maxChars: MAX_ORCHESTRATOR_OUTPUT_CHARS + 1 },
      { op: 'read_worker_output', ...target, maxChars: 0 },
      // Tools an orchestrator does not have.
      { op: 'delete_worker', ...target },
      { op: 'archive_worker', ...target },
      { op: 'answer_permission', ...target, requestId: 'r1', decision: 'allow' },
      { op: 'configure_worker', ...target, approvalMode: 'auto_approve' },
      { op: 'update_project', branchPrefix: 'mine' },
      { op: 'stop_worker', workerSessionId: 'not-an-id' },
      'not a request',
    ];
    for (const request of invalid) {
      const result = await send(request);
      expect(result, JSON.stringify(request).slice(0, 80)).toMatchObject({
        status: 'error',
        error: { code: 'invalid_request' },
      });
      // The answer never echoes what was sent.
      expect(JSON.stringify(result)).not.toContain('xxxx');
    }
    expect(await sessionIds(project.id, 'worker')).toEqual([worker.sessionId]);
    expect(await promptCommands(worker.sessionId)).toHaveLength(1);
    expect((await detailOf(worker.sessionId)).status).toBe('provisioning');

    // The connection is still the runner's: the longest text allowed goes through.
    const longest = 'x'.repeat(MAX_ORCHESTRATOR_MESSAGE_LENGTH);
    expect(codeOf(await lead.ask({ op: 'message_worker', ...target, text: longest }))).toBe('ok');
    expect(
      codeOf(
        await lead.ask({
          op: 'read_worker_output',
          ...target,
          maxChars: MAX_ORCHESTRATOR_OUTPUT_CHARS,
        }),
      ),
    ).toBe('ok');

    // A frame that cannot be answered is a protocol error, as before.
    lead.runner.sendRaw(
      JSON.stringify({
        type: 'orchestrator.request',
        requestId: 'not-an-id',
        sessionId: lead.sessionId,
        request: {},
      }),
    );
    await waitFor(
      () =>
        lead.runner.received.some((m) => m.type === 'error' && m.code === 'protocol_error')
          ? true
          : undefined,
      'protocol error',
    );
  });

  it('serves at most 8 requests at once for one runner connection', async () => {
    const { project, lead } = await startOrchestrator();
    const lock = new pg.Client({ connectionString: database.url });
    await lock.connect();
    const ids = Array.from({ length: MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT + 1 }, () => randomUUID());
    try {
      // Hold the lock every creation takes, so the requests stay in progress.
      await lock.query(`select pg_advisory_lock(hashtext('orch.sandbox.create'))`);
      for (const requestId of ids) {
        lead.runner.send({
          type: 'orchestrator.request',
          requestId,
          sessionId: lead.sessionId,
          request: creation(),
        });
      }
      // One more than the limit is refused at once, while the others wait.
      expect(await lead.runner.orchestratorResult(ids.at(-1) ?? '')).toMatchObject({
        status: 'error',
        error: { code: 'busy' },
      });
      expect(lead.runner.received.filter((m) => m.type === 'orchestrator.response')).toEqual([]);
    } finally {
      await lock.query(`select pg_advisory_unlock(hashtext('orch.sandbox.create'))`);
      await lock.end();
    }
    for (const requestId of ids.slice(0, -1)) {
      expect(codeOf(await lead.runner.orchestratorResult(requestId))).toBe('ok');
    }
    expect(await sessionIds(project.id, 'worker')).toHaveLength(
      MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT,
    );
    // Served requests leave their place.
    expect(codeOf(await lead.ask({ op: 'list_workers', includeArchived: false }))).toBe('ok');
  });
});

describe('idempotency by request id', () => {
  it('creates a worker once for a repeated request, and answers it again', async () => {
    const { project, lead } = await startOrchestrator();
    const requestId = randomUUID();
    const request = creation({ title: 'Only once' });
    const first = await lead.ask(request, requestId);
    const worker = okOf(first, 'create_worker').worker;
    expect(await lead.ask(request, requestId)).toEqual(first);
    expect(await sessionIds(project.id, 'worker')).toEqual([worker.sessionId]);
    expect(await promptCommands(worker.sessionId)).toHaveLength(1);

    // Two requests with one id at once are one request.
    const racing = randomUUID();
    const raced = creation({ title: 'Raced' });
    for (let copy = 0; copy < 2; copy++) {
      lead.runner.send({
        type: 'orchestrator.request',
        requestId: racing,
        sessionId: lead.sessionId,
        request: raced,
      });
    }
    const one = await lead.runner.orchestratorResult(racing);
    expect(await lead.runner.orchestratorResult(racing)).toEqual(one);
    expect(codeOf(one)).toBe('ok');
    expect(await sessionIds(project.id, 'worker')).toHaveLength(2);

    // The id of a served request cannot carry another request.
    expect(codeOf(await lead.ask(creation({ title: 'Something else' }), requestId))).toBe(
      'invalid_request',
    );
    expect(
      codeOf(await lead.ask({ op: 'stop_worker', workerSessionId: worker.sessionId }, requestId)),
    ).toBe('invalid_request');
    expect(await sessionIds(project.id, 'worker')).toHaveLength(2);
    expect((await detailOf(worker.sessionId)).status).toBe('provisioning');
    // Another session may use the same id: ids are per asking session.
    const { project: otherProject, lead: otherLead } = await startOrchestrator();
    expect(codeOf(await otherLead.ask(creation({ title: 'Theirs' }), requestId))).toBe('ok');
    expect(await sessionIds(otherProject.id, 'worker')).toHaveLength(1);
  });

  it('queues a repeated message once and answers a repeated stop again', async () => {
    const { lead } = await startOrchestrator();
    const worker = await spawn(lead);
    const messageId = randomUUID();
    const message: OrchestratorToolRequest = {
      op: 'message_worker',
      workerSessionId: worker.sessionId,
      text: 'Only once.',
    };
    const sent = await lead.ask(message, messageId);
    expect(codeOf(sent)).toBe('ok');
    expect(await lead.ask(message, messageId)).toEqual(sent);
    const texts = (await promptCommands(worker.sessionId)).map((command) => command.text);
    expect(texts).toEqual(['Do the task.', 'Only once.']);

    const stopId = randomUUID();
    const stop: OrchestratorToolRequest = { op: 'stop_worker', workerSessionId: worker.sessionId };
    const stopped = await lead.ask(stop, stopId);
    expect(okOf(stopped, 'stop_worker').worker.sessionId).toBe(worker.sessionId);
    await waitForStatus(worker.sessionId, 'stopped');
    // Its answer again, as it was: the worker ended since.
    expect(await lead.ask(stop, stopId)).toEqual(stopped);
    // The stored message is answered again even now that the worker takes none.
    expect(await lead.ask(message, messageId)).toEqual(sent);
    expect(codeOf(await lead.ask(message))).toBe('worker_closed');
  });

  it('serves once a request whose connection was cut', async () => {
    const { project, lead } = await startOrchestrator();
    const requestId = randomUUID();
    const request = creation({ title: 'Cut off' });
    lead.runner.send({
      type: 'orchestrator.request',
      requestId,
      sessionId: lead.sessionId,
      request,
    });
    // The request is lost with its connection, or its answer is: the runner cannot tell.
    lead.runner.socket?.terminate();
    const runner = new FakeRunner(
      server.url,
      lead.runner.sandboxId,
      provider.tokenOf(lead.runner.sandboxId),
    );
    cleanups.push(() => runner.close());
    await runner.connect([{ sessionId: lead.sessionId, lastSeq: lead.lastSeq }], CAPABILITIES);
    const answer = await runner.orchestrate(lead.sessionId, request, requestId);
    expect(codeOf(answer)).toBe('ok');
    expect(await runner.orchestrate(lead.sessionId, request, requestId)).toEqual(answer);
    expect(await sessionIds(project.id, 'worker')).toEqual([
      okOf(answer, 'create_worker').worker.sessionId,
    ]);
  });

  it('answers ok when the worker was created and only reading it back failed', async () => {
    const { project, lead } = await startOrchestrator();
    // The creation commits, then the read that follows it fails.
    const read = vi
      .spyOn(server.app.get(SessionsService), 'get')
      .mockRejectedValueOnce(new Error('connection lost'));
    cleanups.push(() => {
      read.mockRestore();
      return Promise.resolve();
    });
    const requestId = randomUUID();
    const request = creation({ title: 'Read back fails' });
    const answer = await lead.ask(request, requestId);
    expect(read).toHaveBeenCalledTimes(1);
    // The worker exists: the tool call succeeded, and is not made again.
    const worker = okOf(answer, 'create_worker').worker;
    expect(await sessionIds(project.id, 'worker')).toEqual([worker.sessionId]);
    expect(await lead.ask(request, requestId)).toEqual(answer);
    expect(await sessionIds(project.id, 'worker')).toEqual([worker.sessionId]);
  });

  it('answers after a server restart a request it served before', async () => {
    const { project, lead } = await startOrchestrator();
    const createId = randomUUID();
    const request = creation({ title: 'Survives a restart' });
    // The server acts and answers; say the answer never reached the tool.
    const created = await lead.ask(request, createId);
    const worker = okOf(created, 'create_worker').worker;
    const messageId = randomUUID();
    const message: OrchestratorToolRequest = {
      op: 'message_worker',
      workerSessionId: worker.sessionId,
      text: 'Hello again',
    };
    const sent = await lead.ask(message, messageId);
    expect(codeOf(sent)).toBe('ok');
    const { sandboxId } = lead.runner;
    const { sessionId, lastSeq } = lead;

    await restartServer();

    const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
    cleanups.push(() => runner.close());
    await runner.connect([{ sessionId, lastSeq }], CAPABILITIES);
    // The runner repeats both under their ids: same answers, nothing done twice.
    expect(await runner.orchestrate(sessionId, request, createId)).toEqual(created);
    expect(await runner.orchestrate(sessionId, message, messageId)).toEqual(sent);
    expect(await sessionIds(project.id, 'worker')).toEqual([worker.sessionId]);
    const texts = (await promptCommands(worker.sessionId)).map((command) => command.text);
    expect(texts).toEqual(['Do the task.', 'Hello again']);
    // A new request is served as usual.
    expect(codeOf(await runner.orchestrate(sessionId, creation()))).toBe('ok');
  });
});

describe('in the timelines', () => {
  it('stores the spawn events of the runner; rows resolve from the project stream', async () => {
    const { project, lead } = await startOrchestrator();
    const stream = await openStream(project.id);
    await api.json<CommandAccepted>('POST', `/api/sessions/${lead.sessionId}/prompts`, {
      text: 'Start three workers',
    });
    const prompt = await lead.nextPrompt();
    await lead.emit(userMessage(prompt), turnStarted('t1', prompt.commandId));
    const workers: OrchestratorWorker[] = [];
    for (const title of ['speed-trap', 'christmas-bauble', 'elf-run']) {
      const requestId = randomUUID();
      const worker = okOf(await lead.ask(creation({ title }), requestId), 'create_worker').worker;
      workers.push(worker);
      // What the orchestrator's runner writes once it got the `ok` answer:
      // an event of its own log, numbered by it.
      await lead.emit({
        type: 'worker.spawned',
        payload: {
          requestId,
          turnId: 't1',
          toolCallId: `call-${title}`,
          workerSessionId: worker.sessionId,
          title: worker.title,
          driver: worker.driver,
          model: worker.model,
          effort: worker.effort,
          approvalMode: worker.approvalMode,
          branch: worker.branch,
        },
      });
    }
    await lead.emit(assistant('t1', 'm1', 'Three workers run.'), turnCompleted('t1'));

    const { events } = await api.json<EventsPage>('GET', `/api/sessions/${lead.sessionId}/events`);
    const groups = spawnGroups(events);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.workers.map((row) => [row.workerSessionId, row.title, row.branch])).toEqual(
      workers.map((worker) => [worker.sessionId, worker.title, worker.branch]),
    );
    expect(groups[0]?.workers.map((row) => row.seq)).toEqual([6, 7, 8]);

    // The state of a row is not in the event: the app reads it from the
    // sessions of the project stream, which the server keeps current.
    const ids = workers.map((worker) => worker.sessionId);
    await waitFor(
      () => (ids.every((id) => streamed(stream, id) !== undefined) ? true : undefined),
      'the spawned workers on the project stream',
    );
    for (const id of ids) {
      expect(streamed(stream, id)).toMatchObject({ parentSessionId: lead.sessionId });
      expect(spawnedWorkerStatus(streamed(stream, id) ?? null).label).toBe('Starting');
    }
    const attached = await startWorker(workers[0] as OrchestratorWorker);
    const first = await attached.nextPrompt();
    await attached.emit(userMessage(first), turnStarted('w1', first.commandId));
    await waitFor(
      () => (streamed(stream, ids[0] ?? '')?.activity === 'working' ? true : undefined),
      'the working worker on the project stream',
    );
    expect(spawnedWorkerStatus(streamed(stream, ids[0] ?? '') ?? null).label).toBe('Working');

    // A worker that left the stream's list is archived, or removed after a 404.
    await api.json('PATCH', `/api/sessions/${ids[1] ?? ''}`, { archived: true });
    expect(spawnedWorkerStatus(await detailOf(ids[1] ?? '')).label).toBe('Archived');
    await stopAndWait(ids[2] ?? '');
    expect((await api.request('DELETE', `/api/sessions/${ids[2] ?? ''}`)).status).toBe(204);
    expect((await api.request('GET', `/api/sessions/${ids[2] ?? ''}`)).status).toBe(404);
    expect(spawnedWorkerStatus(null).label).toBe('Removed');
  });
});

describe('explicit worker reports', () => {
  const updates = [...CAPABILITIES, 'worker.updates'];

  it.each(['done', 'stuck', 'blocked', 'needs_input'] as const)(
    'sends an idle notice after a %s report when the parent runner is older',
    async (state) => {
      const { lead } = await startOrchestrator();
      const worker = await startWorker(await spawn(lead), updates);
      const first = await worker.nextPrompt();
      await worker.emit(
        userMessage(first),
        turnStarted('reported', first.commandId),
        { type: 'worker.report', payload: { id: randomUUID(), state } },
        turnCompleted('reported'),
        {
          type: 'worker.activity',
          payload: {
            state: state === 'blocked' || state === 'needs_input' ? 'waiting_input' : 'idle',
          },
        },
      );
      await server.app.get(WorkerWaitingService).sweep();
      await settled();
      expect(await notices(lead.sessionId)).toEqual([
        expect.objectContaining({ kind: 'worker_waiting', reason: 'idle' }),
      ]);
    },
  );

  it('queues an urgent report and wakes a sleeping orchestrator', async () => {
    const { lead } = await startOrchestrator({}, updates);
    const worker = await startWorker(await spawn(lead), updates);
    const first = await worker.nextPrompt();
    const parent = await detailOf(lead.sessionId);
    const sandboxId = parent.sandboxId!;
    await lead.runner.close();
    await db
      .updateTable('sandboxes')
      .set({
        status: 'sleeping',
        runner_connected: false,
        runner_last_seen_at: null,
        runner_server_id: null,
      })
      .where('id', '=', sandboxId)
      .execute();
    const sleeping = await detailOf(lead.sessionId);
    await worker.emit(
      userMessage(first),
      turnStarted('blocked', first.commandId),
      {
        type: 'worker.report',
        payload: { id: randomUUID(), state: 'blocked', note: 'Need a decision' },
      },
      turnCompleted('blocked'),
      { type: 'worker.activity', payload: { state: 'waiting_input' } },
    );
    await server.app.get(WorkerReportsService).sweep();
    expect(
      (await promptCommands(lead.sessionId)).filter(
        ({ source }) => source?.kind === 'worker_report',
      ),
    ).toHaveLength(1);
    await server.app.get(WorkerWaitingService).sweep();
    await settled();
    expect(await notices(lead.sessionId)).toEqual([]);
    await waitFor(async () => {
      await server.app.get(SandboxesService).monitorTick();
      const { sandbox } = await detailOf(lead.sessionId);
      return sandbox?.status === 'waking' || sandbox?.status === 'starting' ? true : undefined;
    }, 'the queued report wakes the orchestrator');
    expect(sleeping.activity).toBe('idle');
  });

  it('preserves the permission alert while a parallel request is still blocked', async () => {
    const worker = await start(await createSession(), updates);
    await worker.emit(
      turnStarted('parallel'),
      permissionRequested('parallel', 'first'),
      { type: 'worker.activity', payload: { state: 'blocked' } },
      permissionRequested('parallel', 'second'),
      permissionResolved('parallel', 'first'),
    );
    const unread = async () =>
      (await notificationsFor(api, worker.sessionId)).filter(
        ({ type, readAt }) => type === 'needs_input' && readAt === null,
      );
    expect((await detailOf(worker.sessionId)).activity).toBe('blocked');
    const activeAlerts = await unread();
    expect(activeAlerts).toHaveLength(1);
    expect(
      (await api.request('POST', '/api/notifications/read', { ids: [activeAlerts[0]!.id] })).status,
    ).toBe(200);
    await worker.emit(permissionRequested('parallel', 'third'));
    const newAlerts = await unread();
    expect(newAlerts).toHaveLength(1);
    expect(newAlerts[0]?.id).not.toBe(activeAlerts[0]?.id);
    await worker.emit(
      permissionResolved('parallel', 'second'),
      permissionResolved('parallel', 'third'),
    );
    expect(await unread()).toHaveLength(0);
  });

  it.each(['checkpoint', 'waiting'] as const)(
    'sends an idle notice after a %s report',
    async (state) => {
      const { lead } = await startOrchestrator({}, updates);
      const worker = await startWorker(await spawn(lead), updates);
      const first = await worker.nextPrompt();
      await worker.emit(
        userMessage(first),
        turnStarted('milestone', first.commandId),
        { type: 'worker.report', payload: { id: randomUUID(), state, note: 'Milestone reached' } },
        turnCompleted('milestone'),
      );
      await server.app.get(WorkerWaitingService).sweep();
      await settled();
      expect(await notices(lead.sessionId)).toEqual([
        expect.objectContaining({ kind: 'worker_waiting', reason: 'idle' }),
      ]);
    },
  );

  it('skips a parent lock before a batch is due and retires reports without a live parent', async () => {
    const { lead } = await startOrchestrator({}, updates);
    const worker = await startWorker(await spawn(lead), updates);
    const standalone = await start(await createSession(), updates);
    const checkpoint = {
      type: 'worker.report',
      payload: { state: 'checkpoint', id: randomUUID() },
    } as const;
    await worker.emit(checkpoint);
    await standalone.emit({ ...checkpoint, payload: { ...checkpoint.payload, id: randomUUID() } });
    const reports = () =>
      db
        .selectFrom('worker_reports')
        .selectAll()
        .where('session_id', 'in', [worker.sessionId, standalone.sessionId])
        .execute();

    const delivery = server.app.get(WorkerReportsService);
    let sweep: Promise<void> | undefined;
    try {
      await db.transaction().execute(async (tx) => {
        await tx
          .selectFrom('sessions')
          .select('id')
          .where('id', '=', lead.sessionId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        let finished = false;
        sweep = delivery.sweep().then(() => {
          finished = true;
        });
        await waitFor(() => finished || undefined, 'an early sweep without a parent lock', 1_000);
      });
    } finally {
      await sweep;
    }
    expect(await reports()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          session_id: worker.sessionId,
          delivery_target_id: lead.sessionId,
        }),
        expect.objectContaining({ session_id: standalone.sessionId, delivery_target_id: null }),
      ]),
    );
    await db
      .updateTable('sessions')
      .set({ archived_at: new Date() })
      .where('id', '=', lead.sessionId)
      .execute();
    await delivery.sweep();
    expect(await reports()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          session_id: worker.sessionId,
          delivery_target_id: null,
          delivery_id: null,
        }),
      ]),
    );
  });

  it('stores the frame and timeline event once and queues one settled batch on concurrent sweeps', async () => {
    const { lead } = await startOrchestrator({}, updates);
    const first = await spawn(lead, { title: 'First reporter' });
    const second = await spawn(lead, { title: 'Second reporter' });
    const reporter = await startWorker(first, updates);
    const sibling = await startWorker(second, updates);
    const firstPrompt = await reporter.nextPrompt();
    const secondPrompt = await sibling.nextPrompt();
    await reporter.emit(userMessage(firstPrompt), turnStarted('first', firstPrompt.commandId));
    await sibling.emit(userMessage(secondPrompt), turnStarted('second', secondPrompt.commandId));

    const event = {
      seq: reporter.lastSeq + 1,
      ts: new Date().toISOString(),
      type: 'worker.report',
      payload: { id: randomUUID(), state: 'done', note: 'Verified the first task' },
    } as const;
    const frame = { type: 'worker.update', sessionId: first.sessionId, event } as const;
    reporter.runner.send(frame);
    reporter.runner.send(frame);
    await waitFor(
      async () => ((await detailOf(first.sessionId)).lastSeq >= event.seq ? true : undefined),
      'report stored',
    );
    const details = await detailOf(first.sessionId);
    expect(details.latestWorkerReport).toMatchObject(event.payload);
    const listed = okOf(
      await lead.ask({ op: 'list_workers', includeArchived: false }),
      'list_workers',
    );
    expect(
      listed.workers.find(({ sessionId }) => sessionId === first.sessionId)?.latestWorkerReport,
    ).toMatchObject(event.payload);
    const rows = await db
      .selectFrom('session_events')
      .select('seq')
      .where('session_id', '=', first.sessionId)
      .where('type', '=', 'worker.report')
      .execute();
    expect(rows).toEqual([{ seq: event.seq }]);
    await db
      .updateTable('worker_reports')
      .set({ created_at: new Date(Date.now() - 20_000) })
      .where('session_id', '=', first.sessionId)
      .execute();
    const delivery = server.app.get(WorkerReportsService);
    await delivery.sweep();
    expect(
      (await promptCommands(lead.sessionId)).filter(
        ({ source }) => source?.kind === 'worker_report',
      ),
    ).toEqual([]);

    const secondReport = {
      id: randomUUID(),
      state: 'done',
      note: 'Verified the second task',
    } as const;
    await sibling.emit({ type: 'worker.report', payload: secondReport });
    await db
      .updateTable('worker_reports')
      .set({ created_at: new Date(Date.now() - 20_000) })
      .where('session_id', 'in', [first.sessionId, second.sessionId])
      .execute();
    await Promise.all([delivery.sweep(), delivery.sweep()]);
    const batch = (await promptCommands(lead.sessionId)).filter(
      ({ source }) => source?.kind === 'worker_report',
    );
    expect(batch).toHaveLength(1);
    expect(batch[0]?.text).toContain(event.payload.note);
    expect(batch[0]?.text).toContain(secondReport.note);
    const delivered = await db
      .selectFrom('worker_reports')
      .select(['delivery_id', 'delivered_at'])
      .where('session_id', 'in', [first.sessionId, second.sessionId])
      .execute();
    expect(delivered).toHaveLength(2);
    expect(new Set(delivered.map(({ delivery_id }) => delivery_id))).toEqual(
      new Set([
        batch[0]?.source?.kind === 'worker_report' ? batch[0].source.deliveryId : undefined,
      ]),
    );
    expect(delivered.every(({ delivered_at }) => delivered_at !== null)).toBe(true);
  });

  it('overrides a sticky approval block when the runner is stale or disconnected', async () => {
    const { lead } = await startOrchestrator({}, updates);
    const worker = await spawn(lead);
    const attached = await startWorker(worker, updates);
    const first = await attached.nextPrompt();
    await attached.emit(
      userMessage(first),
      turnStarted('run', first.commandId),
      permissionRequested('run', 'approval'),
      { type: 'worker.activity', payload: { state: 'blocked' } },
    );
    const detail = await detailOf(worker.sessionId);
    expect(detail.activity).toBe('blocked');
    await db
      .updateTable('sandboxes')
      .set({ runner_last_seen_at: new Date(Date.now() - 60_000) })
      .where('id', '=', detail.sandboxId!)
      .execute();
    expect((await detailOf(worker.sessionId)).activity).toBe('disconnected');
    await attached.runner.close();
    await waitFor(
      async () =>
        (await detailOf(worker.sessionId)).sandbox?.runnerConnected === false ? true : undefined,
      'runner disconnected',
    );
    expect((await detailOf(worker.sessionId)).activity).toBe('disconnected');
  });
});

describe('a worker waits', () => {
  it('advances the worker cursor when the usage budget blocks its waiting prompt', async () => {
    const { project, lead } = await startOrchestrator();
    const worker = await spawn(lead);
    const attached = await startWorker(worker);
    const first = await attached.nextPrompt();
    await settled();
    const clear = await exhaustProjectBudget(api, db, project.id);
    try {
      await attached.emit(
        userMessage(first),
        turnStarted('t1', first.commandId),
        permissionRequested('t1', 'r1'),
      );
      await server.app.get(WorkerWaitingService).sweep();
      await settled();
      const cursor = await db
        .selectFrom('orchestrator_worker_cursors')
        .select('checked_seq')
        .where('worker_session_id', '=', worker.sessionId)
        .executeTakeFirstOrThrow();
      expect(cursor.checked_seq).toBe(attached.lastSeq);
      expect(await notices(lead.sessionId)).toEqual([]);

      await clear();
      await server.app.get(WorkerWaitingService).sweep();
      await settled();
      expect(await notices(lead.sessionId)).toEqual([]);
    } finally {
      await clear();
    }
  });

  it('links one owner permission notification and push across restart, including replay', async () => {
    const subscription = await subscribeToTestPush(api);
    try {
      const { lead } = await startOrchestrator();
      const worker = await spawn(lead, { title: 'permission notice' });
      const attached = await startWorker(worker);
      const first = await attached.nextPrompt();
      const events = await attached.runner.emit(worker.sessionId, attached.lastSeq + 1, [
        userMessage(first),
        turnStarted('manual', first.commandId),
        permissionRequested('manual', 'approval'),
      ]);
      const command = await lead.nextPrompt();
      const [notice, ...more] = await notificationsFor(api, worker.sessionId);
      expect(more).toEqual([]);
      expect(notice).toMatchObject({
        type: 'needs_input',
        description: 'Your agent is waiting on you to continue.',
        pullRequest: null,
        readAt: null,
      });
      expect(command.source).toMatchObject({ kind: 'worker_waiting', notificationId: notice?.id });
      expect(await notificationsFor(other, worker.sessionId)).toEqual([]);
      await subscription.expectOne(db, notice!);

      await restartServer();
      const replay = await server.app
        .get(EventLogService)
        .ingestRunnerEvents(attached.runner.sandboxId, worker.sessionId, events);
      expect(replay).toMatchObject({ upToSeq: events.at(-1)?.seq, conflictSeq: null });
      await server.app.get(WorkerWaitingService).sweep();
      await settled();
      expect(await notices(lead.sessionId)).toEqual([command.source]);
      expect(await notificationsFor(api, worker.sessionId)).toEqual([notice]);
      await subscription.expectOne(db, notice!);

      const next = await startOrchestrator();
      const archived = await spawn(next.lead, { title: 'archived worker' });
      const archivedRunner = await startWorker(archived);
      const prompt = await archivedRunner.nextPrompt();
      await api.json('PATCH', `/api/sessions/${archived.sessionId}`, { archived: true });
      await api.json('POST', `${homePath(next.project.id)}/clear`, {
        sessionId: next.lead.sessionId,
      });
      await archivedRunner.emit(
        userMessage(prompt),
        turnStarted('archived', prompt.commandId),
        permissionRequested('archived', 'approval'),
      );
      await settled();
      const archivedNotices = await notificationsFor(api, archived.sessionId);
      expect(archivedNotices).toMatchObject([{ type: 'needs_input', readAt: null }]);
      expect(await notices(next.lead.sessionId)).toEqual([]);
      await subscription.expectOne(db, archivedNotices[0]!);
    } finally {
      await subscription.close(api);
    }
  });

  it('tells the orchestrator once per change, and not while a notice is queued', async () => {
    const { project, lead } = await startOrchestrator();
    const stream = await openStream(project.id);
    const worker = await spawn(lead, { title: 'speed-trap' });
    const attached = await startWorker(worker);
    const first = await attached.nextPrompt();
    // Idle because its agent just started: nothing to tell.
    await settled();
    expect(await notices(lead.sessionId)).toEqual([]);

    await attached.emit(
      userMessage(first),
      turnStarted('t1', first.commandId),
      permissionRequested('t1', 'r1'),
    );
    const notice = await lead.nextPrompt();
    const notification = await db
      .selectFrom('notifications')
      .select('id')
      .where('session_id', '=', worker.sessionId)
      .where('type', '=', 'needs_input')
      .executeTakeFirstOrThrow();
    expect(notice).toMatchObject({
      sessionId: lead.sessionId,
      source: {
        kind: 'worker_waiting',
        sessionId: worker.sessionId,
        title: 'speed-trap',
        reason: 'needs_input',
        notificationId: notification.id,
      },
    });
    expect(notice.text).toContain(worker.sessionId);
    expect(notice.text).toContain('speed-trap');
    // Nothing the worker's agent wrote is quoted.
    expect(notice.text).not.toContain('Run ls');
    expect(promptSourceLabel(notice.source as PromptSource)).toBe('speed-trap needs your input');
    // The worker's state reaches the project stream, as for any session.
    await waitFor(
      () => (streamed(stream, worker.sessionId)?.activity === 'needs_input' ? true : undefined),
      'the waiting worker on the project stream',
    );

    // A second request while the first waits changes nothing: no second notice.
    await attached.emit(permissionRequested('t1', 'r2'));
    await settled();
    expect(await notices(lead.sessionId)).toHaveLength(1);

    // The orchestrator's runner writes the line of its own log.
    await lead.emit(userMessage(notice));
    const { events } = await api.json<EventsPage>('GET', `/api/sessions/${lead.sessionId}/events`);
    expect(events.at(-1)).toMatchObject({
      type: 'user.message',
      seq: lead.lastSeq,
      payload: { commandId: notice.commandId, source: notice.source },
    });

    // While that notice is still queued there, another change is not told.
    await attached.emit(
      permissionResolved('t1', 'r1'),
      permissionResolved('t1', 'r2'),
      turnCompleted('t1'),
    );
    await settled();
    expect(await notices(lead.sessionId)).toHaveLength(1);

    // Once the orchestrator took it, the next change is told: idle after a turn.
    await lead.emit(turnStarted('lead-1', notice.commandId), turnCompleted('lead-1'));
    okOf(
      await lead.ask({ op: 'message_worker', workerSessionId: worker.sessionId, text: 'Go on.' }),
      'message_worker',
    );
    const next = await attached.nextPrompt();
    await attached.emit(userMessage(next), turnStarted('t2', next.commandId), turnCompleted('t2'));
    expect((await lead.nextPrompt()).source).toEqual({
      kind: 'worker_waiting',
      sessionId: worker.sessionId,
      title: 'speed-trap',
      reason: 'idle',
      notificationId: null,
    });
    expect(await notices(lead.sessionId)).toHaveLength(2);
  });

  it('does not tell an idle worker that has a prompt queued', async () => {
    const { lead } = await startOrchestrator();
    const worker = await spawn(lead);
    const attached = await startWorker(worker);
    const first = await attached.nextPrompt();
    okOf(
      await lead.ask({
        op: 'message_worker',
        workerSessionId: worker.sessionId,
        text: 'Then this.',
      }),
      'message_worker',
    );
    const second = await attached.nextPrompt();
    // Accepted by the runner and queued behind the running turn.
    await attached.emit(
      userMessage(first),
      userMessage(second),
      turnStarted('t1', first.commandId),
      turnCompleted('t1'),
    );
    await settled();
    expect(await notices(lead.sessionId)).toEqual([]);
    await attached.emit(turnStarted('t2', second.commandId), turnCompleted('t2'));
    expect((await lead.nextPrompt()).source).toMatchObject({ reason: 'idle' });

    // A prompt stored and not delivered yet counts as queued too.
    okOf(
      await lead.ask({
        op: 'message_worker',
        workerSessionId: worker.sessionId,
        text: 'And this.',
      }),
      'message_worker',
    );
    await attached.emit(turnStarted('t3'), turnCompleted('t3'));
    await settled();
    expect(await notices(lead.sessionId)).toHaveLength(1);
  });

  it('tells a failure, of a turn or of the session', async () => {
    const { lead } = await startOrchestrator();
    const failing = await spawn(lead, { title: 'failing turn' });
    const attached = await startWorker(failing);
    const first = await attached.nextPrompt();
    await attached.emit(
      userMessage(first),
      turnStarted('t1', first.commandId),
      turnCompleted('t1', 'error'),
    );
    expect((await lead.nextPrompt()).source).toEqual({
      kind: 'worker_waiting',
      sessionId: failing.sessionId,
      title: 'failing turn',
      reason: 'failed',
      notificationId: null,
    });

    // The sandbox dies: the server writes the event, and the link sees it too.
    const crashing = await spawn(lead, { title: 'crashing sandbox' });
    const crashed = await startWorker(crashing);
    provider.states.set(crashed.runner.sandboxId, {
      status: 'exited',
      exitCode: 137,
      oomKilled: true,
      error: null,
      startedAt: null,
      finishedAt: null,
    });
    await server.app.get(SandboxesService).monitorTick();
    await waitForStatus(crashing.sessionId, 'crashed');
    expect((await lead.nextPrompt()).source).toMatchObject({
      sessionId: crashing.sessionId,
      reason: 'failed',
    });
  });

  it('tells the parent when a recovered worker lost its turn', async () => {
    const { lead } = await startOrchestrator();
    const worker = await spawn(lead, { title: 'recovering worker' });
    const capabilities = [...CAPABILITIES, SESSION_RECOVERY_CAPABILITY, 'redaction.stream'];
    const started = await startWorker(worker, capabilities);
    const prompt = await started.nextPrompt();
    const readOutput = async () =>
      okOf(
        await lead.ask({
          op: 'read_worker_output',
          workerSessionId: worker.sessionId,
          maxChars: 1000,
        }),
        'read_worker_output',
      );
    await started.emit(
      userMessage(prompt),
      turnStarted('interrupted', prompt.commandId),
      assistant('interrupted', 'saved', 'Saved output.'),
      permissionRequested('interrupted', 'abandoned', 'Run the lost turn?'),
    );
    const needsInput = await lead.nextPrompt();
    expect(needsInput.source).toMatchObject({ kind: 'worker_waiting', reason: 'needs_input' });
    expect((await readOutput()).entries).toContainEqual(
      expect.objectContaining({ kind: 'permission', text: 'Run the lost turn?' }),
    );
    await lead.emit(
      userMessage(needsInput),
      turnStarted('notice', needsInput.commandId),
      turnCompleted('notice'),
    );

    const { sandboxId } = started.runner;
    const replacement = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
    cleanups.push(() => replacement.close());
    await replacement.connect([], capabilities, [worker.sessionId]);
    const command = await replacement.nextCommand('session.attach');
    expect(command.recovery).toBe(true);
    const waiting = server.app.get(WorkerWaitingService);
    await waiting.sweep();
    await waitFor(async () => {
      const cursor = await db
        .selectFrom('orchestrator_worker_cursors')
        .select('checked_seq')
        .where('worker_session_id', '=', worker.sessionId)
        .executeTakeFirst();
      return cursor?.checked_seq === command.nextSeq - 1 ? true : undefined;
    }, 'saved cursor at the recovery marker');
    expect(await notices(lead.sessionId)).toEqual([needsInput.source]);

    const resumed = new Attached(replacement, worker.sessionId, command);
    await resumed.emit(...ready);
    const notice = await lead.nextPrompt();
    expect(notice.source).toMatchObject({
      kind: 'worker_waiting',
      sessionId: worker.sessionId,
      reason: 'failed',
    });
    expect(notice.text).toContain('recovered after losing its runner buffer');
    const { entries } = await readOutput();
    expect(entries).toContainEqual(
      expect.objectContaining({ kind: 'assistant', text: 'Saved output.' }),
    );
    expect(entries.filter((entry) => entry.kind === 'permission')).toEqual([]);
    await waiting.sweep();
    await settled();
    expect(await notices(lead.sessionId)).toEqual([needsInput.source, notice.source]);
  });

  it('tells about a worker the user gave the orchestrator as its parent', async () => {
    const { project, lead } = await startOrchestrator();
    const adopted = await start(
      await createSession({
        name: 'adopted',
        projectId: project.id,
        parentSessionId: lead.sessionId,
      }),
    );
    await api.json('POST', `/api/sessions/${adopted.sessionId}/prompts`, { text: 'Do it' });
    const prompt = await adopted.nextPrompt();
    await adopted.emit(
      userMessage(prompt),
      turnStarted('t1', prompt.commandId),
      turnCompleted('t1'),
    );
    expect((await lead.nextPrompt()).source).toMatchObject({
      kind: 'worker_waiting',
      sessionId: adopted.sessionId,
      title: 'adopted',
      reason: 'idle',
    });
  });

  it('tells nothing to an orchestrator that cannot take the notice', async () => {
    const wait = async (attached: Attached): Promise<void> => {
      const first = await attached.nextPrompt();
      await attached.emit(
        userMessage(first),
        turnStarted('t1', first.commandId),
        permissionRequested('t1', 'r1'),
      );
      await settled();
    };

    // Its runner did not announce `orchestrator.prompts`.
    const { lead: legacy } = await startOrchestrator({}, ['prompt.source', 'orchestrator.tools']);
    await currentRunnerAnnounces();
    await wait(await startWorker(await spawn(legacy)));
    expect(await notices(legacy.sessionId)).toEqual([]);

    // Its stop was requested.
    const { lead: stopping } = await startOrchestrator();
    const orphan = await startWorker(await spawn(stopping));
    await api.json('POST', `/api/sessions/${stopping.sessionId}/stop`);
    await wait(orphan);
    expect(await notices(stopping.sessionId)).toEqual([]);

    // The parent is not an orchestrator session.
    const project = await createProject();
    const parent = await start(await createSession({ name: 'parent', projectId: project.id }));
    const child = await start(
      await createSession({
        name: 'child',
        projectId: project.id,
        parentSessionId: parent.sessionId,
      }),
    );
    await api.json('POST', `/api/sessions/${child.sessionId}/prompts`, { text: 'Do it' });
    await wait(child);
    expect(await promptCommands(parent.sessionId)).toEqual([]);

    // The change is dropped, not kept for later: a runner that knows the
    // source and connects afterwards is told about the next change only.
    await legacy.runner.close();
    const runner = new FakeRunner(
      server.url,
      legacy.runner.sandboxId,
      provider.tokenOf(legacy.runner.sandboxId),
    );
    cleanups.push(() => runner.close());
    await runner.connect([{ sessionId: legacy.sessionId, lastSeq: legacy.lastSeq }], CAPABILITIES);
    await server.app.get(WorkerWaitingService).sweep();
    await settled();
    expect(await notices(legacy.sessionId)).toEqual([]);
  });

  it('finds a waiting worker after a lost signal, and after a restart', async () => {
    const { lead } = await startOrchestrator();
    /** Stores events as a commit whose signal never came: the rows only. */
    const storeSilently = async (
      attached: Attached,
      status: SessionStatus,
      activity: SessionSummary['activity'],
      bodies: EventBody[],
    ): Promise<void> => {
      let seq = attached.lastSeq;
      await db
        .insertInto('session_events')
        .values(
          bodies.map((body) => ({
            session_id: attached.sessionId,
            seq: ++seq,
            type: body.type,
            payload: JSON.stringify(body.payload),
            created_at: new Date().toISOString(),
          })),
        )
        .execute();
      await db
        .updateTable('sessions')
        .set({ last_seq: seq, status, activity })
        .where('id', '=', attached.sessionId)
        .execute();
    };

    const lost = await spawn(lead, { title: 'lost signal' });
    const attached = await startWorker(lost);
    const first = await attached.nextPrompt();
    await settled();
    await storeSilently(attached, 'waiting_permission', 'needs_input', [
      userMessage(first),
      turnStarted('t1', first.commandId),
      permissionRequested('t1', 'r1'),
    ]);
    await settled();
    expect(await notices(lead.sessionId)).toEqual([]);
    // The sweep reads the rows: the worker's log is ahead of what was checked.
    await server.app.get(WorkerWaitingService).sweep();
    await settled();
    expect(await notices(lead.sessionId)).toMatchObject([
      { sessionId: lost.sessionId, reason: 'needs_input' },
    ]);
    // Checked once: another sweep tells nothing more.
    await server.app.get(WorkerWaitingService).sweep();
    await settled();
    expect(await notices(lead.sessionId)).toHaveLength(1);

    const beforeRestart = await spawn(lead, { title: 'before a restart' });
    const restarted = await startWorker(beforeRestart);
    const prompt = await restarted.nextPrompt();
    await settled();
    await storeSilently(restarted, 'ready', 'failed', [
      userMessage(prompt),
      turnStarted('t1', prompt.commandId),
      turnCompleted('t1', 'error'),
    ]);
    const leadId = lead.sessionId;
    await restartServer();
    // The server that starts checks what changed while none ran.
    await waitFor(
      async () => ((await notices(leadId)).length === 2 ? true : undefined),
      'the notice after the restart',
    );
    expect((await notices(leadId))[1]).toMatchObject({
      sessionId: beforeRestart.sessionId,
      title: 'before a restart',
      reason: 'failed',
    });
  });
});
