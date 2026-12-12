import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { secrets } from '../src/secrets.js';
import { readBufferedEvents, waitFor } from './helpers.js';
import { runtimeHarness, type RuntimeHarness } from './runtime-harness.js';

const sample = 'sample-value-for-cut-testing';

async function completed(harness: RuntimeHarness) {
  await waitFor(
    async () =>
      (await readBufferedEvents(harness.store)).some(({ type }) => type === 'turn.completed'),
    'turn completed',
  );
  return readBufferedEvents(harness.store);
}

it('writes masked pending text before a tool event and matches its continuation across cancellation', async () => {
  secrets.add(sample);
  const harness = await runtimeHarness(async (turn) => {
    const { turnId } = turn;
    turn.emit({
      type: 'assistant.delta',
      payload: { turnId, messageId: 'before', text: `start ${sample.slice(0, 1)}` },
    });
    turn.emit({
      type: 'tool.call',
      payload: {
        turnId,
        toolCallId: 'call',
        name: 'lookup',
        title: 'Lookup',
        kind: 'read',
        input: null,
      },
    });
    await sleep(60_000, undefined, { signal: turn.signal }).catch(() => undefined);
    turn.emit({
      type: 'assistant.delta',
      payload: { turnId, messageId: 'after', text: `${sample.slice(1)} done` },
    });
    return { stopReason: 'cancelled', usage: null };
  });
  try {
    await harness.prompt();
    await waitFor(
      async () =>
        (await readBufferedEvents(harness.store)).some(({ type }) => type === 'tool.call'),
      'tool call',
    );
    await harness.command({
      kind: 'session.cancel',
      commandId: randomUUID(),
      sessionId: harness.store.sessionId,
    });
    const events = await completed(harness);
    expect(
      events
        .filter((event) => event.type === 'assistant.delta' || event.type === 'tool.call')
        .map((event) =>
          event.type === 'assistant.delta'
            ? [event.type, event.payload.messageId, event.payload.text]
            : [event.type],
        ),
    ).toEqual([
      ['assistant.delta', 'before', 'start '],
      ['assistant.delta', 'before', '[redacted]'],
      ['tool.call'],
      ['assistant.delta', 'after', '[redacted] done'],
    ]);
    expect(JSON.stringify(events)).not.toContain(sample);
  } finally {
    await harness.cleanup();
  }
});

it('cuts a held prefix before writing a cancelled turn completion', async () => {
  secrets.add(sample);
  const harness = await runtimeHarness(async (turn) => {
    turn.emit({
      type: 'assistant.delta',
      payload: { turnId: turn.turnId, messageId: 'm', text: `start ${sample.slice(0, 8)}` },
    });
    await sleep(60_000, undefined, { signal: turn.signal });
    return { stopReason: 'end_turn', usage: null };
  });
  try {
    await harness.prompt();
    await waitFor(
      async () =>
        (await readBufferedEvents(harness.store)).some(({ type }) => type === 'assistant.delta'),
      'initial text',
    );
    await harness.command({
      kind: 'session.cancel',
      commandId: randomUUID(),
      sessionId: harness.store.sessionId,
    });
    const events = await completed(harness);
    expect(
      events.filter((event) => event.type === 'assistant.delta').map(({ payload }) => payload.text),
    ).toEqual(['start ', '[redacted]']);
    expect(events.at(-1)).toMatchObject({
      type: 'turn.completed',
      payload: { stopReason: 'cancelled' },
    });
  } finally {
    await harness.cleanup();
  }
});
