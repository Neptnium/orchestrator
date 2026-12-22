import { randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachCommand, Harness, readBufferedEvents, waitFor } from '../../test/helpers.js';
import { runtimeHarness } from '../../test/runtime-harness.js';
import { createLogger } from '../log.js';
import type {
  DriverAttachment,
  DriverEvent,
  DriverSessionContext,
  PermissionDecision,
  PermissionRequest,
} from './agent-driver.js';
import { AgentProcess } from './agent-process.js';
import { CodexDriver } from './codex-driver.js';

type Message = {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};

const DEVICE_CODE = {
  type: 'chatgptDeviceCode',
  loginId: 'login-1',
  verificationUrl: 'https://example.test/device',
  userCode: 'ABCD-1234',
};

function tokenUsage(
  inputTokens: number,
  outputTokens: number,
  previous = { inputTokens: 0, outputTokens: 0 },
) {
  const breakdown = (inputTokens: number, outputTokens: number) => ({
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    reasoningOutputTokens: 0,
  });
  return {
    last: breakdown(inputTokens, outputTokens),
    total: breakdown(inputTokens + previous.inputTokens, outputTokens + previous.outputTokens),
    modelContextWindow: 256_000,
  };
}

/**
 * Scripted `codex app-server` speaking the v2 protocol over in-memory
 * streams (no `jsonrpc` field, like the real one).
 */
class FakeAppServer {
  readonly toClient = new PassThrough();
  readonly fromClient = new PassThrough();
  readonly received: Message[] = [];
  loggedIn = true;
  beforeLoginModels?: 'error' | 'empty';
  /** `defaultServiceTier` of the default model (none when absent). */
  defaultModelTier?: string;
  approvalDecision: unknown = null;
  accountResponse: unknown;
  loginScript?: (reply: (result: unknown) => void) => void;
  rateLimits: unknown;
  terminals: { itemId: string; processId: string; command: string }[] = [];
  stallTerminalStop = false;
  turnScript?: (reply: (result: unknown) => void) => void;
  private nextServerId = 100;
  private readonly waiting = new Map<number, (result: unknown) => void>();
  private interrupted: (() => void) | null = null;

  constructor(private readonly script: 'normal' | 'slow' = 'normal') {
    createInterface({ input: this.fromClient }).on('line', (line) => {
      void this.onMessage(JSON.parse(line) as Message);
    });
  }

  send(message: object): void {
    this.toClient.write(`${JSON.stringify(message)}\n`);
  }

  notify(method: string, params: object): void {
    this.send({ method, params });
  }

  request(method: string, params: object): Promise<unknown> {
    const id = this.nextServerId++;
    this.send({ id, method, params });
    return new Promise((resolve) => this.waiting.set(id, resolve));
  }

  private async onMessage(message: Message): Promise<void> {
    this.received.push(message);
    if (message.method === undefined && typeof message.id === 'number') {
      this.waiting.get(message.id)?.(message.result ?? message.error);
      return;
    }
    const reply = (result: unknown) => {
      this.send({ id: message.id, result });
    };
    switch (message.method) {
      case 'initialize':
        reply({
          userAgent: 'fake/1.0',
          codexHome: '/tmp',
          platformFamily: 'unix',
          platformOs: 'linux',
        });
        return;
      case 'account/read':
        reply(
          this.accountResponse ?? {
            account: this.loggedIn ? { type: 'chatgpt', email: 'x@y' } : null,
            requiresOpenaiAuth: true,
          },
        );
        return;
      case 'account/rateLimits/read':
        reply(this.rateLimits ?? { rateLimits: {} });
        return;
      case 'thread/backgroundTerminals/list': {
        const secondPage = message.params?.cursor === 'next';
        reply({
          data: secondPage ? this.terminals.slice(1) : this.terminals.slice(0, 1),
          nextCursor: !secondPage && this.terminals.length > 1 ? 'next' : null,
        });
        return;
      }
      case 'thread/backgroundTerminals/terminate': {
        if (this.stallTerminalStop) return;
        const terminal = this.terminals.find(
          ({ processId }) => processId === message.params?.processId,
        );
        this.terminals = this.terminals.filter(
          ({ processId }) => processId !== message.params?.processId,
        );
        reply({ terminated: terminal !== undefined });
        return;
      }
      case 'account/login/start':
        if (this.loginScript !== undefined) {
          this.loginScript(reply);
          return;
        }
        reply(DEVICE_CODE);
        setTimeout(() => {
          this.loggedIn = true;
          this.notify('account/login/completed', {
            loginId: 'login-1',
            success: true,
            error: null,
          });
        }, 20);
        return;
      case 'account/login/cancel':
        reply({ status: 'canceled' });
        return;
      case 'thread/resume':
      case 'thread/start':
        reply({ thread: { id: 'thr-1' }, model: 'test-default', reasoningEffort: 'medium' });
        return;
      case 'model/list': {
        if (!this.loggedIn && this.beforeLoginModels !== undefined) {
          if (this.beforeLoginModels === 'empty') {
            reply({ data: [], nextCursor: null });
          } else {
            this.send({ id: message.id, error: { code: -32001, message: 'login required' } });
          }
          return;
        }
        const secondPage = (message.params as { cursor?: string }).cursor === 'next';
        reply({
          data: [
            {
              id: 'catalog-row',
              model: secondPage ? 'test-reasoning' : 'test-default',
              displayName: secondPage ? 'Reasoning' : 'Default',
              isDefault: !secondPage,
              hidden: false,
              defaultReasoningEffort: secondPage ? 'high' : 'medium',
              supportedReasoningEfforts: (secondPage ? ['none', 'high', 'xhigh'] : ['medium']).map(
                (reasoningEffort) => ({ reasoningEffort }),
              ),
              // Fast mode on the reasoning model only, as `model/list` of 0.179.0 lists it.
              ...(secondPage
                ? {
                    serviceTiers: [
                      { id: 'priority', name: 'Fast', description: '2x speed, increased usage' },
                    ],
                    additionalSpeedTiers: ['fast'],
                    defaultServiceTier: null,
                  }
                : this.defaultModelTier === undefined
                  ? {}
                  : {
                      serviceTiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed' }],
                      defaultServiceTier: this.defaultModelTier,
                    }),
            },
          ],
          nextCursor: secondPage ? null : 'next',
        });
        return;
      }
      case 'turn/interrupt':
        reply({});
        this.interrupted?.();
        return;
      case 'turn/start':
        if (this.turnScript !== undefined) {
          this.turnScript(reply);
          return;
        }
        reply({ turn: { id: 'turn-1', status: 'inProgress', items: [], error: null } });
        await this.runTurn();
        return;
      default:
        this.send({ id: message.id, error: { code: -32601, message: 'unknown method' } });
    }
  }

