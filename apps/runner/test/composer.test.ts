import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { queuedPrompts } from '@app/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionStore, sessionsRoot, STATE_FILE } from '../src/store/session-store.js';
import type { AgentSession } from '../src/drivers/agent-driver.js';
import { FAKE_OPTIONS_PROMPT } from '../src/drivers/fake-agent-driver.js';
import { createDriver } from '../src/drivers/registry.js';
import {
  attachCommand,
  fakeOnlyDriverFactory,
  Harness,
  promptCommand,
  readBufferedEvents,
  waitFor,
} from './helpers.js';
import { type RuntimeHarness, runtimeHarness } from './runtime-harness.js';

let harness: Harness | undefined;
let direct: RuntimeHarness | undefined;

afterEach(async () => {
  await harness?.cleanup();
  await direct?.cleanup();
  vi.restoreAllMocks();
  harness = undefined;
  direct = undefined;
});

it('cancels a queued prompt durably and processes remaining prompts once after restart', async () => {
  const h = await Harness.create();
  harness = h;
  const runner = await h.startRunner();
  expect(h.storage.hellos[0]?.capabilities).toEqual([
    'session.configure',
    'session.cancel_prompt',
    'prompt.queue_management',
    'approval_modes',
    'agent_options',
    'agent.models',
    'workspace.rpc',
    'plan.updated',
    'tool.updated',
    'tasks',
    'files.changed',
    'usage.updated',
    'git.credentials',
    'git.branches',
    'pull_requests',
    'prompt.source',
    'reviews',
    'orchestrator.prompts',
    'worker.updates',
    'automation.prompts',
    'session.transfer',
    'session.handoff',
    'scripts',
    'sandbox.sleep',
    'sandbox.shared',
    'environment',
    'project.mcp',
    'command.receipts',
    'agent_credential.fetch',
    'model_gateway',
    'network.denied',
    'workspace.seed',
    'session.recovery',
    'git.repositories',
    'artifacts',
    'orchestrator.tools',
    ...(process.platform === 'linux' ? ['preview'] : []),
  ]);
  const sessionId = randomUUID();
  await h.attach(sessionId);

  const first = promptCommand(sessionId, 'hold in a permission request');
  h.server.sendCommand(first);
  await h.nth(sessionId, 'permission.requested');
  const removed = promptCommand(sessionId, 'cancel me');
  const remaining = {
    ...promptCommand(sessionId, 'keep me'),
    attachments: [{ id: randomUUID(), name: 'trace.csv', mediaType: 'text/csv', size: 12 }],
  };
  h.server.sendCommand(removed);
  h.server.sendCommand(remaining);
  await h.nth(sessionId, 'user.message', 3);
  const cancel = {
    kind: 'session.cancel_prompt' as const,
    commandId: randomUUID(),
    sessionId,
    promptCommandId: removed.commandId,
  };
  h.server.sendCommand(cancel);
  expect((await h.nth(sessionId, 'prompt.cancelled')).payload).toEqual({
    commandId: removed.commandId,
    reason: 'user',
  });
  expect(queuedPrompts(h.storage.list(sessionId)).map((prompt) => prompt.commandId)).toEqual([
    remaining.commandId,
  ]);

  await h.stopRunner(runner);
  h.storage.forgetAck(removed.commandId);
  h.storage.forgetAck(remaining.commandId);
  h.storage.forgetAck(cancel.commandId);
  await h.restartServer(10);
  await h.startRunner();
  expect((await h.nth(sessionId, 'turn.started', 2)).payload.commandId).toBe(remaining.commandId);
  expect((await h.nth(sessionId, 'user.message', 3)).payload.attachments).toEqual(
    remaining.attachments,
  );
  await waitFor(
    () => h.storage.commands.get(cancel.commandId)?.status === 'acked',
    'resent cancellation ack',
  );
  expect(
    h.storage.ofType(sessionId, 'turn.started').map((event) => event.payload.commandId),
  ).toEqual([first.commandId, remaining.commandId]);
  expect(h.storage.ofType(sessionId, 'user.message')).toHaveLength(3);
  expect(h.storage.ofType(sessionId, 'prompt.cancelled')).toHaveLength(1);
});

