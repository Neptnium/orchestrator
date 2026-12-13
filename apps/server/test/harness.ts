import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type EventBody,
  type OrchestratorToolRequest,
  type OrchestratorToolResult,
  parseServerMessage,
  PROTOCOL_VERSION,
  RUNNER_WS_PATH,
  SANDBOX_RUNNER_EPOCH,
  SANDBOX_RUNNER_EPOCH_HEADER,
  type RunnerCommand,
  type RunnerMessage,
  type ServerMessage,
  type SessionDetail,
  type SessionEvent,
  SessionReviewsSchema,
  type SessionReviews,
} from '@app/protocol';
import pg from 'pg';
import { inject } from 'vitest';
import WebSocket from 'ws';
import type { AutomationClock } from '../src/automations/automation-schedules.service.js';
import { JsonLogger } from '../src/common/logger.js';
import { type AppConfig, loadConfig } from '../src/config/config.js';
import type {
  ListedSandbox,
  SandboxHandle,
  SandboxProvider,
  SandboxSpec,
  SandboxState,
} from '../src/sandbox/sandbox-provider.js';
import { type RunningServer, startServer } from '../src/server.js';

/** Declares a current image on a scripted runner's request. */
export const RUNNER_EPOCH_HEADERS = { [SANDBOX_RUNNER_EPOCH_HEADER]: SANDBOX_RUNNER_EPOCH };

export const ADMIN_EMAIL = 'admin@example.com';
export const ADMIN_PASSWORD = 'test-password-1';

