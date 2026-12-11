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
  it('rejects session.configure, session.cancel_prompt and session.stop_task instead of leaving them unanswered', async () => {
    harness = await runtimeHarness(() => Promise.resolve({ stopReason: 'end_turn', usage: null }));
    const sessionId = harness.store.sessionId;
    const before = (await readBufferedEvents(harness.store)).length;
    const configure = await harness.command({
      kind: 'session.configure',
      commandId: randomUUID(),
      sessionId,
      approvalMode: 'auto',
    });
    expect(configure).toEqual({
      acked: false,
      rejected: 'session.configure is not supported by this runner',
    });
    const cancelPrompt = await harness.command({
      kind: 'session.cancel_prompt',
      commandId: randomUUID(),
      sessionId,
      promptCommandId: randomUUID(),
    });
    expect(cancelPrompt).toEqual({
      acked: false,
      rejected: 'session.cancel_prompt is not supported by this runner',
    });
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