it('persists edited prompts and their new order, and refuses commands racing a turn start', async () => {
  const h = await Harness.create();
  harness = h;
  const runner = await h.startRunner();
  const sessionId = randomUUID();
  await h.attach(sessionId);

  const first = promptCommand(sessionId, 'hold in a permission request');
  const authorId = randomUUID();
  const attachments = [{ id: randomUUID(), name: 'trace.txt', mediaType: 'text/plain', size: 12 }];
  const edited = { ...promptCommand(sessionId, 'original'), authorId, attachments };
  const moved = promptCommand(sessionId, 'move me first');
  h.server.sendCommand(first);
  await h.nth(sessionId, 'permission.requested');
  h.server.sendCommand(edited);
  h.server.sendCommand(moved);
  await h.nth(sessionId, 'user.message', 3);

  const edit = {
    kind: 'session.edit_prompt' as const,
    commandId: randomUUID(),
    sessionId,
    promptCommandId: edited.commandId,
    actorId: authorId,
    text: 'edited',
  };
  const startedEdit = { ...edit, commandId: randomUUID(), promptCommandId: first.commandId };
  h.server.sendCommand(startedEdit);
  await waitFor(
    () => h.storage.commands.get(startedEdit.commandId)?.rejectMessage === 'prompt_already_started',
    'edit of running prompt rejected',
  );
  h.server.sendCommand(edit);
  expect((await h.nth(sessionId, 'prompt.edited')).payload).toMatchObject({
    commandId: edit.commandId,
    actorId: authorId,
    attachments,
    text: 'edited',
  });

  const reorder = {
    kind: 'session.reorder_prompts' as const,
    commandId: randomUUID(),
    sessionId,
    actorId: randomUUID(),
    promptCommandIds: [moved.commandId, edited.commandId],
  };
  const stale = { ...reorder, commandId: randomUUID(), promptCommandIds: [moved.commandId] };
  h.server.sendCommand(stale);
  await waitFor(
    () => h.storage.commands.get(stale.commandId)?.rejectMessage === 'queue_changed',
    'stale order rejected',
  );
  h.server.sendCommand(reorder);
  expect((await h.nth(sessionId, 'prompts.reordered')).payload).toMatchObject({
    commandId: reorder.commandId,
    actorId: reorder.actorId,
    promptCommandIds: reorder.promptCommandIds,
  });
  const queued = queuedPrompts(h.storage.list(sessionId));
  expect(queued.map((prompt) => prompt.commandId)).toEqual(reorder.promptCommandIds);
  expect(queued[1]).toMatchObject({ authorId, text: 'edited', attachments });

  await h.stopRunner(runner);
  const state: unknown = JSON.parse(
    await readFile(join(sessionsRoot(h.dataDir), sessionId, STATE_FILE), 'utf8'),
  );
  expect(state).toMatchObject({
    queuedPrompts: [
      { commandId: moved.commandId, text: moved.text },
      { commandId: edited.commandId, authorId, text: 'edited', attachments },
    ],
  });
  h.storage.forgetAck(edit.commandId);
  h.storage.forgetAck(reorder.commandId);
  await h.restartServer(10);
  await h.startRunner();
  expect((await h.nth(sessionId, 'turn.started', 2)).payload.commandId).toBe(moved.commandId);
  const permission = await h.nth(sessionId, 'permission.requested', 2);
  h.server.sendCommand({
    kind: 'session.permission',
    sessionId,
    commandId: randomUUID(),
    requestId: permission.payload.requestId,
    decision: 'allow',
    optionId: null,
  });
  expect((await h.nth(sessionId, 'turn.started', 3)).payload.commandId).toBe(edited.commandId);
  await waitFor(
    () => h.storage.commands.get(reorder.commandId)?.status === 'acked',
    'reorder receipt replayed',
  );
  expect(h.storage.ofType(sessionId, 'prompt.edited')).toHaveLength(1);
  expect(h.storage.ofType(sessionId, 'prompts.reordered')).toHaveLength(1);
});

it('replays a persisted queue mutation after its event write fails', async () => {
  const h = await Harness.create();
  harness = h;
  await h.startRunner();
  const sessionId = randomUUID();
  await h.attach(sessionId);
  h.server.sendCommand(promptCommand(sessionId, 'hold in a permission request'));
  await h.nth(sessionId, 'permission.requested');
  const prompt = { ...promptCommand(sessionId, 'before'), authorId: randomUUID() };
  h.server.sendCommand(prompt);
  await h.nth(sessionId, 'user.message', 2);

  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the store as this
  const append = SessionStore.prototype.append;
  let failed = false;
  vi.spyOn(SessionStore.prototype, 'append').mockImplementation(function (
    this: SessionStore,
    event,
  ) {
    if (!failed && event.type === 'prompt.edited') {
      failed = true;
      return Promise.reject(new Error('synthetic ENOSPC'));
    }
    return append.call(this, event);
  });
  const commandId = randomUUID();
  h.server.sendCommand({
    kind: 'session.edit_prompt',
    commandId,
    sessionId,
    promptCommandId: prompt.commandId,
    actorId: prompt.authorId,
    text: 'after',
    attachments: [],
  });
  expect((await h.nth(sessionId, 'prompt.edited')).payload).toMatchObject({
    commandId,
    text: 'after',
  });
  await waitFor(
    () => h.storage.commands.get(commandId)?.status === 'acked',
    'edit receipt replayed',
  );
  expect(failed).toBe(true);
  expect((await h.nth(sessionId, 'turn.started', 2)).payload.commandId).toBe(prompt.commandId);
  expect(h.storage.ofType(sessionId, 'prompt.edited')).toHaveLength(1);
});

