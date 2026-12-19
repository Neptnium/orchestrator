import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AgentCredentialVariable,
  AgentDriverId,
  ModelGatewayGrant,
  RunnerCommand,
  SessionEvent,
} from '@app/protocol';
import { expect, inject, vi } from 'vitest';
import type { BrowserOverrides } from '../src/browser/browser-manager.js';
import { DEFAULT_AGENT_DEADLINES, type RunnerConfig } from '../src/config.js';
import { DriverUnavailableError } from '../src/drivers/agent-process.js';
import { createDriver, type DriverFactory } from '../src/drivers/registry.js';
import { createLogger, type LogLevel } from '../src/log.js';
import { Runner, type RunnerOptions } from '../src/runner.js';
import { SessionStore } from '../src/store/session-store.js';
import { type CredentialAnswer, FakeServer, ServerStorage } from './fake-server.js';
import { sealForTest, testSandboxKey } from './seal-agent-credential.js';

export const TOKEN = 'test-runner-token';

// Default driver factory of test runners: the fake driver only. Real drivers
// are reported unavailable, so no test can start a real agent CLI (F24).
export const fakeOnlyDriverFactory: DriverFactory = (id, options) => {
  if (id !== 'fake') throw new DriverUnavailableError(id, 'real agent CLIs never run in tests');
  return createDriver(id, options);
};

// Fake driver speed in tests: a full turn takes about 0.3 s.
export const TEST_SPEED = Number(process.env.TEST_FAKE_SPEED ?? '0.02');

export const testLog = createLogger((process.env.TEST_LOG_LEVEL ?? 'silent') as LogLevel);

// Reads unacknowledged events from disk for test assertions.
export async function readBufferedEvents(store: SessionStore): Promise<SessionEvent[]> {
  const { ackedSeq } = store.state;
  const events: SessionEvent[] = [];
  let offset = store.replayOffset(ackedSeq);
  while (offset < store.logEnd) {
    const page = await store.readPage(offset, testLog);
    if (page.nextOffset === offset) break;
    events.push(...page.events.filter((event) => event.seq > ackedSeq));
    offset = page.nextOffset;
  }
  return events;
}

// Polls until `predicate` holds.
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function attachCommand(
  sessionId: string,
  options: {
    driver?: AgentDriverId;
    repoUrl?: string | null;
    branch?: string;
    baseBranch?: string;
  } = {},
): Extract<RunnerCommand, { kind: 'session.attach' }> {
  return {
    kind: 'session.attach',
    commandId: randomUUID(),
    sessionId,
    name: 'test session',
    driver: options.driver ?? 'fake',
    repoUrl: options.repoUrl ?? null,
    nextSeq: 2,
    ...(options.branch === undefined ? {} : { branch: options.branch }),
    ...(options.baseBranch === undefined ? {} : { baseBranch: options.baseBranch }),
  };
}

export function promptCommand(
  sessionId: string,
  text = 'Add a health check',
): Extract<RunnerCommand, { kind: 'session.prompt' }> {
  return { kind: 'session.prompt', commandId: randomUUID(), sessionId, text };
}

export function permissionCommand(
  sessionId: string,
  requestId: string,
  decision: 'allow' | 'deny',
): RunnerCommand {
  return {
    kind: 'session.permission',
    commandId: randomUUID(),
    sessionId,
    requestId,
    decision,
    optionId: decision,
  };
}

/**
 * One fake server (restartable on the same port with the same storage),
 * a temp data dir and the runners started on it.
 */
export class Harness {
  readonly storage = new ServerStorage();
  readonly sandboxId = randomUUID();
  /** The sandbox's agent credential key, as the server creates it for a container. */
  readonly credentialKey = testSandboxKey();
  server!: FakeServer;
  dataDir!: string;
  private port = 0;
  private readonly runners = new Set<Runner>();

  static async create(
    options: { pingIntervalMs?: number; silent?: boolean; pathPrefix?: string } = {},
  ): Promise<Harness> {
    const harness = new Harness();
    harness.dataDir = await mkdtemp(join(tmpdir(), 'orch-runner-test-'));
    harness.server = await FakeServer.start({
      storage: harness.storage,
      token: TOKEN,
      sandboxId: harness.sandboxId,
      pathPrefix: options.pathPrefix ?? '',
      pingIntervalMs: options.pingIntervalMs ?? 0,
      silent: options.silent ?? false,
    });
    harness.port = harness.server.port;
    return harness;
  }

  config(overrides: Partial<RunnerConfig> = {}): RunnerConfig {
    return {
      serverUrl: `ws://127.0.0.1:${this.port}${this.server.pathPrefix}`,
      sandboxId: this.sandboxId,
      runnerToken: TOKEN,
      agentCredentialKey: this.credentialKey.privateKey,
      dataDir: this.dataDir,
      fakeSpeed: TEST_SPEED,
      logLevel: 'silent',
      ...DEFAULT_AGENT_DEADLINES,
      ...overrides,
    };
  }

