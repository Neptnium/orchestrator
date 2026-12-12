import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type DriverSessionContext,
  FatalDriverError,
  type TurnContext,
  type TurnResult,
} from '../src/drivers/agent-driver.js';
import { readBufferedEvents, waitFor } from './helpers.js';
import { type RuntimeHarness, runtimeHarness } from './runtime-harness.js';

let harness: RuntimeHarness | null = null;

afterEach(async () => {
  await harness?.cleanup();
  harness = null;
});

describe('F06: a fatal driver error stops the session runtime', () => {
  it('records a fatal agent.error, ends the turn and drains queued prompts on detach', async () => {
    let ctx: DriverSessionContext | null = null;
    let closed = 0;
    let turns = 0;
    const runTurn = async (turn: TurnContext): Promise<TurnResult> => {
      turns += 1;
      ctx?.onFatal?.(
        new FatalDriverError(
          'Claude Code switched to bypassPermissions',
          'permission_mode_changed',
        ),
      );
      if (!turn.signal.aborted) {
        await new Promise<void>((resolve) => {
          turn.signal.addEventListener(
            'abort',
            () => {
              resolve();
            },
            { once: true },
          );
        });
      }
      return { stopReason: 'cancelled', usage: null };
    };
    harness = await runtimeHarness(runTurn, {
      startSession: (context) => {
        ctx = context;
        return Promise.resolve({
          runTurn,
          close: () => {
            closed += 1;
            return Promise.resolve();
          },
        });
      },
    });
    const h = harness;
    await h.prompt('first');
    await waitFor(
      async () => (await readBufferedEvents(h.store)).some((e) => e.type === 'turn.completed'),
      'turn 1',
    );
    const events = await readBufferedEvents(h.store);
    const error = events.find((e) => e.type === 'agent.error');
    expect(error?.payload).toMatchObject({ code: 'permission_mode_changed', fatal: true });
    expect(events.find((e) => e.type === 'turn.completed')?.payload).toMatchObject({
      stopReason: 'error',
    });
    expect(closed).toBe(1);
    const sessionId = h.runtime.sessionId;
    const queuedId = randomUUID();
    expect(
      await h.command({ kind: 'session.prompt', commandId: queuedId, sessionId, text: 'second' }),
    ).toEqual({ acked: true, rejected: null });
    await h.command({
      kind: 'session.detach',
      commandId: randomUUID(),
      sessionId,
      reason: 'driver_failed',
    });
    await waitFor(
      async () => (await readBufferedEvents(h.store)).at(-1)?.type === 'session.detached',
      'detached after failure',
    );
    expect(turns).toBe(1);
    const drained = await readBufferedEvents(h.store);
    expect(drained.filter((event) => event.type === 'turn.started')).toHaveLength(1);
    expect(drained.at(-2)).toMatchObject({
      type: 'prompt.cancelled',
      payload: { commandId: queuedId, reason: 'detached' },
    });
    expect(drained.at(-1)?.payload).toEqual({ reason: 'driver_failed' });
  });
});