it('replays a persisted configure command when its event write fails', async () => {
  const h = await Harness.create();
  harness = h;
  await h.startRunner();
  const sessionId = randomUUID();
  await h.attach(sessionId);

  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the store as this
  const append = SessionStore.prototype.append;
  let failed = false;
  vi.spyOn(SessionStore.prototype, 'append').mockImplementation(function (
    this: SessionStore,
    event,
  ) {
    if (!failed && event.type === 'session.configured') {
      failed = true;
      return Promise.reject(new Error('synthetic ENOSPC'));
    }
    return append.call(this, event);
  });
  const commandId = randomUUID();
  h.server.sendCommand({
    kind: 'session.configure',
    sessionId,
    commandId,
    model: 'fake-reasoning',
    effort: 'high',
  });
  await h.nth(sessionId, 'session.configured');
  await waitFor(
    () => h.storage.commands.get(commandId)?.status === 'acked',
    'configuration replay acknowledged',
  );
  expect(failed).toBe(true);
  expect(h.storage.ofType(sessionId, 'session.configured')).toHaveLength(1);
  expect((await h.nth(sessionId, 'agent.models', 2)).payload.currentModelId).toBe('fake-reasoning');
});

it('applies attach settings and changes model and effort at the next turn boundary', async () => {
  const h = await Harness.create();
  harness = h;
  await h.startRunner();
  const sessionId = randomUUID();
  h.server.sendCommand({
    ...attachCommand(sessionId),
    model: 'fake-reasoning',
    effort: 'high',
  });
  const firstReport = await h.nth(sessionId, 'agent.models');
  expect(firstReport.payload.currentModelId).toBe('fake-reasoning');
  expect(firstReport.seq).toBeGreaterThan((await h.nth(sessionId, 'session.ready')).seq);
  h.server.sendCommand(promptCommand(sessionId));
  const pending = await h.nth(sessionId, 'permission.requested');
  const configure = {
    kind: 'session.configure' as const,
    sessionId,
    commandId: randomUUID(),
    model: null,
    effort: 'low' as const,
    approvalMode: 'auto_approve' as const,
  };
  h.server.sendCommand(configure);
  expect((await h.nth(sessionId, 'session.configured')).payload).toEqual({
    commandId: configure.commandId,
    model: null,
    effort: 'low',
    approvalMode: 'auto_approve',
  });
  expect(h.storage.ofType(sessionId, 'agent.models')).toHaveLength(1);
  expect(h.storage.ofType(sessionId, 'permission.resolved')).toHaveLength(0);
  h.server.sendCommand(promptCommand(sessionId));
  h.server.sendCommand({ kind: 'session.cancel', sessionId, commandId: randomUUID() });
  expect((await h.nth(sessionId, 'permission.resolved')).payload).toMatchObject({
    requestId: pending.payload.requestId,
    source: 'cancelled',
  });
  expect((await h.nth(sessionId, 'turn.completed')).payload.stopReason).toBe('cancelled');
  expect((await h.nth(sessionId, 'agent.models', 2)).payload.currentModelId).toBe('fake-default');
  expect((await h.nth(sessionId, 'permission.resolved', 2)).payload).toMatchObject({
    decision: 'allow',
    optionId: 'allow',
    source: 'approval_mode',
  });
  expect((await h.nth(sessionId, 'turn.completed', 2)).payload.stopReason).toBe('end_turn');

  h.server.sendCommand({
    kind: 'session.configure',
    sessionId,
    commandId: randomUUID(),
    model: 'absent',
  });
  await h.nth(sessionId, 'session.configured', 2);
  h.server.sendCommand(promptCommand(sessionId));
  expect((await h.nth(sessionId, 'agent.error')).payload).toMatchObject({
    fatal: false,
    code: 'model_unavailable',
  });
  expect((await h.nth(sessionId, 'turn.completed', 3)).payload.stopReason).toBe('end_turn');
  expect(h.storage.ofType(sessionId, 'agent.models')).toHaveLength(2);
});

