import { MAX_EVENT_TEXT_CHARS } from '@app/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { waitFor } from './helpers.js';
import { type RuntimeHarness, runtimeHarness } from './runtime-harness.js';

let harness: RuntimeHarness | null = null;

afterEach(async () => {
  await harness?.cleanup();
  harness = null;
});

describe('F09: every event stays deliverable', () => {
  it('truncates a tool output above the per-event text limit and marks it', async () => {
    harness = await runtimeHarness((turn) => {
      turn.emit({
        type: 'tool.result',
        payload: {
          turnId: turn.turnId,
          toolCallId: 'c',
          status: 'completed',
          output: 'x'.repeat(MAX_EVENT_TEXT_CHARS + 10),
        },
      });
      return Promise.resolve({ stopReason: 'end_turn', usage: null });
    });
    const h = harness;
    await h.prompt();
    await waitFor(() => h.store.eventsAfter(0).some((e) => e.type === 'turn.completed'), 'turn');
    const result = h.store.eventsAfter(0).find((e) => e.type === 'tool.result');
    if (result?.type !== 'tool.result') throw new Error('no tool.result');
    expect(result.payload.truncated).toBe(true);
    expect(result.payload.output.length).toBeLessThan(MAX_EVENT_TEXT_CHARS + 100);
  });
});