/** Creates a fresh database on the test server; returns its URL and a drop function. */
export async function createTestDatabase(): Promise<{ url: string; drop: () => Promise<void> }> {
  const adminUrl = inject('adminDatabaseUrl');
  const name = `orch_t_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    drop: async () => {
      const client = new pg.Client({ connectionString: adminUrl });
      await client.connect();
      await client.query(`drop database if exists ${name} with (force)`);
      await client.end();
    },
  };
}

/** Configuration for a test server on a random port. */
export function testConfig(databaseUrl: string, overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({
    ORCH_DATABASE_URL: databaseUrl,
    ORCH_LISTEN_HOST: '127.0.0.1',
    ORCH_LISTEN_PORT: '0',
    ORCH_RUNNER_TLS_MODE: 'off',
    ORCH_LOG_LEVEL: 'error',
    ORCH_ADMIN_EMAIL: ADMIN_EMAIL,
    ORCH_ADMIN_PASSWORD: ADMIN_PASSWORD,
    ORCH_BLOB_DIR: mkdtempSync(join(tmpdir(), 'orch-blobs-')),
    ORCH_WEB_DIST: join(tmpdir(), 'orch-no-web-dist'),
    ORCH_MONITOR_INTERVAL_MS: '200',
    ORCH_STOP_TIMEOUT_SECONDS: '3',
    ORCH_TOOL_OUTPUT_INLINE_BYTES: '1024',
    ORCH_MAX_SANDBOXES: '100',
    // No test reaches the network: projects default to `main`.
    ORCH_REPO_HEAD_LOOKUP: 'false',
    ...overrides,
  });
}

/** Starts a server with the given provider. */
export function startTestServer(
  config: AppConfig,
  provider: SandboxProvider,
  automationClock?: AutomationClock,
): Promise<RunningServer> {
  return startServer(config, provider, new JsonLogger(config.logLevel), undefined, automationClock);
}

/**
 * In-memory {@link SandboxProvider}: records specs (including the runner
 * token from the env) and lets tests set the observed state.
 */
export class StubSandboxProvider implements SandboxProvider {
  readonly name = 'stub';
  readonly specs = new Map<string, SandboxSpec>();
  readonly states = new Map<string, SandboxState>();
  readonly removed: { sandboxId: string; removeVolume: boolean }[] = [];
  failCreateWith: Error | null = null;
  readonly imageRefusals = new Map<string, Error>();
  runnerAddress = '127.0.0.1';

  resolveRunnerImage(reference: string): Promise<string> {
    const refusal = this.imageRefusals.get(reference);
    return refusal === undefined ? Promise.resolve(reference) : Promise.reject(refusal);
  }

  create(spec: SandboxSpec): Promise<SandboxHandle> {
    if (this.failCreateWith !== null) return Promise.reject(this.failCreateWith);
    this.specs.set(spec.sandboxId, spec);
    this.states.set(spec.sandboxId, state('created'));
    return Promise.resolve({
      sandboxId: spec.sandboxId,
      providerRef: `stub-${spec.sandboxId}`,
      volumeRef: `stub-${spec.sandboxId}-data`,
    });
  }

  start(sandboxId: string): Promise<void> {
    if (this.states.has(sandboxId)) this.states.set(sandboxId, state('running'));
    return Promise.resolve();
  }

  stop(sandboxId: string): Promise<void> {
    if (this.states.has(sandboxId)) this.states.set(sandboxId, { ...state('exited'), exitCode: 0 });
    return Promise.resolve();
  }

  readonly resizes: { sandboxId: string; cpus: number; memoryBytes: number }[] = [];

  resize(
    sandboxId: string,
    limits: Pick<SandboxSpec['resources'], 'cpus' | 'memoryBytes'>,
  ): Promise<'applied'> {
    this.resizes.push({ sandboxId, ...limits });
    return Promise.resolve('applied');
  }

  inspect(sandboxId: string): Promise<SandboxState> {
    return Promise.resolve(this.states.get(sandboxId) ?? state('missing'));
  }

  /** Mimics the address of the running sandbox provisioned with the token. */
  runnerAddresses(sandboxId: string, token: string): Promise<string[]> {
    const running = this.states.get(sandboxId)?.status === 'running';
    const expectedToken = this.specs.get(sandboxId)?.env.ORCH_RUNNER_TOKEN;
    return Promise.resolve(running && expectedToken === token ? [this.runnerAddress] : []);
  }

  /**
   * Sandbox ids by their address on the restricted network, as a test sets
   * them; the sandbox must be running.
   */
  readonly restrictedAddresses = new Map<string, string>();

  checkRestrictedEgress(): Promise<void> {
    return Promise.resolve();
  }

  sandboxAt(address: string): Promise<string | null> {
    const sandboxId = this.restrictedAddresses.get(address);
    return Promise.resolve(
      sandboxId !== undefined && this.states.get(sandboxId)?.status === 'running'
        ? sandboxId
        : null,
    );
  }

  remove(sandboxId: string, options: { removeVolume: boolean }): Promise<void> {
    this.states.delete(sandboxId);
    this.removed.push({ sandboxId, removeVolume: options.removeVolume });
    return Promise.resolve();
  }

  list(): Promise<ListedSandbox[]> {
    return Promise.resolve(
      [...this.states.entries()].map(([sandboxId, s]) => ({
        sandboxId,
        providerRef: `stub-${sandboxId}`,
        state: s,
      })),
    );
  }

  /** Credential volumes removed, by agent account id. */
  readonly removedHomes: string[] = [];
  /** When set, `removeAgentHome` fails (a container still uses the volume). */
  failRemoveHomeWith: Error | null = null;

  removeAgentHome(accountId: string): Promise<void> {
    if (this.failRemoveHomeWith !== null) return Promise.reject(this.failRemoveHomeWith);
    this.removedHomes.push(accountId);
    return Promise.resolve();
  }

  /** Runner token passed to the sandbox at creation. */
  tokenOf(sandboxId: string): string {
    const token = this.specs.get(sandboxId)?.env.ORCH_RUNNER_TOKEN;
    if (token === undefined) throw new Error(`No sandbox ${sandboxId}`);
    return token;
  }
}

function state(status: SandboxState['status']): SandboxState {
  return {
    status,
    exitCode: null,
    oomKilled: false,
    error: null,
    startedAt: null,
    finishedAt: null,
  };
}

/** Polls until `check` returns a non-undefined value. */
export async function waitFor<T>(
  check: () => Promise<T | undefined> | T | undefined,
  what: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(50);
  }
}

/** Minimal API client with a cookie jar of one cookie. */
export class ApiClient {
  private cookie = '';

  constructor(readonly baseUrl: string) {}

  async login(email = ADMIN_EMAIL, password = ADMIN_PASSWORD): Promise<Response> {
    const response = await this.request('POST', '/api/auth/login', { email, password });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie !== null) this.cookie = setCookie.split(';')[0] ?? '';
    return response;
  }

  request(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    return fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(this.cookie === '' ? {} : { cookie: this.cookie }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async json<T>(
    method: string,
    path: string,
    body?: unknown,
    expected = [200, 201, 202],
  ): Promise<T> {
    const response = await this.request(method, path, body);
    const text = await response.text();
    if (!expected.includes(response.status)) {
      throw new Error(`${method} ${path} -> ${response.status.toString()}: ${text}`);
    }
    return (text === '' ? undefined : JSON.parse(text)) as T;
  }

  get cookieHeader(): string {
    return this.cookie;
  }
}

/**
 * Waits for the server to commit the sandbox's runner token and start state.
 * @param api - Authenticated API client.
 * @param sessionId - Session whose sandbox is starting.
 */
export async function waitForSandboxStart(api: ApiClient, sessionId: string): Promise<void> {
  await waitFor(async () => {
    const session = await api.json<SessionDetail>('GET', `/api/sessions/${sessionId}`);
    const status = session.sandbox?.status;
    return status === 'starting' || status === 'running' ? true : undefined;
  }, 'committed sandbox start');
}

/**
 * A scripted runner speaking the real protocol, for server tests. It does
 * not buffer to disk: tests drive resends explicitly.
 */
export class FakeRunner {
  readonly received: ServerMessage[] = [];
  readonly acked = new Map<string, number>();
  closedSessions: string[] = [];
  socket: WebSocket | null = null;
  welcome: Extract<ServerMessage, { type: 'welcome' }> | null = null;
  runnerVersion = 'test';

  constructor(
    private readonly serverUrl: string,
    readonly sandboxId: string,
    private readonly token: string,
    private readonly ca?: string,
  ) {}

  /** Connects and completes hello/welcome. */
  async connect(
    sessions: { sessionId: string; lastSeq: number }[] = [],
    capabilities?: string[],
    recoveryWorkspaces?: string[],
  ): Promise<void> {
    this.welcome = null;
    const socket = new WebSocket(`${this.serverUrl.replace(/^http/, 'ws')}${RUNNER_WS_PATH}`, {
      headers: { ...RUNNER_EPOCH_HEADERS, authorization: `Bearer ${this.token}` },
      ca: this.ca,
    });
    this.socket = socket;
    socket.on('message', (data) => {
      const message = parseServerMessage(Buffer.isBuffer(data) ? data.toString('utf8') : '');
      this.received.push(message);
      if (message.type === 'welcome') {
        this.welcome = message;
        this.closedSessions = message.closed;
        for (const entry of message.acked) this.acked.set(entry.sessionId, entry.lastSeq);
      }
      if (message.type === 'ack') this.acked.set(message.sessionId, message.upToSeq);
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => {
        resolve();
      });
      socket.once('error', reject);
      socket.once('unexpected-response', (_req, res) => {
        reject(new Error(`HTTP ${String(res.statusCode)}`));
      });
    });
    this.send({
      type: 'hello',
      protocolVersion: PROTOCOL_VERSION,
      sandboxId: this.sandboxId,
      runnerVersion: this.runnerVersion,
      sessions,
      capabilities,
      recoveryWorkspaces,
    });
    await waitFor(() => this.welcome ?? undefined, 'welcome');
  }

  send(message: RunnerMessage): void {
    this.socket?.send(JSON.stringify(message));
  }

  /** Sends a text frame as it is, for frames the protocol's schemas refuse. */
  sendRaw(frame: string): void {
    this.socket?.send(frame);
  }

  /**
   * Sends a tool request of an orchestrator's agent and waits for its answer.
   * Pass the `requestId` of an earlier call to repeat that request.
   */
  async orchestrate(
    sessionId: string,
    request: OrchestratorToolRequest,
    requestId: string = randomUUID(),
  ): Promise<OrchestratorToolResult> {
    this.send({ type: 'orchestrator.request', requestId, sessionId, request });
    return this.orchestratorResult(requestId);
  }

  /** Waits for the `orchestrator.response` of a request, consumes it and returns its result. */
  orchestratorResult(requestId: string, timeoutMs = 10_000): Promise<OrchestratorToolResult> {
    return waitFor(
      () => {
        const index = this.received.findIndex(
          (m) => m.type === 'orchestrator.response' && m.requestId === requestId,
        );
        if (index < 0) return undefined;
        const [message] = this.received.splice(index, 1);
        return message?.type === 'orchestrator.response' ? message.result : undefined;
      },
      `orchestrator.response ${requestId}`,
      timeoutMs,
    );
  }

  /** Waits for a command of a kind not yet consumed, acks it, and returns it. */
  async nextCommand<K extends RunnerCommand['kind']>(
    kind: K,
    timeoutMs = 10_000,
  ): Promise<Extract<RunnerCommand, { kind: K }>> {
    const command = await waitFor(
      () => {
        const index = this.received.findIndex(
          (m) => m.type === 'command' && m.command.kind === kind,
        );
        if (index < 0) return undefined;
        const [message] = this.received.splice(index, 1);
        return message?.type === 'command' ? message.command : undefined;
      },
      `command ${kind}`,
      timeoutMs,
    );
    this.send({ type: 'command.ack', commandId: command.commandId });
    return command as Extract<RunnerCommand, { kind: K }>;
  }

  /** Sends numbered events and waits for their ack. */
  async emit(sessionId: string, fromSeq: number, bodies: EventBody[]): Promise<SessionEvent[]> {
    const events: SessionEvent[] = bodies.map((body, index) => ({
      ...body,
      seq: fromSeq + index,
      ts: new Date().toISOString(),
    }));
    this.send({ type: 'events', sessionId, events });
    const last = events.at(-1)?.seq ?? fromSeq;
    await waitFor(
      () =>
        (this.acked.get(sessionId) ?? 0) >= last || this.isClosed(sessionId) ? true : undefined,
      `ack of seq ${last.toString()}`,
    );
    return events;
  }

  isClosed(sessionId: string): boolean {
    return this.received.some((m) => m.type === 'session.closed' && m.sessionId === sessionId);
  }

  async close(): Promise<void> {
    const socket = this.socket;
    if (socket === null || socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      socket.once('close', () => {
        resolve();
      });
      socket.close();
    });
  }
}

/** Reads an SSE stream with fetch, collecting frames. */
export class SseReader {
  readonly events: SessionEvent[] = [];
  readonly reviews: SessionReviews[] = [];
  readonly statuses: { status: string; sandbox: { runnerConnected: boolean } | null }[] = [];
  /** Data of every `pull-request` frame: a `PullRequestDetail`, or null. */
  readonly pullRequests: unknown[] = [];
  private readonly controller = new AbortController();
  private done: Promise<void> = Promise.resolve();
  private receivedEnd = false;

  /** Whether the server ended the stream without a client abort or read error. */
  get ended(): boolean {
    return this.receivedEnd;
  }

  async open(url: string, cookie: string, lastEventId?: number): Promise<void> {
    const response = await fetch(url, {
      headers: {
        cookie,
        accept: 'text/event-stream',
        ...(lastEventId === undefined ? {} : { 'last-event-id': lastEventId.toString() }),
      },
      signal: this.controller.signal,
    });
    if (response.status !== 200 || response.body === null) {
      throw new Error(`SSE open failed: ${response.status.toString()}`);
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    this.done = (async () => {
      let buffer = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            this.receivedEnd = true;
            return;
          }
          buffer += value;
          let index: number;
          while ((index = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            this.handle(frame);
          }
        }
      } catch {
        // aborted
      }
    })();
  }

  private handle(frame: string): void {
    let event = 'message';
    let data = '';
    for (const line of frame.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice(7);
      else if (line.startsWith('data: ')) data += line.slice(6);
    }
    if (data === '') return;
    if (event === 'session-event') this.events.push(JSON.parse(data) as SessionEvent);
    if (event === 'reviews') this.reviews.push(SessionReviewsSchema.parse(JSON.parse(data)));
    if (event === 'status') this.statuses.push(JSON.parse(data) as SseReader['statuses'][number]);
    if (event === 'pull-request') this.pullRequests.push(JSON.parse(data));
  }

  async close(): Promise<void> {
    this.controller.abort();
    await this.done;
  }
}

/** One frame of the project stream, with its arrival time. */
export interface ProjectStreamFrame {
  event: string;
  data: unknown;
  at: number;
}

/** Reads `GET /api/projects/:scope/stream` with fetch, collecting frames. */
export class ProjectSseReader {
  readonly frames: ProjectStreamFrame[] = [];
  ended = false;
  private readonly controller = new AbortController();
  private done: Promise<void> = Promise.resolve();

  async open(url: string, cookie: string): Promise<void> {
    const response = await fetch(url, {
      headers: { cookie, accept: 'text/event-stream' },
      signal: this.controller.signal,
    });
    if (response.status !== 200 || response.body === null) {
      throw new Error(`SSE open failed: ${response.status.toString()}`);
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    this.done = (async () => {
      let buffer = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            this.ended = true;
            return;
          }
          buffer += value;
          let index: number;
          while ((index = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            let event = 'message';
            let data = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith('event: ')) event = line.slice(7);
              else if (line.startsWith('data: ')) data += line.slice(6);
            }
            if (data !== '') this.frames.push({ event, data: JSON.parse(data), at: Date.now() });
          }
        }
      } catch {
        // aborted
      }
    })();
  }

  /** Data of every frame of one event name, in arrival order. */
  of<T>(event: string): T[] {
    return this.frames.filter((frame) => frame.event === event).map((frame) => frame.data as T);
  }

  async close(): Promise<void> {
    this.controller.abort();
    await this.done;
  }
}
