import { MAX_EVENT_TEXT_CHARS } from '@app/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { waitFor } from './helpers.js';
import { type RuntimeHarness, runtimeHarness } from './runtime-harness.js';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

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

  it('bounds every string of an event, not only output, text and message', async () => {
    harness = await runtimeHarness(async (turn) => {
      turn.emit({
        type: 'tool.call',
        payload: {
          turnId: turn.turnId,
          toolCallId: 'c',
          name: 'Write',
          title: 't'.repeat(MAX_EVENT_TEXT_CHARS + 10),
          kind: 'edit',
          input: { path: 'big.txt', content: 'x'.repeat(MAX_EVENT_TEXT_CHARS + 10) },
        },
      });
      await turn.requestPermission({
        toolCallId: 'c',
        title: 'p'.repeat(MAX_EVENT_TEXT_CHARS + 10),
        description: null,
        options: [
          { optionId: 'allow', label: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', label: 'Deny', kind: 'reject_once' },
        ],
      });
      return { stopReason: 'end_turn', usage: null };
    });
    const h = harness;
    await h.prompt();
    await waitFor(
      () => h.store.eventsAfter(0).some((e) => e.type === 'permission.requested'),
      'permission.requested',
    );
    const requested = h.store.eventsAfter(0).find((e) => e.type === 'permission.requested');
    if (requested?.type !== 'permission.requested') throw new Error('unexpected');
    expect(requested.payload.title.length).toBeLessThan(MAX_EVENT_TEXT_CHARS + 100);
    expect(requested.payload.options.map((option) => option.optionId)).toEqual(['allow', 'deny']);
    const call = h.store.eventsAfter(0).find((e) => e.type === 'tool.call');
    if (call?.type !== 'tool.call') throw new Error('no tool.call');
    expect(call.payload.title.length).toBeLessThan(MAX_EVENT_TEXT_CHARS + 100);
    const input = call.payload.input as { path: string; content: string };
    expect(input.path).toBe('big.txt');
    expect(input.content.length).toBeLessThan(MAX_EVENT_TEXT_CHARS + 100);
  });

  it('never cuts a surrogate pair in half (the server could not store it)', async () => {
    // 'a' then emoji: the cut at MAX_EVENT_TEXT_CHARS falls after a high surrogate.
    const text = `a${'\u{1F600}'.repeat(MAX_EVENT_TEXT_CHARS / 2 + 5)}`;
    harness = await runtimeHarness((turn) => {
      turn.emit({
        type: 'assistant.delta',
        payload: { turnId: turn.turnId, messageId: 'm', text },
      });
      return Promise.resolve({ stopReason: 'end_turn', usage: null });
    });
    const h = harness;
    await h.prompt();
    await waitFor(() => h.store.eventsAfter(0).some((e) => e.type === 'turn.completed'), 'turn');
    const delta = h.store.eventsAfter(0).find((e) => e.type === 'assistant.delta');
    if (delta?.type !== 'assistant.delta') throw new Error('no delta');
    expect(delta.payload.text.endsWith('[truncated by the runner]')).toBe(true);
    expect(LONE_SURROGATE.test(delta.payload.text)).toBe(false);
  });
});
