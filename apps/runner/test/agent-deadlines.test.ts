import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk/unstable';
import { foldSessionActivity } from '@app/protocol';
import { expect, it, vi } from 'vitest';
import type { TurnContext, TurnResult } from '../src/drivers/agent-driver.js';
import { ClaudeCodeDriver } from '../src/drivers/claude-code-driver.js';
import { CodexDriver } from '../src/drivers/codex-driver.js';
import { attachCommand, Harness, TEST_SPEED, typesOf, waitFor } from './helpers.js';

const deadlines = { fakeSpeed: TEST_SPEED, agentStartupTimeoutMs: 200, agentCancelGraceMs: 50 };
const testDeadline = 2000;

it.each([
  ['claude-code', 'detach'],
  ['claude-code', 'timeout'],
  ['codex', 'detach'],
  ['codex', 'timeout'],
] as const)('F14: %s releases a silent startup on %s', async (id, action) => {
  const h = await Harness.create();
  const sessionId = randomUUID();
  let initializing = false;
  const input = new PassThrough();
  const output = new PassThrough();
  output.on('data', () => {
    initializing = true;
  });
  let endPeer: () => void = () => undefined;
  const peer = new ReadableStream<acp.AnyMessage>({
    start: (controller) => {
      endPeer = () => {
        controller.close();
      };
    },
    cancel: () => {
      endPeer = () => undefined;
    },
  });
  const claude = new ClaudeCodeDriver({
    connect: () => ({
      target: {
        readable: peer,
        writable: new WritableStream({
          write: () => {
            initializing = true;
          },
        }),
      },
      process: null,
    }),
  });
  const codex = new CodexDriver(h.dataDir, { connect: () => ({ input, output, process: null }) });
  try {
    await h.startRunner({
      config: { ...deadlines, agentStartupTimeoutMs: action === 'detach' ? 60_000 : 200 },
      driverFactory: () => (id === 'claude-code' ? claude : codex),
    });
    h.server.sendCommand(attachCommand(sessionId, { driver: id }));
    await waitFor(() => initializing, 'initialization request', testDeadline);
    if (action === 'detach') {
      h.server.sendCommand({
        kind: 'session.detach',
        commandId: randomUUID(),
        sessionId,
        reason: 'stop_requested',
      });
      await waitFor(
        () => typesOf(h.storage, sessionId).includes('session.detached'),
        'detach during initialization',
        testDeadline,
      );
      expect(typesOf(h.storage, sessionId).at(-1)).toBe('session.detached');
      expect(h.storage.ofType(sessionId, 'agent.error')).toEqual([]);
    } else {
      await waitFor(
        () => h.storage.ofType(sessionId, 'agent.error').length === 1,
        'driver startup timeout',
        testDeadline,
      );
      const error = h.storage.ofType(sessionId, 'agent.error')[0]?.payload;
      expect(error).toMatchObject({
        code: 'driver_start_failed',
        fatal: true,
      });
      expect(error?.message).toMatch(/startup timed out/i);
    }
    expect(h.storage.ofType(sessionId, 'session.ready')).toEqual([]);
  } finally {
    input.end();
    output.end();
    endPeer();
    await h.cleanup();
  }
});

it.each([
  { kind: 'session.cancel', alreadyCancelled: false },
  { kind: 'session.detach', alreadyCancelled: false },
  { kind: 'session.detach', alreadyCancelled: true },
] as const)(
  'F14: $kind closes a driver that ignores cancellation (already cancelled: $alreadyCancelled)',
  async ({ kind, alreadyCancelled }) => {
    const h = await Harness.create();
    const sessionId = randomUUID();
    let release: (result: TurnResult) => void = () => undefined;
    const stuck = new Promise<TurnResult>((resolve) => {
      release = resolve;
    });
    const runTurn = vi.fn((_turn: TurnContext) => stuck);
    const close = vi.fn(() => Promise.resolve());
    const config = {
      ...deadlines,
      agentCancelGraceMs: kind === 'session.cancel' ? 50 : 60_000,
      agentDetachGraceMs: 50,
    };
    try {
      await h.startRunner({
        config,
        driverFactory: () => ({
          id: 'fake',
          startSession: () => Promise.resolve({ runTurn, close }),
        }),
      });
      await h.attach(sessionId);
      h.server.sendCommand({
        kind: 'session.prompt',
        commandId: randomUUID(),
        sessionId,
        text: 'wait',
      });
      await waitFor(() => runTurn.mock.calls.length === 1, 'running turn', testDeadline);
      if (alreadyCancelled) {
        h.server.sendCommand({ kind: 'session.cancel', commandId: randomUUID(), sessionId });
        await waitFor(
          () => runTurn.mock.calls[0]?.[0].signal.aborted === true,
          'cancellation before detach',
          testDeadline,
        );
      }
      const command = { commandId: randomUUID(), sessionId };
      h.server.sendCommand(
        kind === 'session.cancel'
          ? { ...command, kind }
          : { ...command, kind, reason: 'stop_requested' },
      );
      await waitFor(
        () => h.storage.ofType(sessionId, 'turn.completed').length === 1,
        'turn completion after cancellation',
        testDeadline,
      );
      const completed = h.storage.ofType(sessionId, 'turn.completed')[0];
      expect(close).toHaveBeenCalledTimes(1);
      if (kind === 'session.detach') {
        await h.nth(sessionId, 'session.detached');
        expect(completed?.payload.stopReason).toBe('cancelled');
        expect(h.storage.ofType(sessionId, 'agent.error')).toEqual([]);
        expect(typesOf(h.storage, sessionId).at(-1)).toBe('session.detached');
      } else {
        expect(foldSessionActivity(h.storage.list(sessionId)).activity).toBe('failed');
        expect(completed?.payload.stopReason).toBe('error');
        const errors = h.storage.ofType(sessionId, 'agent.error');
        expect(errors).toHaveLength(1);
        expect(errors[0]?.payload).toMatchObject({
          turnId: completed?.payload.turnId,
          code: 'driver_cancel_timeout',
          fatal: true,
        });
        expect(typesOf(h.storage, sessionId).slice(-2)).toEqual(['agent.error', 'turn.completed']);
        const queuedId = randomUUID();
        h.server.sendCommand({
          kind: 'session.prompt',
          commandId: queuedId,
          sessionId,
          text: 'again',
        });
        await h.nth(sessionId, 'user.message', 2);
        h.server.sendCommand({
          kind: 'session.detach',
          commandId: randomUUID(),
          sessionId,
          reason: 'driver_failed',
        });
        expect((await h.nth(sessionId, 'prompt.cancelled')).payload).toEqual({
          commandId: queuedId,
          reason: 'detached',
        });
        expect((await h.nth(sessionId, 'session.detached')).payload.reason).toBe('driver_failed');
        expect(h.storage.ofType(sessionId, 'turn.started')).toHaveLength(1);
        expect(runTurn).toHaveBeenCalledTimes(1);
      }
    } finally {
      release({ stopReason: 'end_turn', usage: null });
      await h.cleanup();
    }
  },
);