it('applies agent options from attach, changes them by patch and refuses those a model lacks', async () => {
  const h = await Harness.create();
  harness = h;
  await h.startRunner();
  const sessionId = randomUUID();
  h.server.sendCommand({
    ...attachCommand(sessionId),
    model: 'fake-reasoning',
    agentOptions: { fastMode: true, autoCompactWindow: '1m' },
  });
  expect((await h.nth(sessionId, 'agent.models')).payload.currentModelId).toBe('fake-reasoning');
  const patch = {
    kind: 'session.configure' as const,
    sessionId,
    commandId: randomUUID(),
    agentOptions: { fastMode: false, ultracode: true },
  };
  h.server.sendCommand(patch);
  // The whole configuration in effect, options that are on only.
  expect((await h.nth(sessionId, 'session.configured')).payload).toEqual({
    commandId: patch.commandId,
    model: 'fake-reasoning',
    effort: null,
    approvalMode: 'approve_for_me',
    agentOptions: { ultracode: true, autoCompactWindow: '1m' },
  });
  // Fake Default takes no option: the next turn says which, and the model
  // change still applies, without them.
  h.server.sendCommand({
    kind: 'session.configure',
    sessionId,
    commandId: randomUUID(),
    model: null,
  });
  await h.nth(sessionId, 'session.configured', 2);
  h.server.sendCommand({ ...promptCommand(sessionId), text: FAKE_OPTIONS_PROMPT });
  expect((await h.nth(sessionId, 'agent.error')).payload).toMatchObject({
    fatal: false,
    code: 'agent_option_refused',
    message: 'Fake Default does not take ultracode',
  });
  // What applies is published: Postgres and the picker follow.
  const dropped = (await h.nth(sessionId, 'session.configured', 3)).payload;
  expect(dropped).toMatchObject({ model: null, effort: null });
  expect(dropped).not.toHaveProperty('agentOptions');
  await h.nth(sessionId, 'turn.completed');
  expect(JSON.parse((await h.nth(sessionId, 'assistant.delta')).payload.text)).toEqual({
    model: 'fake-default',
    effort: null,
    agentOptions: {},
  });
  const back = {
    kind: 'session.configure' as const,
    sessionId,
    commandId: randomUUID(),
    model: 'fake-reasoning',
    agentOptions: { fastMode: true },
  };
  h.server.sendCommand(back);
  expect((await h.nth(sessionId, 'session.configured', 4)).payload).toMatchObject({
    commandId: back.commandId,
    model: 'fake-reasoning',
    agentOptions: { fastMode: true },
  });
});

it("applies a new session's three options in the agent's first configuration, before the first turn", async () => {
  const h = await Harness.create();
  harness = h;
  await h.startRunner();
  const sessionId = randomUUID();
  const agentOptions = { fastMode: true, ultracode: true, autoCompactWindow: '500k' as const };
  h.server.sendCommand({
    ...attachCommand(sessionId),
    model: 'fake-reasoning',
    effort: 'xhigh',
    agentOptions,
  });
  await h.nth(sessionId, 'session.ready');
  // The first turn asks the agent what it runs with: nothing else configured it.
  h.server.sendCommand({ ...promptCommand(sessionId), text: FAKE_OPTIONS_PROMPT });
  await h.nth(sessionId, 'turn.completed');
  expect(JSON.parse((await h.nth(sessionId, 'assistant.delta')).payload.text)).toEqual({
    model: 'fake-reasoning',
    effort: 'xhigh',
    agentOptions,
  });
  // Accepted as asked: no notice, and no corrected configuration.
  expect(h.storage.ofType(sessionId, 'agent.error')).toHaveLength(0);
  expect(h.storage.ofType(sessionId, 'session.configured')).toHaveLength(0);
});

it('drops an option the started agent refuses, says which and why, and keeps the model and the effort', async () => {
  const h = await Harness.create();
  harness = h;
  await h.startRunner();
  const sessionId = randomUUID();
  // The catalog did not say what Fake Default takes, so the session was
  // created with fast mode: the agent refuses it when it starts.
  h.server.sendCommand({
    ...attachCommand(sessionId),
    model: null,
    effort: 'medium',
    agentOptions: { fastMode: true, autoCompactWindow: '200k' },
  });
  expect((await h.nth(sessionId, 'agent.error')).payload).toEqual({
    turnId: null,
    fatal: false,
    code: 'agent_option_refused',
    message: 'Fake Default does not take fast mode',
  });
  const configured = (await h.nth(sessionId, 'session.configured')).payload;
  expect(configured).toMatchObject({ model: null, effort: 'medium' });
  expect(configured).not.toHaveProperty('agentOptions');
  // The session continues without it, on the model and the effort asked for.
  h.server.sendCommand({ ...promptCommand(sessionId), text: FAKE_OPTIONS_PROMPT });
  expect((await h.nth(sessionId, 'turn.completed')).payload.stopReason).toBe('end_turn');
  expect(JSON.parse((await h.nth(sessionId, 'assistant.delta')).payload.text)).toEqual({
    model: 'fake-default',
    effort: 'medium',
    agentOptions: {},
  });
  expect(h.storage.ofType(sessionId, 'agent.error')).toHaveLength(1);
});