  private async runTurn(): Promise<void> {
    const base = { threadId: 'thr-1', turnId: 'turn-1' };
    this.notify('turn/started', {
      threadId: 'thr-1',
      turn: { id: 'turn-1', status: 'inProgress' },
    });
    if (this.script === 'slow') {
      this.notify('item/agentMessage/delta', { ...base, itemId: 'msg-0', delta: 'Thinking hard' });
      await new Promise<void>((resolve) => {
        this.interrupted = resolve;
      });
      this.notify('turn/completed', {
        threadId: 'thr-1',
        turn: { id: 'turn-1', status: 'interrupted' },
      });
      return;
    }
    this.notify('item/reasoning/summaryTextDelta', {
      ...base,
      itemId: 'rs-1',
      delta: 'Plan',
      summaryIndex: 0,
    });
    this.notify('item/agentMessage/delta', { ...base, itemId: 'msg-1', delta: 'I will ' });
    this.notify('item/agentMessage/delta', { ...base, itemId: 'msg-1', delta: 'create the file.' });
    const command = {
      type: 'commandExecution',
      id: 'cmd-1',
      command: 'touch hello.txt',
      cwd: '/w',
      status: 'inProgress',
    };
    this.notify('item/started', { ...base, item: command });
    const approval = (await this.request('item/commandExecution/requestApproval', {
      ...base,
      itemId: 'cmd-1',
      command: 'touch hello.txt',
      reason: 'Needs to write a file',
    })) as { decision: string };
    this.approvalDecision = approval.decision;
    const accepted = approval.decision === 'accept' || approval.decision === 'acceptForSession';
    this.notify('item/completed', {
      ...base,
      item: {
        ...command,
        status: accepted ? 'completed' : 'declined',
        aggregatedOutput: accepted ? '' : null,
        exitCode: accepted ? 0 : null,
      },
    });
    // A final message delivered only as a completed item (no deltas).
    this.notify('item/completed', {
      ...base,
      item: { type: 'agentMessage', id: 'msg-2', text: accepted ? 'Done.' : 'Skipped.' },
    });
    this.notify('turn/completed', {
      threadId: 'thr-1',
      turn: { id: 'turn-1', status: 'completed', error: null },
    });
  }
}

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'orch-codex-'));
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

async function runTurn(
  server: FakeAppServer,
  answer: (request: PermissionRequest) => Promise<PermissionDecision>,
  controller = new AbortController(),
  options: {
    process?: AgentProcess;
    onFatal?: DriverSessionContext['onFatal'];
    emit?: DriverSessionContext['emit'];
    browserInstructions?: string;
    conversation?: DriverSessionContext['conversation'];
    mcp?: DriverSessionContext['mcp'];
    attachments?: readonly DriverAttachment[];
  } = {},
) {
  const driver = new CodexDriver(dataDir, {
    connect: () => ({
      input: server.toClient,
      output: server.fromClient,
      process: options.process ?? null,
    }),
  });
  const session = await driver.startSession({
    sessionId: 's',
    workdir: '/w',
    log: createLogger('silent'),
    browserInstructions: options.browserInstructions,
    conversation: options.conversation,
    mcp: options.mcp,
    onFatal: options.onFatal,
    emit: options.emit,
  });
  const events: DriverEvent[] = [];
  const requests: PermissionRequest[] = [];
  const result = session.runTurn({
    turnId: 't-1',
    text: 'create hello.txt containing hello',
    attachments: options.attachments,
    signal: controller.signal,
    emit: (event) => events.push(event),
    requestPermission: (request) => {
      requests.push(request);
      return answer(request);
    },
  });
  return { result, events, requests, session };
}

