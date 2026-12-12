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
  it('records a fatal agent.error, ends the turn and refuses later prompts', async () => {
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
    await h.prompt('second');
    await waitFor(
      async () =>
        (await readBufferedEvents(h.store)).filter((e) => e.type === 'turn.completed').length === 2,
      'turn 2',
    );
    expect(turns).toBe(1);
    expect(
      (await readBufferedEvents(h.store))
        .filter((e) => e.type === 'agent.error')
        .map((e) => e.payload),
    ).toContainEqual(expect.objectContaining({ code: 'driver_unavailable', fatal: true }));
  });
});