  async startRunner(
    options: {
      config?: Partial<RunnerConfig>;
      driverFactory?: DriverFactory;
      deadConnectionTimeoutMs?: number;
      // Wait until the runner said hello (and got its welcome); default true.
      awaitWelcome?: boolean;
      // Git and tool overrides; the tools bundled by test/global-setup.ts by default.
      git?: RunnerOptions['git'];
      log?: RunnerOptions['log'];
      // Browser launcher, binary and delays; by default no browser (see below).
      browser?: BrowserOverrides;
    } = {},
  ): Promise<Runner> {
    const hellos = this.storage.hellos.length;
    const runner = new Runner({
      config: this.config(options.config),
      log: options.log ?? testLog,
      git: {
        ...options.git,
        tools: { toolsPath: inject('toolsPath'), ...options.git?.tools },
      },
      driverFactory: options.driverFactory ?? fakeOnlyDriverFactory,
      storageRetry: { initialDelayMs: 20, maxDelayMs: 200 },
      // No test starts the browser installed on the machine by accident: only
      // the browser tests give a binary (a real one or the fake endpoint's).
      browser: options.browser ?? { executable: null },
      timings: {
        reconnectInitialDelayMs: 50,
        reconnectMaxDelayMs: 200,
        ...(options.deadConnectionTimeoutMs
          ? { deadConnectionTimeoutMs: options.deadConnectionTimeoutMs }
          : {}),
      },
    });
    this.runners.add(runner);
    await runner.start();
    if (options.awaitWelcome ?? true) {
      // The fake server answers hello with welcome synchronously.
      await waitFor(() => this.storage.hellos.length > hellos, 'hello');
    }
    return runner;
  }

  async stopRunner(runner: Runner): Promise<void> {
    await runner.stop();
    this.runners.delete(runner);
  }

  // Stops the server, waits, and starts a new one on the same port with the same storage.
  async restartServer(downMs: number, options: { commitEvents?: boolean } = {}): Promise<void> {
    const { pathPrefix, workerUpdates } = this.server;
    await this.server.close();
    await delay(downMs);
    this.server = await FakeServer.start({
      storage: this.storage,
      token: TOKEN,
      sandboxId: this.sandboxId,
      port: this.port,
      pathPrefix,
      pingIntervalMs: 0,
      commitEvents: options.commitEvents ?? true,
    });
    this.server.workerUpdates = workerUpdates;
  }

  // Sends an attach command and waits for `session.ready`.
  async attach(sessionId: string, options: { driver?: AgentDriverId } = {}): Promise<void> {
    this.server.sendCommand(attachCommand(sessionId, options));
    await waitFor(
      () =>
        this.storage.ofType(sessionId, 'session.ready').length === 1 &&
        this.storage.ofType(sessionId, 'agent.models').length === 1,
      'session.ready and agent.models',
    );
  }

  // Waits (10 s by default) for the n-th stored event of a type and returns it.
  async nth<T extends SessionEvent['type']>(
    sessionId: string,
    type: T,
    n = 1,
    timeoutMs?: number,
  ): Promise<Extract<SessionEvent, { type: T }>> {
    await waitFor(
      () => this.storage.ofType(sessionId, type).length >= n,
      `${n} × ${type}`,
      timeoutMs,
    );
    return this.storage.ofType(sessionId, type)[n - 1]!;
  }

  // An agent credential answer sealed to this sandbox's key.
  sealedCredential(
    sessionId: string,
    requestId: string,
    variables: AgentCredentialVariable[],
    modelGateway?: ModelGatewayGrant,
  ): CredentialAnswer {
    return {
      status: 200,
      body: {
        requestId,
        sealed: sealForTest(
          this.credentialKey.publicKey,
          sessionId,
          requestId,
          variables,
          modelGateway,
        ),
      },
    };
  }

  async cleanup(): Promise<void> {
    for (const runner of this.runners) await runner.stop();
    await this.server.close();
    await rm(this.dataDir, { recursive: true, force: true });
  }
}

// Asserts the stored log of a session is complete: seq 1..N without gaps,
// nothing received out of order, no invalid frames.
export function expectCompleteLog(storage: ServerStorage, sessionId: string): SessionEvent[] {
  const events = storage.list(sessionId);
  expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
  expect(storage.lastContiguous(sessionId)).toBe(events.length);
  expect(storage.protocolErrors).toEqual([]);
  expect(storage.gapReceipts).toBe(0);
  return events;
}

// Makes the first record of a prompt command fail (a full disk while saving
// the state). Returns how many records failed so far.
//
// The store stages the receipt with the queued prompt. This fails the save
// requested by the record without discarding changes a separate save may
// already be about to persist.
export function failPromptRecordOnce(): () => number {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the store as `this`
  const record = SessionStore.prototype.recordCommand;
  let failures = 0;
  vi.spyOn(SessionStore.prototype, 'recordCommand').mockImplementation(function (
    this: SessionStore,
    commandId,
  ) {
    if (failures === 0 && this.state.queuedPrompts.length > 0) {
      failures += 1;
      vi.spyOn(this, 'save').mockRejectedValueOnce(new Error('synthetic ENOSPC'));
    }
    return record.call(this, commandId);
  });
  return () => failures;
}

// Types of a session's stored events, in order.
export function typesOf(storage: ServerStorage, sessionId: string): string[] {
  return storage.list(sessionId).map((event) => event.type);
}