describe('CodexDriver (app-server, scripted)', () => {
  it.each(['completion', 'notice'])(
    'classifies the pinned Codex refresh-token failure from the %s',
    async (source) => {
      const server = new FakeAppServer();
      const message =
        'Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.';
      server.turnScript = (reply) => {
        reply({ turn: { id: 'auth-turn', status: 'inProgress', items: [] } });
        if (source === 'notice') {
          server.notify('error', {
            threadId: 'thr-1',
            turnId: 'auth-turn',
            error: { message },
            willRetry: false,
          });
        }
        server.notify('turn/completed', {
          threadId: 'thr-1',
          turn: {
            id: 'auth-turn',
            status: 'failed',
            error: source === 'notice' ? null : { message },
          },
        });
      };
      const run = await runTurn(server, () => Promise.reject(new Error('unused')));
      try {
        await expect(run.result).resolves.toMatchObject({ stopReason: 'error' });
        expect(run.events).toContainEqual({
          type: 'agent.error',
          payload: { turnId: 't-1', message, code: 'agent_auth_expired', fatal: false },
        });
      } finally {
        await run.session.close();
      }
    },
  );

  it('provides local image inputs and named file paths to Codex', async () => {
    const server = new FakeAppServer();
    const attachments = [
      {
        id: randomUUID(),
        path: '/session/attachments/0',
        name: 'chart.png',
        mediaType: 'image/png',
        size: 5,
      },
      {
        id: randomUUID(),
        path: '/session/attachments/1',
        name: 'trace.csv',
        mediaType: 'text/csv',
        size: 10,
      },
    ];
    const run = await runTurn(
      server,
      () => Promise.resolve({ decision: 'deny', optionId: null }),
      undefined,
      { attachments },
    );
    try {
      await run.result;
      expect(server.received.find(({ method }) => method === 'turn/start')?.params).toEqual({
        threadId: 'thr-1',
        input: [
          {
            type: 'text',
            text: 'create hello.txt containing hello\n\nAttached files:\n"chart.png" (image/png): "/session/attachments/0"\n"trace.csv" (text/csv): "/session/attachments/1"',
          },
          { type: 'localImage', path: '/session/attachments/0' },
        ],
      });
    } finally {
      await run.session.close();
    }
  });

  it('times out a stalled terminal stop without losing the connection or other terminals', async () => {
    const server = new FakeAppServer();
    server.terminals = [
      { itemId: 'cmd-1', processId: 'process-1', command: 'watch' },
      { itemId: 'cmd-2', processId: 'process-2', command: 'listen' },
    ];
    const sessionEvents: DriverEvent[] = [];
    let reportTerminals!: () => void;
    const terminalsReported = new Promise<void>((resolve) => {
      reportTerminals = resolve;
    });
    const onFatal = vi.fn();
    const run = await runTurn(
      server,
      () => Promise.resolve({ decision: 'deny', optionId: null }),
      new AbortController(),
      {
        emit: (event) => {
          sessionEvents.push(event);
          if (event.type === 'task.started' && event.payload.taskId === 'cmd-2') reportTerminals();
        },
        onFatal,
      },
    );
    try {
      await run.result;
      await terminalsReported;
      expect(sessionEvents.filter((event) => event.type === 'task.started')).toHaveLength(2);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      server.stallTerminalStop = true;
      const rejected = vi.fn<(error: unknown) => void>();
      void run.session.stopTask?.('cmd-1').catch(rejected);
      expect(server.received).toContainEqual(
        expect.objectContaining({ method: 'thread/backgroundTerminals/terminate' }),
      );
      await vi.advanceTimersByTimeAsync(5000);
      const rejectedAtDeadline = rejected.mock.calls.length;
      await vi.advanceTimersByTimeAsync(25_000);

      expect(onFatal).not.toHaveBeenCalled();
      expect(rejectedAtDeadline).toBe(1);
      expect(rejected).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ error: { code: -32000, message: 'request timed out' } }),
      );
      expect(sessionEvents.filter((event) => event.type === 'task.ended')).toEqual([]);
      server.stallTerminalStop = false;
      await expect(run.session.stopTask?.('cmd-2')).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
      await run.session.close();
    }
  });

  it('reports the plan, evolving tool details, quota and a paged background terminal lifecycle', async ({
    onTestFinished,
  }) => {
    const server = new FakeAppServer();
    server.accountResponse = {
      account: { type: 'chatgpt', email: 'codex@example.test', planType: 'plus' },
      requiresOpenaiAuth: true,
    };
    server.rateLimits = {
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1797100000 },
      },
      rateLimitsByLimitId: {
        codex: {
          limitName: 'Codex',
          primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1797100000 },
        },
        'model-a': {
          normalModelSlug: 'model-a',
          secondary: { usedPercent: 30, windowDurationMins: 10080 },
        },
      },
    };
    server.terminals = [
      { itemId: 'cmd-1', processId: 'process-1', command: 'watch' },
      { itemId: 'cmd-2', processId: 'process-2', command: 'listen' },
    ];
    server.turnScript = (reply) => {
      const scope = { threadId: 'thr-1', turnId: 'turn-1' };
      server.notify('turn/plan/updated', {
        ...scope,
        threadId: 'foreign-thread',
        plan: [{ step: 'Ignore me', status: 'pending' }],
      });
      server.notify('turn/plan/updated', {
        ...scope,
        explanation: 'Do the work',
        plan: [{ step: 'Edit', status: 'inProgress' }],
      });
      reply({ turn: { id: 'turn-1', status: 'inProgress' } });
      server.notify('item/started', { ...scope, item: { type: 'commandExecution', id: 'cmd-1' } });
      server.notify('item/commandExecution/outputDelta', {
        ...scope,
        itemId: 'cmd-1',
        delta: 'live output\n',
      });
      server.notify('item/completed', {
        ...scope,
        item: { type: 'commandExecution', id: 'cmd-1', command: 'watch', status: 'completed' },
      });
      server.notify('item/started', {
        ...scope,
        item: { type: 'fileChange', id: 'edit-1', changes: [] },
      });
      const changes = [
        { path: '/w/new.md', kind: { type: 'add' }, diff: 'a\nb\n' },
        {
          path: '/w/old.md',
          kind: { type: 'update', movePath: '/w/moved.md' },
          diff: '@@ -1 +1 @@\n-old\n+new\n',
        },
      ];
      server.notify('item/fileChange/patchUpdated', { ...scope, itemId: 'edit-1', changes });
      server.notify('item/completed', {
        ...scope,
        item: { type: 'fileChange', id: 'edit-1', status: 'completed', changes },
      });
      server.notify('item/completed', {
        ...scope,
        item: {
          type: 'commandExecution',
          id: 'cmd-final',
          status: 'failed',
          command: 'make check',
          exitCode: 2,
          aggregatedOutput: 'failed',
        },
      });
      server.notify('turn/completed', {
        threadId: scope.threadId,
        turn: { id: scope.turnId, status: 'completed' },
      });
    };
    const sessionEvents: DriverEvent[] = [];
    let reportTerminals!: () => void;
    const terminalsReported = new Promise<void>((resolve) => {
      reportTerminals = resolve;
    });
    let reportLoss!: () => void;
    const lossReported = new Promise<void>((resolve) => {
      reportLoss = resolve;
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const run = await runTurn(
      server,
      () => Promise.resolve({ decision: 'deny', optionId: null }),
      new AbortController(),
      {
        emit: (event) => {
          sessionEvents.push(event);
          if (event.type === 'task.started' && event.payload.taskId === 'cmd-2') reportTerminals();
          if (event.type === 'task.ended') reportLoss();
        },
      },
    );
    try {
      await run.result;
      expect(run.events.filter((event) => event.type === 'plan.updated')).toMatchObject([
        {
          payload: {
            turnId: 't-1',
            explanation: 'Do the work',
            entries: [{ content: 'Edit', status: 'in_progress', priority: null }],
          },
        },
      ]);
      expect(run.events.filter((event) => event.type === 'tool.updated')).toMatchObject([
        { payload: { toolCallId: 'cmd-1', command: 'watch', title: 'Run `watch`' } },
        {
          payload: {
            toolCallId: 'edit-1',
            paths: [{ path: '/w/new.md' }, { path: '/w/old.md' }, { path: '/w/moved.md' }],
          },
        },
      ]);
      expect(run.events.filter((event) => event.type === 'tool.result')).toMatchObject([
        { payload: { toolCallId: 'cmd-1', output: 'live output\n' } },
        {
          payload: {
            toolCallId: 'edit-1',
            files: [
              { path: '/w/new.md', added: 2, removed: 0 },
              { path: '/w/old.md', added: 1, removed: 1 },
            ],
          },
        },
        { payload: { toolCallId: 'cmd-final', output: 'failed', exitCode: 2 } },
      ]);
      await terminalsReported;
      expect(sessionEvents.filter((event) => event.type === 'task.started')).toMatchObject([
        { payload: { taskId: 'cmd-1', turnId: 't-1', command: 'watch', canStop: true } },
        { payload: { taskId: 'cmd-2', turnId: null } },
      ]);
      server.notify('account/rateLimits/updated', {
        rateLimits: { limitId: 'codex', primary: { usedPercent: 24 } },
      });
      await run.session.stopTask?.('cmd-1');
      expect(
        sessionEvents.findLast((event) => event.type === 'usage.updated')?.payload,
      ).toMatchObject({
        accountLabel: 'codex@example.test',
        planLabel: 'plus',
        meters: [
          {
            meterId: 'codex/primary',
            usedPercent: 24,
            windowSeconds: 18000,
            status: null,
            label: 'Codex',
          },
          {
            meterId: 'model-a/secondary',
            usedPercent: 30,
            windowSeconds: 604800,
            resetsAt: null,
            model: 'model-a',
          },
        ],
      });
      expect(
        server.received.find((message) => message.method === 'thread/backgroundTerminals/terminate')
          ?.params,
      ).toEqual({ threadId: 'thr-1', processId: 'process-1' });
      server.terminals = [];
      await vi.advanceTimersToNextTimerAsync();
      await lossReported;
      expect(sessionEvents.filter((event) => event.type === 'task.ended')).toMatchObject([
        { payload: { taskId: 'cmd-2', status: 'lost', exitCode: null } },
      ]);
    } finally {
      await run.session.close();
    }
  });

  it('never signs in with the gateway token of an API-key account', async () => {
    const server = new FakeAppServer();
    server.loggedIn = false;
    server.accountResponse = { account: null, requiresOpenaiAuth: false };
    const driver = new CodexDriver(dataDir, {
      connect: () => ({ input: server.toClient, output: server.fromClient, process: null }),
    });
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
      credential: { OPENAI_API_KEY: 'mgw_dummy-gateway-token-for-tests' },
      modelGateway: { api: 'openai', baseUrl: 'http://server:3000/api/model-gateway/openai/v1' },
    });
    expect(server.received.some((m) => m.method === 'account/login/start')).toBe(false);
    await session.close();
  });

  it('performs the handshake and opens a thread with the container-as-sandbox settings', async () => {
    const server = new FakeAppServer();
    const run = await runTurn(server, () => Promise.resolve({ decision: 'allow', optionId: null }));
    await run.result;
    const methods = server.received.map((m) => m.method).filter(Boolean);
    expect(methods.slice(0, 4)).toEqual([
      'initialize',
      'initialized',
      'account/read',
      'thread/start',
    ]);
    expect(server.received.every((m) => !('jsonrpc' in m))).toBe(true);
    expect(server.received.find((m) => m.method === 'thread/start')?.params).toMatchObject({
      cwd: '/w',
      sandbox: 'danger-full-access',
      approvalPolicy: 'on-request',
    });
    expect(server.received.find((m) => m.method === 'turn/start')?.params).toEqual({
      threadId: 'thr-1',
      input: [{ type: 'text', text: 'create hello.txt containing hello' }],
    });
    await run.session.close();
  });

  it('stores the native thread id and resumes it on a fresh app server', async () => {
    const first = new FakeAppServer();
    const second = new FakeAppServer();
    const servers = [first, second];
    const driver = new CodexDriver(dataDir, {
      connect: () => {
        const server = servers.shift()!;
        return { input: server.toClient, output: server.fromClient, process: null };
      },
    });
    let id: string | undefined;
    const context = {
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
    };
    const saveId = (value: string): Promise<void> => {
      id = value;
      return Promise.resolve();
    };
    const started = await driver.startSession({
      ...context,
      conversation: { id, directory: dataDir, saveId },
    });
    await started.close();
    expect(id).toBe('thr-1');
    const resumed = await driver.startSession({
      ...context,
      conversation: { id, directory: dataDir, saveId },
    });
    await resumed.close();
    expect(second.received.map(({ method }) => method)).not.toContain('thread/start');
    expect(second.received.find(({ method }) => method === 'thread/resume')?.params).toMatchObject({
      threadId: 'thr-1',
      cwd: '/w',
    });
  });

  it('runs a resumed thread at standard speed while fast mode is off', async () => {
    const server = new FakeAppServer();
    const driver = new CodexDriver(dataDir, {
      connect: () => ({ input: server.toClient, output: server.fromClient, process: null }),
    });
    // The saved thread may keep the `priority` tier of its last turns.
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
      conversation: { id: 'thr-1', directory: dataDir, saveId: () => Promise.resolve() },
    });
    const turn = {
      turnId: 't-1',
      text: 'test',
      signal: new AbortController().signal,
      emit: () => undefined,
      requestPermission: () => Promise.resolve({ decision: 'deny' as const, optionId: null }),
    };
    try {
      await session.runTurn(turn);
      await session.runTurn(turn);
      const tiers = server.received
        .filter(({ method }) => method === 'turn/start')
        .map(({ params }) => (params as { serviceTier?: string }).serviceTier);
      expect(tiers).toEqual(['default', undefined]);
    } finally {
      await session.close();
    }
  });

  it('sends browser instructions with thread/start when the tool is available', async () => {
    const server = new FakeAppServer();
    const browserInstructions = 'Run orch-browser --help for the live browser.';
    const run = await runTurn(
      server,
      () => Promise.resolve({ decision: 'allow', optionId: null }),
      undefined,
      { browserInstructions },
    );
    try {
      await run.result;
      expect(
        server.received.find((message) => message.method === 'thread/start')?.params,
      ).toMatchObject({ developerInstructions: browserInstructions });
    } finally {
      await run.session.close();
    }
  });

  it.each(['orchestrator', 'worker'] as const)(
    'writes both user instruction files and advertises worker commands only to the orchestrator (%s)',
    async (role) => {
      const harness = await Harness.create();
      const server = new FakeAppServer();
      try {
        await harness.startRunner({
          driverFactory: () =>
            new CodexDriver(dataDir, {
              connect: () => ({ input: server.toClient, output: server.fromClient, process: null }),
            }),
        });
        const sessionId = randomUUID();
        const markdown = '## Engineering rules\n\nRun the focused tests.';
        harness.server.sendCommand({
          ...attachCommand(sessionId, { driver: 'codex' }),
          role,
          agentInstructions: markdown,
        });
        await harness.nth(sessionId, 'session.ready');

        const startup = server.received.find(({ method }) => method === 'thread/start');
        const workdir = startup?.params?.cwd;
        if (typeof workdir !== 'string')
          throw new Error('Expected a Codex thread working directory');
        const home = join(harness.dataDir, 'runner', 'sessions', sessionId, 'home');
        const codex = await readFile(join(home, '.codex', 'AGENTS.md'), 'utf8');
        const claude = await readFile(join(home, '.claude', 'CLAUDE.md'), 'utf8');
        expect(codex).toBe(claude);
        expect(codex).toContain(markdown);
        expect(startup?.params?.developerInstructions).not.toEqual(
          expect.stringContaining(markdown),
        );
        if (role === 'orchestrator') {
          expect(codex).toContain('orch-worker create');
        } else {
          expect(codex).not.toContain('orch-worker');
        }
        for (const name of ['AGENTS.md', 'CLAUDE.md', '.codex', '.claude']) {
          await expect(access(join(workdir, name))).rejects.toMatchObject({ code: 'ENOENT' });
        }
      } finally {
        await harness.cleanup();
      }
    },
  );

  it.each(['error', 'empty'] as const)(
    'reports models only after login when the startup lookup returns %s',
    async (beforeLoginModels) => {
      const server = new FakeAppServer();
      server.loggedIn = false;
      server.beforeLoginModels = beforeLoginModels;
      const driver = new CodexDriver(dataDir, {
        connect: () => ({ input: server.toClient, output: server.fromClient, process: null }),
      });
      const harness = await runtimeHarness(
        () => Promise.reject(new Error('Expected scripted Codex')),
        {
          startSession: (ctx) => driver.startSession(ctx),
        },
      );
      try {
        expect(
          (await readBufferedEvents(harness.store)).filter(({ type }) => type === 'agent.models'),
        ).toEqual([]);

        await harness.command({
          kind: 'session.configure',
          commandId: randomUUID(),
          sessionId: harness.store.sessionId,
          approvalMode: 'auto_approve',
        });
        await harness.prompt();
        await waitFor(
          async () =>
            (await readBufferedEvents(harness.store)).some(({ type }) => type === 'turn.completed'),
          'turn after login',
        );
        const models = (await readBufferedEvents(harness.store)).filter(
          ({ type }) => type === 'agent.models',
        );
        expect(models).toMatchObject([
          {
            payload: {
              currentModelId: 'test-default',
              models: [{ id: 'test-default' }, { id: 'test-reasoning' }],
            },
          },
        ]);
      } finally {
        await harness.cleanup();
      }
    },
  );

  it('reads all model pages and applies real model IDs and efforts to successive turns', async () => {
    const server = new FakeAppServer();
    const driver = new CodexDriver(dataDir, {
      connect: () => ({ input: server.toClient, output: server.fromClient, process: null }),
    });
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
    });
    const turn = {
      turnId: 't-1',
      text: 'test',
      signal: new AbortController().signal,
      emit: () => undefined,
      requestPermission: () => Promise.resolve({ decision: 'deny' as const, optionId: null }),
    };
    try {
      expect(session.modelCatalog?.()).toEqual({
        currentModelId: 'test-default',
        models: [
          {
            id: 'test-default',
            label: 'Default',
            isDefault: true,
            featured: true,
            supportedEfforts: ['medium'],
            // Known from `model/list`: no `priority` tier, so no fast mode.
            supportedOptions: { fastMode: false },
          },
          {
            id: 'test-reasoning',
            label: 'Reasoning',
            featured: true,
            isDefault: false,
            supportedEfforts: ['high', 'xhigh'],
            supportedOptions: { fastMode: true },
          },
        ],
      });
      expect(server.received.filter(({ method }) => method === 'model/list')).toMatchObject([
        { params: { includeHidden: true } },
        { params: { includeHidden: true, cursor: 'next' } },
      ]);
      await expect(session.configure?.({ model: 'test-reasoning', effort: 'low' })).rejects.toThrow(
        'reasoning effort',
      );
      await session.configure?.({ model: 'test-reasoning', effort: 'xhigh' });
      await session.runTurn(turn);
      expect(session.modelCatalog?.()?.currentModelId).toBe('test-reasoning');
      await session.configure?.({ model: null, effort: null });
      await session.runTurn(turn);
      expect(session.modelCatalog?.()?.currentModelId).toBe('test-default');
      expect(
        server.received.filter(({ method }) => method === 'turn/start').map(({ params }) => params),
      ).toMatchObject([
        { model: 'test-reasoning', effort: 'xhigh' },
        { model: 'test-default', effort: 'medium' },
      ]);
    } finally {
      await session.close();
    }
  });

  it('applies fast mode as the priority service tier, only on models that list it', async () => {
    const server = new FakeAppServer();
    const driver = new CodexDriver(dataDir, {
      connect: () => ({ input: server.toClient, output: server.fromClient, process: null }),
    });
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
    });
    const turn = {
      turnId: 't-1',
      text: 'test',
      signal: new AbortController().signal,
      emit: () => undefined,
      requestPermission: () => Promise.resolve({ decision: 'deny' as const, optionId: null }),
    };
    const fast = { agentOptions: { fastMode: true } };
    try {
      // Codex would drop the tier without an error: the driver refuses it.
      await expect(session.configure?.({ model: null, effort: null, ...fast })).rejects.toThrow(
        'Default does not take fast mode',
      );
      await expect(
        session.configure?.({ model: null, effort: null, agentOptions: { ultracode: true } }),
      ).rejects.toThrow('Codex has no ultracode');
      await session.configure?.({ model: 'test-reasoning', effort: null, ...fast });
      await session.runTurn(turn);
      await session.configure?.({ model: 'test-reasoning', effort: 'high' });
      await session.runTurn(turn);
      await session.configure?.({ model: 'test-reasoning', effort: null });
      await session.runTurn(turn);
      const starts = server.received
        .filter(({ method }) => method === 'turn/start')
        .map(({ params }) => (params as { serviceTier?: string }).serviceTier);
      // On, then explicitly standard speed once turned off, then Codex's own choice.
      expect(starts).toEqual(['priority', 'default', undefined]);
    } finally {
      await session.close();
    }
  });

  it('runs a model that is fast by default at standard speed while fast mode is off', async () => {
    const server = new FakeAppServer();
    server.defaultModelTier = 'priority';
    const driver = new CodexDriver(dataDir, {
      connect: () => ({ input: server.toClient, output: server.fromClient, process: null }),
    });
    // Default settings: the runtime never calls configure.
    const session = await driver.startSession({
      sessionId: 's',
      workdir: '/w',
      log: createLogger('silent'),
    });
    const turn = {
      turnId: 't-1',
      text: 'test',
      signal: new AbortController().signal,
      emit: () => undefined,
      requestPermission: () => Promise.resolve({ decision: 'deny' as const, optionId: null }),
    };
    try {
      await session.runTurn(turn);
      await session.runTurn(turn);
      const tiers = server.received
        .filter(({ method }) => method === 'turn/start')
        .map(({ params }) => (params as { serviceTier?: string }).serviceTier);
      // Sent once: Codex keeps a thread's tier for the following turns.
      expect(tiers).toEqual(['default', undefined]);
    } finally {
      await session.close();
    }
  });

  it('maps streaming, a command, its approval and the final message', async () => {
    const server = new FakeAppServer();
    const run = await runTurn(server, () =>
      Promise.resolve({ decision: 'allow', optionId: 'accept' }),
    );
    await expect(run.result).resolves.toEqual({ stopReason: 'end_turn', usage: null });
    expect(run.events.map((e) => e.type)).toEqual([
      'reasoning.delta',
      'assistant.delta',
      'assistant.delta',
      'tool.call',
      'tool.result',
      'assistant.delta',
    ]);
    expect(run.events[3]).toMatchObject({
      payload: {
        toolCallId: 'cmd-1',
        kind: 'execute',
        title: 'Run `touch hello.txt`',
        input: { command: 'touch hello.txt' },
      },
    });
    expect(run.requests[0]).toMatchObject({
      toolCallId: 'cmd-1',
      description: 'Needs to write a file',
      options: [{ optionId: 'accept' }, { optionId: 'acceptForSession' }, { optionId: 'decline' }],
    });
    expect(server.approvalDecision).toBe('accept');
    expect(run.events[4]).toMatchObject({ payload: { status: 'completed' } });
    expect(run.events[5]).toMatchObject({ payload: { messageId: 'msg-2', text: 'Done.' } });
    await run.session.close();
  });

  it('declines when the user denies', async () => {
    const server = new FakeAppServer();
    const run = await runTurn(server, () => Promise.resolve({ decision: 'deny', optionId: null }));
    await run.result;
    expect(server.approvalDecision).toBe('decline');
    expect(run.events.find((e) => e.type === 'tool.result')).toMatchObject({
      payload: { status: 'failed', output: 'Declined' },
    });
    await run.session.close();
  });

  it('F05: never accepts for a deny decision', async () => {
    const server = new FakeAppServer();
    const run = await runTurn(server, () =>
      Promise.resolve({ decision: 'deny', optionId: 'accept' }),
    );
    await run.result;
    expect(server.approvalDecision).toBe('decline');
    await run.session.close();
  });

  it('ignores malformed turn usage even when the thread total is available', async () => {
    const server = new FakeAppServer();
    server.turnScript = (reply) => {
      const threadId = 'thr-1';
      const turnId = 'turn-1';
      reply({ turn: { id: turnId, status: 'inProgress', items: [] } });
      server.notify('thread/tokenUsage/updated', {
        threadId,
        turnId,
        tokenUsage: { ...tokenUsage(14, 3), last: { inputTokens: '14', outputTokens: 3 } },
      });
      server.notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
    };
    const run = await runTurn(server, () => Promise.reject(new Error('unused')));
    try {
      await expect(run.result).resolves.toEqual({ stopReason: 'end_turn', usage: null });
    } finally {
      await run.session.close();
    }
  });

  it.each([
    { thread: 'new', method: 'thread/start', inputTokens: 0, outputTokens: 0 },
    { thread: 'resumed', method: 'thread/resume', inputTokens: 2_000, outputTokens: 300 },
  ])(
    'counts both responses once on a $thread thread',
    async ({ method, inputTokens, outputTokens }) => {
      const server = new FakeAppServer();
      const first = tokenUsage(5, 2, { inputTokens, outputTokens });
      const second = tokenUsage(14, 3, first.total);
      server.turnScript = (reply) => {
        const threadId = 'thr-1';
        const turnId = 'turn-1';
        reply({ turn: { id: turnId, status: 'inProgress', items: [] } });
        for (const tokenUsage of [first, second, second, first]) {
          server.notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage });
        }
        server.notify('thread/tokenUsage/updated', {
          threadId,
          turnId,
          tokenUsage: { ...second, total: { inputTokens: -1, outputTokens: 5 } },
        });
        server.notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
      };
      const run = await runTurn(server, () => Promise.reject(new Error('unused')), undefined, {
        conversation:
          method === 'thread/resume'
            ? { id: 'thr-1', directory: dataDir, saveId: () => Promise.resolve() }
            : undefined,
      });
      try {
        expect(server.received.some((message) => message.method === method)).toBe(true);
        await expect(run.result).resolves.toEqual({
          stopReason: 'end_turn',
          usage: { inputTokens: 19, outputTokens: 5 },
        });
      } finally {
        await run.session.close();
      }
    },
  );

  it('interrupts the turn on cancel and discards its usage', async () => {
    const server = new FakeAppServer('slow');
    const controller = new AbortController();
    const run = await runTurn(server, () => Promise.reject(new Error('unused')), controller);
    await expect.poll(() => run.events.length).toBe(1);
    server.notify('thread/tokenUsage/updated', {
      threadId: 'thr-1',
      turnId: 'turn-1',
      tokenUsage: tokenUsage(14, 3),
    });
    controller.abort();
    await expect(run.result).resolves.toEqual({ stopReason: 'cancelled', usage: null });
    expect(server.received.find((m) => m.method === 'turn/interrupt')?.params).toEqual({
      threadId: 'thr-1',
      turnId: 'turn-1',
    });
    await run.session.close();
  });

  it('runs a device-code login first when Codex is not logged in', async () => {
    const server = new FakeAppServer();
    server.loggedIn = false;
    const run = await runTurn(server, () => Promise.resolve({ decision: 'allow', optionId: null }));
    await expect(run.result).resolves.toMatchObject({ stopReason: 'end_turn' });
    expect(server.received.find((m) => m.method === 'account/login/start')?.params).toEqual({
      type: 'chatgptDeviceCode',
    });
    const first = run.events[0];
    expect(first?.type).toBe('assistant.delta');
    expect(first?.type === 'assistant.delta' && first.payload.text).toContain('ABCD-1234');
    await run.session.close();
  });

  it('F23: aborts while login/start is pending and cancels the device code when its ID arrives', async () => {
    const server = new FakeAppServer();
    server.loggedIn = false;
    const started = new Promise<(value: unknown) => void>((resolve) => {
      server.loginScript = resolve;
    });
    const controller = new AbortController();
    const run = await runTurn(server, () => Promise.reject(new Error('unused')), controller);
    const failure = vi.fn<(error: unknown) => void>();
    const settled = run.result.catch(failure);
    try {
      const reply = await started;
      controller.abort();
      await expect
        .poll(() => failure.mock.calls)
        .toEqual([[expect.objectContaining({ message: 'Codex login failed: turn cancelled' })]]);
      reply(DEVICE_CODE);
      await expect
        .poll(() => server.received.find((m) => m.method === 'account/login/cancel'))
        .toMatchObject({ params: { loginId: DEVICE_CODE.loginId } });
      expect(run.events).toEqual([]);
      expect(server.received.some((m) => m.method === 'turn/start')).toBe(false);
    } finally {
      await run.session.close();
      await settled;
    }
  });

  it('F23: a disconnect during device-code login clears the deadline and rejects the turn', async () => {
    const server = new FakeAppServer();
    server.loggedIn = false;
    server.loginScript = (reply) => {
      reply(DEVICE_CODE);
    };
    const controller = new AbortController();
    const onFatal = vi.fn();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const run = await runTurn(server, () => Promise.reject(new Error('unused')), controller, {
      onFatal,
    });
    const failure = vi.fn<(error: unknown) => void>();
    const settled = run.result.catch(failure);
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(run.events[0]?.type).toBe('assistant.delta');
      expect(vi.getTimerCount()).toBe(1);
      server.toClient.end();
      // The fake app-server closes the stream without advancing the login deadline.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      expect(failure).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: 'FatalDriverError', code: 'codex_connection_lost' }),
      );
      expect(onFatal).toHaveBeenCalledWith(failure.mock.calls[0]?.[0]);
    } finally {
      controller.abort();
      await run.session.close();
      await settled;
      vi.useRealTimers();
    }
  });

  it('F20: rejects a malformed account/read response before opening a thread', async () => {
    const server = new FakeAppServer();
    server.accountResponse = { requiresOpenaiAuth: 'true' };
    await expect(runTurn(server, () => Promise.reject(new Error('unused')))).rejects.toThrow(
      'account/read failed: invalid response payload',
    );
    expect(server.received.some((message) => message.method === 'thread/start')).toBe(false);
  });

  it('F20: scopes events and approvals to the acknowledged thread and turn', async () => {
    const server = new FakeAppServer();
    const current = { threadId: 'thr-1', turnId: 'turn-2' };
    const stale = { ...current, turnId: 'turn-1' };
    const complete = (threadId: string, id: string, status = 'completed') => {
      server.notify('turn/completed', { threadId, turn: { id, status, items: [], error: null } });
    };
    const delta = (scope: typeof current, text: string) => {
      server.notify('item/agentMessage/delta', { ...scope, itemId: 'msg-1', delta: text });
    };
    let staleApproval: Promise<unknown> | undefined;
    let malformedApproval: Promise<unknown> | undefined;
    server.turnScript = (reply) => {
      complete(stale.threadId, stale.turnId, 'failed');
      delta(current, 'early current turn');
      server.notify('thread/tokenUsage/updated', { ...current, tokenUsage: tokenUsage(5, 2) });
      reply({ turn: { id: current.turnId, status: 'inProgress', items: [], error: null } });
      delta(stale, 'stale turn');
      delta({ ...current, threadId: 'unrelated' }, 'wrong thread');
      server.notify('item/agentMessage/delta', { ...current, itemId: {}, delta: 'malformed' });
      staleApproval = server.request('item/commandExecution/requestApproval', {
        ...stale,
        itemId: 'stale-command',
        command: 'touch stale.txt',
      });
      malformedApproval = server.request('item/fileChange/requestApproval', {
        ...current,
        itemId: false,
      });
      delta(current, 'current turn');
      server.notify('thread/tokenUsage/updated', {
        ...current,
        tokenUsage: tokenUsage(14, 3, { inputTokens: 5, outputTokens: 2 }),
      });
      server.notify('thread/tokenUsage/updated', { ...stale, tokenUsage: tokenUsage(60, 10) });
      server.notify('thread/tokenUsage/updated', {
        ...current,
        threadId: 'unrelated',
        tokenUsage: tokenUsage(75, 12),
      });
      complete(current.threadId, current.turnId);
    };
    const run = await runTurn(server, () => Promise.resolve({ decision: 'allow', optionId: null }));
    try {
      await expect(run.result).resolves.toEqual({
        stopReason: 'end_turn',
        usage: { inputTokens: 19, outputTokens: 5 },
      });
      await expect(staleApproval).resolves.toEqual({ decision: 'cancel' });
      await expect(malformedApproval).resolves.toMatchObject({ code: -32602 });
      expect(run.requests).toEqual([]);
      expect(run.events).toEqual([
        {
          type: 'assistant.delta',
          payload: { turnId: 't-1', messageId: 'msg-1', text: 'early current turn' },
        },
        {
          type: 'assistant.delta',
          payload: { turnId: 't-1', messageId: 'msg-1', text: 'current turn' },
        },
      ]);
    } finally {
      await run.session.close();
    }
  });

  it('F20: a transport failure stops the child and reports a fatal driver error', async () => {
    const server = new FakeAppServer();
    server.turnScript = (reply) => {
      reply({ turn: { id: 'turn-1', status: 'inProgress', items: [], error: null } });
    };
    const onFatal = vi.fn();
    // The scripted server speaks JSON-RPC. An idle Node child stands in for its process.
    const child = new AgentProcess(process.execPath, ['-e', 'process.stdin.resume()'], dataDir, {});
    try {
      const run = await runTurn(server, () => Promise.reject(new Error('unused')), undefined, {
        onFatal,
        process: child,
      });
      server.toClient.write(Buffer.alloc(8 * 1024 * 1024 + 1, 0x20));
      await expect(run.result).rejects.toMatchObject({
        name: 'FatalDriverError',
        code: 'codex_connection_lost',
      });
      expect(onFatal).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ code: 'codex_connection_lost' }),
      );
      await expect(child.exited).resolves.toContain('exited (SIGTERM)');
      await run.session.close();
    } finally {
      await child.stop();
    }
  });

  it('F20: includes the child stderr diagnostic in a fatal disconnect', async () => {
    const server = new FakeAppServer();
    server.turnScript = (reply) => {
      reply({ turn: { id: 'turn-1', status: 'inProgress', items: [], error: null } });
    };
    const onFatal = vi.fn();
    const diagnostic = 'scripted Codex crash diagnostic';
    const script = `
      process.stdin.resume();
      process.stdin.once('end', () => {
        process.stderr.write(${JSON.stringify(`${diagnostic}\n`)});
        process.exitCode = 17;
      });
    `;
    const child = new AgentProcess(process.execPath, ['-e', script], dataDir, {});
    const { input, output } = child.nodeStreams();
    input.pipe(server.toClient);
    try {
      const run = await runTurn(server, () => Promise.reject(new Error('unused')), undefined, {
        onFatal,
        process: child,
      });
      output.end();
      const failure = {
        name: 'FatalDriverError',
        code: 'codex_connection_lost',
        message: `Codex connection lost: connection closed\n${diagnostic}`,
      };
      await expect(run.result).rejects.toMatchObject(failure);
      expect(onFatal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(failure));
      await run.session.close();
    } finally {
      await child.stop();
    }
  });

  it('F20: closing an active session settles the turn without a fatal notification', async () => {
    const server = new FakeAppServer();
    server.turnScript = (reply) => {
      reply({ turn: { id: 'turn-1', status: 'inProgress', items: [], error: null } });
    };
    const onFatal = vi.fn();
    const run = await runTurn(server, () => Promise.reject(new Error('unused')), undefined, {
      onFatal,
    });
    const result = expect(run.result).rejects.toThrow('connection closed');
    await run.session.close();
    await result;
    expect(onFatal).not.toHaveBeenCalled();
  });

  it('reports a missing codex binary as driver unavailable and prepares CODEX_HOME', async () => {
    const driver = new CodexDriver(dataDir, { env: { PATH: '/nonexistent' } });
    await expect(
      driver.startSession({ sessionId: 's', workdir: dataDir, log: createLogger('silent') }),
    ).rejects.toThrow(/not available in this sandbox/);
    expect(await readFile(join(dataDir, 'codex-home', 'config.toml'), 'utf8')).toContain(
      'cli_auth_credentials_store = "file"',
    );
  });
});

