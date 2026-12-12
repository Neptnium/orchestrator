import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { readBufferedEvents } from './helpers.js';
import { type RuntimeHarness, runtimeHarness } from './runtime-harness.js';

let harness: RuntimeHarness | null = null;

afterEach(async () => {
  await harness?.cleanup();
  harness = null;
});

describe('commands this runner does not implement yet', () => {
  it('rejects session.stop_task instead of leaving it unanswered', async () => {
    harness = await runtimeHarness(() => Promise.resolve({ stopReason: 'end_turn', usage: null }));
    const sessionId = harness.store.sessionId;
    const before = (await readBufferedEvents(harness.store)).length;
    const stopTask = await harness.command({
      kind: 'session.stop_task',
      commandId: randomUUID(),
      sessionId,
      taskId: 'bg-1',
    });
    expect(stopTask).toEqual({
      acked: false,
      rejected: 'session.stop_task is not supported by this runner',
    });
    expect(await readBufferedEvents(harness.store)).toHaveLength(before);
  });
});