it.each([
  [{ fastMode: true }, 'Fake Default does not take fast mode'],
  [{ ultracode: true }, 'Fake Default does not take ultracode'],
  [{ autoCompactWindow: '500k' as const }, 'Fake Default does not take auto-compact window 500k'],
])(
  'drops %j at agent start with a note naming it, and keeps the chosen effort',
  async (agentOptions, message) => {
    const h = await Harness.create();
    harness = h;
    await h.startRunner();
    const sessionId = randomUUID();
    h.server.sendCommand({ ...attachCommand(sessionId), model: null, effort: 'low', agentOptions });
    expect((await h.nth(sessionId, 'agent.error')).payload).toEqual({
      turnId: null,
      fatal: false,
      code: 'agent_option_refused',
      message,
    });
    const configured = (await h.nth(sessionId, 'session.configured')).payload;
    expect(configured).toMatchObject({ model: null, effort: 'low' });
    expect(configured).not.toHaveProperty('agentOptions');
    h.server.sendCommand({ ...promptCommand(sessionId), text: FAKE_OPTIONS_PROMPT });
    await h.nth(sessionId, 'turn.completed');
    expect(JSON.parse((await h.nth(sessionId, 'assistant.delta')).payload.text)).toEqual({
      model: 'fake-default',
      effort: 'low',
      agentOptions: {},
    });
  },
);

it('records a fast mode the agent turned off on its own, so a new driver does not turn it back on', async () => {
  const h = await Harness.create();
  harness = h;
  await h.startRunner();
  const sessionId = randomUUID();
  h.server.sendCommand({
    ...attachCommand(sessionId),
    model: 'fake-reasoning',
    agentOptions: { fastMode: true, autoCompactWindow: '1m' },
  });
  await h.nth(sessionId, 'agent.models');
  // The fake agent drops fast mode during the turn, as Claude Code does on a refusal.
  h.server.sendCommand({ ...promptCommand(sessionId), text: '[fake:refuse-fast]' });
  await h.nth(sessionId, 'turn.completed');
  expect((await h.nth(sessionId, 'agent.error')).payload).toMatchObject({
    code: 'agent_option_refused',
    fatal: false,
  });
  // Published as the configuration in effect: Postgres and the picker follow.
  expect((await h.nth(sessionId, 'session.configured')).payload).toMatchObject({
    model: 'fake-reasoning',
    agentOptions: { autoCompactWindow: '1m' },
  });
  expect((await h.nth(sessionId, 'session.configured')).payload.agentOptions).not.toHaveProperty(
    'fastMode',
  );
});

it('writes the corrected configuration once even when its first append fails', async () => {
  const h = await Harness.create();
  harness = h;
  await h.startRunner();
  const sessionId = randomUUID();
  h.server.sendCommand({
    ...attachCommand(sessionId),
    model: 'fake-reasoning',
    agentOptions: { fastMode: true, autoCompactWindow: '1m' },
  });
  await h.nth(sessionId, 'agent.models');
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the store as this
  const append = SessionStore.prototype.append;
  let failed = false;
  vi.spyOn(SessionStore.prototype, 'append').mockImplementation(function (
    this: SessionStore,
    event,
  ) {
    if (!failed && event.type === 'session.configured') {
      failed = true;
      return Promise.reject(new Error('synthetic ENOSPC'));
    }
    return append.call(this, event);
  });
  h.server.sendCommand({ ...promptCommand(sessionId), text: '[fake:refuse-fast]' });
  // Replayed from the pending event saved with the reverted state.
  const configured = await h.nth(sessionId, 'session.configured');
  expect(failed).toBe(true);
  expect(configured.payload.agentOptions).toEqual({ autoCompactWindow: '1m' });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(h.storage.ofType(sessionId, 'session.configured')).toHaveLength(1);
});