it('configures MCP in the thread and projects MCP inputs and results as tool events', async () => {
  const server = new FakeAppServer();
  const unavailable = vi.fn();
  server.turnScript = (reply) => {
    const scope = { threadId: 'thr-1', turnId: 'turn-1' };
    const item = {
      id: 'mcp-1',
      type: 'mcpToolCall',
      server: 'docs',
      tool: 'lookup',
      arguments: { page: 'index' },
    };
    reply({ turn: { id: 'turn-1', status: 'inProgress', items: [] } });
    server.notify('item/started', { ...scope, item: { ...item, status: 'inProgress' } });
    server.notify('item/completed', {
      ...scope,
      item: {
        ...item,
        status: 'completed',
        result: { content: [{ type: 'text', text: 'found' }] },
      },
    });
    server.notify('turn/completed', {
      threadId: 'thr-1',
      turn: { id: 'turn-1', status: 'completed' },
    });
  };
  const run = await runTurn(
    server,
    () => Promise.resolve({ decision: 'deny', optionId: null }),
    undefined,
    {
      mcp: {
        servers: [
          {
            name: 'local',
            type: 'stdio',
            command: 'node',
            args: ['fixture.mjs'],
            env: [{ name: 'MODE', from: 'LOCAL_MODE' }],
          },
          {
            name: 'docs',
            type: 'http',
            url: 'https://tools.example.test/mcp',
            headers: [{ name: 'X-Mode', from: 'LOCAL_MODE' }],
          },
          { name: 'legacy', type: 'sse', url: 'https://tools.example.test/sse', headers: [] },
        ],
        variables: { LOCAL_MODE: 'ready' },
        directHosts: [],
        unavailable,
      },
    },
  );
  try {
    await run.result;
    expect(server.received.find(({ method }) => method === 'thread/start')?.params?.config).toEqual(
      {
        mcp_servers: {
          local: {
            command: 'node',
            args: ['fixture.mjs'],
            cwd: '/w',
            env: { MODE: 'ready' },
            env_vars: [
              'HTTP_PROXY',
              'HTTPS_PROXY',
              'http_proxy',
              'https_proxy',
              'NO_PROXY',
              'no_proxy',
              'NODE_USE_ENV_PROXY',
              'NODE_EXTRA_CA_CERTS',
              'SSL_CERT_FILE',
            ],
          },
          docs: { url: 'https://tools.example.test/mcp', http_headers: { 'X-Mode': 'ready' } },
        },
      },
    );
    expect(unavailable).toHaveBeenCalledExactlyOnceWith(
      'legacy',
      expect.stringContaining('transport'),
    );
    expect(run.events).toMatchObject([
      {
        type: 'tool.call',
        payload: { toolCallId: 'mcp-1', title: 'docs: lookup', input: { page: 'index' } },
      },
      {
        type: 'tool.result',
        payload: {
          toolCallId: 'mcp-1',
          status: 'completed',
          output: '{"content":[{"type":"text","text":"found"}]}',
        },
      },
    ]);
  } finally {
    await run.session.close();
  }
});