it('keeps a settings command accepted while the driver was refusing an older one', async () => {
  const h = await Harness.create();
  harness = h;
  // The fake driver, except that the model `gated` is refused once the test says so.
  let started!: () => void;
  const refusing = new Promise<void>((resolve) => {
    started = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await h.startRunner({
    driverFactory: (id, options) => {
      const driver = fakeOnlyDriverFactory(id, options);
      return {
        ...driver,
        id: driver.id,
        startSession: async (ctx) => {
          const session: AgentSession = await createDriver('fake', options).startSession(ctx);
          const configure = session.configure?.bind(session);
          session.configure = async (settings) => {
            if (settings.model !== 'gated') return configure?.(settings);
            started();
            await gate;
            throw new Error('The gated model is refused');
          };
          return session;
        },
      };
    },
  });
  const sessionId = randomUUID();
  h.server.sendCommand(attachCommand(sessionId));
  await h.nth(sessionId, 'agent.models');
  h.server.sendCommand({
    kind: 'session.configure',
    sessionId,
    commandId: randomUUID(),
    model: 'gated',
  });
  await h.nth(sessionId, 'session.configured');
  h.server.sendCommand({ ...promptCommand(sessionId), text: '[fake:refuse-fast]' });
  await refusing;
  // Accepted while the driver is still refusing `gated`.
  const newer = {
    kind: 'session.configure' as const,
    sessionId,
    commandId: randomUUID(),
    model: null,
  };
  h.server.sendCommand(newer);
  await h.nth(sessionId, 'session.configured', 2);
  release();
  await h.nth(sessionId, 'agent.error');
  await h.nth(sessionId, 'turn.completed');
  // No rollback over the newer command: its configuration stays the last one.
  const configured = h.storage.ofType(sessionId, 'session.configured');
  expect(configured).toHaveLength(2);
  expect(configured[1]?.payload).toMatchObject({ commandId: newer.commandId, model: null });
});

it('enforces the startup deadline while the driver applies attach settings', async () => {
  const h = await Harness.create();
  harness = h;
  const sessionId = randomUUID();
  let release!: () => void;
  const stalled = new Promise<void>((resolve) => {
    release = resolve;
  });
  const configure = vi.fn(() => stalled);
  const close = vi.fn(() => Promise.resolve());
  try {
    await h.startRunner({
      config: { agentStartupTimeoutMs: 200 },
      driverFactory: () => ({
        id: 'fake',
        startSession: () =>
          Promise.resolve({
            configure,
            close,
            runTurn: () => Promise.resolve({ stopReason: 'end_turn', usage: null }),
          }),
      }),
    });
    h.server.sendCommand({ ...attachCommand(sessionId), model: 'stalled' });
    const error = await h.nth(sessionId, 'agent.error');
    expect(error.payload).toMatchObject({ fatal: true, code: 'driver_start_failed' });
    expect(error.payload.message).toMatch(/startup timed out/i);
    expect(configure).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(h.storage.ofType(sessionId, 'session.ready')).toEqual([]);
  } finally {
    release();
  }
});

it.each(['session.cancel', 'session.detach'] as const)(
  'enforces the %s deadline during a model change with a queued prompt',
  async (kind) => {
    const h = await Harness.create();
    harness = h;
    const sessionId = randomUUID();
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const configure = vi.fn(() => stalled);
    const close = vi.fn(() => Promise.resolve());
    const runTurn = vi.fn(() => Promise.resolve({ stopReason: 'end_turn' as const, usage: null }));
    try {
      await h.startRunner({
        config: {
          agentCancelGraceMs: kind === 'session.cancel' ? 50 : 60_000,
          agentDetachGraceMs: 50,
        },
        driverFactory: () => ({
          id: 'fake',
          startSession: () => Promise.resolve({ configure, runTurn, close }),
        }),
      });
      await h.attach(sessionId);
      h.server.sendCommand({
        kind: 'session.configure',
        sessionId,
        commandId: randomUUID(),
        model: 'stalled',
      });
      await h.nth(sessionId, 'session.configured');
      h.server.sendCommand(promptCommand(sessionId));
      await waitFor(() => configure.mock.calls.length === 1, 'settings requested');
      const queued = promptCommand(sessionId);
      h.server.sendCommand(queued);
      await h.nth(sessionId, 'user.message', 2);
      const command = { commandId: randomUUID(), sessionId };
      h.server.sendCommand(
        kind === 'session.cancel'
          ? { ...command, kind }
          : { ...command, kind, reason: 'stop_requested' },
      );
      const completed = await h.nth(sessionId, 'turn.completed');
      expect(close).toHaveBeenCalledOnce();
      expect(runTurn).not.toHaveBeenCalled();
      if (kind === 'session.cancel') {
        expect(completed.payload.stopReason).toBe('error');
        expect((await h.nth(sessionId, 'agent.error')).payload).toMatchObject({
          code: 'driver_cancel_timeout',
          fatal: true,
        });
        h.server.sendCommand({
          kind: 'session.detach',
          commandId: randomUUID(),
          sessionId,
          reason: 'driver_failed',
        });
      } else {
        expect(completed.payload.stopReason).toBe('cancelled');
      }
      expect((await h.nth(sessionId, 'prompt.cancelled')).payload).toEqual({
        commandId: queued.commandId,
        reason: 'detached',
      });
      expect((await h.nth(sessionId, 'session.detached')).payload.reason).toBe(
        kind === 'session.cancel' ? 'driver_failed' : 'stop_requested',
      );
      if (kind === 'session.detach') expect(h.storage.ofType(sessionId, 'agent.error')).toEqual([]);
      expect(h.storage.ofType(sessionId, 'turn.started')).toHaveLength(1);
    } finally {
      release();
    }
  },
);

it.each([
  [undefined, 'read', 'user'],
  ['approve_for_me', 'read', 'approval_mode'],
  ['approve_for_me', 'edit', 'user'],
  ['auto', 'edit', 'approval_mode'],
  ['auto', 'execute', 'user'],
  ['auto_approve', 'execute', 'approval_mode'],
] as const)('uses policy %s to handle %s from %s', async (approvalMode, kind, source) => {
  const h = await runtimeHarness(async (turn) => {
    turn.emit({
      type: 'tool.call',
      payload: {
        turnId: turn.turnId,
        toolCallId: 'tool',
        kind,
        name: kind,
        title: kind,
        input: null,
      },
    });
    const answer = await turn.requestPermission({
      toolCallId: 'tool',
      title: 'permission',
      description: null,
      options: [
        { optionId: 'lasting', kind: 'allow_always', label: 'Always' },
        { optionId: 'once', kind: 'allow_once', label: 'Once' },
      ],
    });
    expect(answer).toEqual({ decision: 'allow', optionId: 'once' });
    return { stopReason: 'end_turn', usage: null };
  });
  direct = h;
  const sessionId = h.store.sessionId;
  if (approvalMode !== undefined) {
    await h.command({
      kind: 'session.configure',
      sessionId,
      commandId: randomUUID(),
      approvalMode,
    });
  }
  await h.prompt();
  await waitFor(
    async () =>
      (await readBufferedEvents(h.store)).some(({ type }) => type === 'permission.requested'),
    'permission requested',
  );
  const request = (await readBufferedEvents(h.store)).find(
    (event) => event.type === 'permission.requested',
  );
  if (request === undefined) throw new Error('Missing permission request');
  if (source === 'user') {
    await h.command({
      kind: 'session.permission',
      sessionId,
      commandId: randomUUID(),
      requestId: request.payload.requestId,
      decision: 'allow',
      optionId: null,
    });
  }
  await waitFor(
    async () => (await readBufferedEvents(h.store)).some(({ type }) => type === 'turn.completed'),
    'turn completed',
  );
  const resolved = (await readBufferedEvents(h.store)).find(
    ({ type }) => type === 'permission.resolved',
  );
  expect(resolved).toMatchObject({ payload: { decision: 'allow', optionId: 'once', source } });
  if (source === 'approval_mode') expect(resolved?.seq).toBe(request.seq + 1);
});

it('rejects cancelling an unknown prompt instead of leaving the command unanswered', async () => {
  const h = await runtimeHarness(() => Promise.resolve({ stopReason: 'end_turn', usage: null }));
  direct = h;
  const result = await h.command({
    kind: 'session.cancel_prompt',
    commandId: randomUUID(),
    sessionId: h.store.sessionId,
    promptCommandId: randomUUID(),
  });
  expect(result).toEqual({ acked: false, rejected: 'Prompt is not queued' });
});

it.each([
  ['agent', 'user'],
  ['rule', 'approval_mode'],
] as const)(
  'in Auto, when the %s decides, an edit request is answered by the %s',
  async (decider, source) => {
    const modes: string[] = [];
    const turnFn = async (turn: Parameters<AgentSession['runTurn']>[0]) => {
      turn.emit({
        type: 'tool.call',
        payload: {
          turnId: turn.turnId,
          toolCallId: 'tool',
          kind: 'edit',
          name: 'edit',
          title: 'edit',
          input: null,
        },
      });
      const answer = await turn.requestPermission({
        toolCallId: 'tool',
        title: 'permission',
        description: null,
        options: [{ optionId: 'once', kind: 'allow_once', label: 'Once' }],
      });
      expect(answer).toEqual({ decision: 'allow', optionId: 'once' });
      return { stopReason: 'end_turn' as const, usage: null };
    };
    const h = await runtimeHarness(turnFn, {
      startSession: () =>
        Promise.resolve({
          runTurn: turnFn,
          close: () => Promise.resolve(),
          applyApprovalMode: (mode) => {
            modes.push(mode);
            return Promise.resolve(
              mode !== 'auto'
                ? { decider: 'rule' as const }
                : decider === 'agent'
                  ? { decider: 'agent' as const }
                  : { decider: 'rule' as const, notice: 'The fixed approval rule decides.' },
            );
          },
        }),
    });
    direct = h;
    const sessionId = h.store.sessionId;
    await h.command({
      kind: 'session.configure',
      sessionId,
      commandId: randomUUID(),
      approvalMode: 'auto',
    });
    await h.prompt();
    await waitFor(
      async () =>
        (await readBufferedEvents(h.store)).some(({ type }) => type === 'permission.requested'),
      'permission requested',
    );
    const request = (await readBufferedEvents(h.store)).find(
      (event) => event.type === 'permission.requested',
    );
    if (request === undefined) throw new Error('Missing permission request');
    // The server notifies a request the agent's own judgement asks about.
    expect(request.payload.agentDecides).toBe(decider === 'agent' ? true : undefined);
    if (source === 'user') {
      // A change of approval mode during the turn reaches the agent at once.
      await h.command({
        kind: 'session.configure',
        sessionId,
        commandId: randomUUID(),
        approvalMode: 'approve_for_me',
      });
      await waitFor(() => Promise.resolve(modes.length === 2), 'mode applied again');
      expect(modes).toEqual(['auto', 'approve_for_me']);
      await h.command({
        kind: 'session.permission',
        sessionId,
        commandId: randomUUID(),
        requestId: request.payload.requestId,
        decision: 'allow',
        optionId: null,
      });
    }
    await waitFor(
      async () => (await readBufferedEvents(h.store)).some(({ type }) => type === 'turn.completed'),
      'turn completed',
    );
    const events = await readBufferedEvents(h.store);
    expect(events.find(({ type }) => type === 'permission.resolved')).toMatchObject({
      payload: { decision: 'allow', optionId: 'once', source },
    });
    const notices = events.filter(
      (event) => event.type === 'agent.error' && event.payload.code === 'approval_mode_fallback',
    );
    expect(notices).toHaveLength(decider === 'rule' ? 1 : 0);
  },
);

/** The stricter mode reaches the agent before it is recorded as applied. */
async function switchingHarness(options: { confirm: boolean; timeoutMs?: number }) {
  const modes: string[] = [];
  let leaveAuto: (() => void) | undefined;
  let openGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  const turnFn = async (turn: Parameters<AgentSession['runTurn']>[0]) => {
    // A function: the signal can be aborted while the turn waits.
    const aborted = () => turn.signal.aborted;
    await gate;
    if (aborted()) return { stopReason: 'cancelled' as const, usage: null };
    turn.emit({
      type: 'tool.call',
      payload: {
        turnId: turn.turnId,
        toolCallId: 'edit',
        kind: 'edit',
        name: 'edit',
        title: 'edit',
        input: null,
      },
    });
    await turn.requestPermission({
      toolCallId: 'edit',
      title: 'permission',
      description: null,
      options: [{ optionId: 'once', kind: 'allow_once', label: 'Once' }],
    });
    return {
      stopReason: aborted() ? ('cancelled' as const) : ('end_turn' as const),
      usage: null,
    };
  };
  const h = await runtimeHarness(turnFn, {
    ...(options.timeoutMs === undefined ? {} : { approvalSwitchTimeoutMs: options.timeoutMs }),
    startSession: () =>
      Promise.resolve({
        runTurn: turnFn,
        close: () => Promise.resolve(),
        applyApprovalMode: (mode) => {
          modes.push(mode);
          if (mode === 'auto') return Promise.resolve({ decider: 'agent' as const });
          // Claude Code takes its time leaving auto mode, or never does.
          return new Promise((resolve) => {
            if (options.confirm) {
              leaveAuto = () => {
                resolve({ decider: 'rule' as const });
              };
            }
          });
        },
      }),
  });
  direct = h;
  const sessionId = h.store.sessionId;
  await h.command({
    kind: 'session.configure',
    sessionId,
    commandId: randomUUID(),
    approvalMode: 'auto',
  });
  await h.prompt();
  await waitFor(() => Promise.resolve(modes.length === 1), 'auto applied at the turn start');
  const recorded = async () =>
    (await readBufferedEvents(h.store)).some(
      (event) =>
        event.type === 'session.configured' && event.payload.approvalMode === 'approve_for_me',
    );
  const changing = h.command({
    kind: 'session.configure',
    sessionId,
    commandId: randomUUID(),
    approvalMode: 'approve_for_me',
  });
  await waitFor(() => Promise.resolve(modes.length === 2), 'switch asked of the agent');
  return { h, sessionId, changing, recorded, leaveAuto: () => leaveAuto?.(), openGate };
}

it('decides by the stricter mode, and records it only once the agent left auto', async () => {
  const run = await switchingHarness({ confirm: true });
  run.openGate();
  await waitFor(
    async () =>
      (await readBufferedEvents(run.h.store)).some(({ type }) => type === 'permission.requested'),
    'request during the switch',
  );
  const events = await readBufferedEvents(run.h.store);
  const request = events.find((event) => event.type === 'permission.requested');
  if (request === undefined) throw new Error('Missing permission request');
  // Ask me decides on the runner's side: the edit Auto would allow is asked.
  expect(events.some(({ type }) => type === 'permission.resolved')).toBe(false);
  expect(await run.recorded()).toBe(false);
  run.leaveAuto();
  await run.changing;
  await waitFor(run.recorded, 'stricter mode recorded');
  await run.h.command({
    kind: 'session.permission',
    sessionId: run.sessionId,
    commandId: randomUUID(),
    requestId: request.payload.requestId,
    decision: 'allow',
    optionId: null,
  });
  await waitFor(
    async () =>
      (await readBufferedEvents(run.h.store)).some(({ type }) => type === 'turn.completed'),
    'turn completed',
  );
});

it('stops the turn when the agent never confirms the stricter mode', async () => {
  const run = await switchingHarness({ confirm: false, timeoutMs: 50 });
  await run.changing;
  await waitFor(run.recorded, 'stricter mode recorded');
  run.openGate();
  await waitFor(
    async () =>
      (await readBufferedEvents(run.h.store)).some(
        (event) => event.type === 'turn.completed' && event.payload.stopReason === 'cancelled',
      ),
    'turn stopped',
  );
  const types = (await readBufferedEvents(run.h.store)).map(({ type }) => type);
  // Stopped before the switch was recorded as applied.
  expect(types.lastIndexOf('session.configured')).toBeGreaterThan(-1);
  expect(types).not.toContain('permission.resolved');
});
