import { describe, expect, it } from 'vitest';
import { boundEventPayload, EventTooLargeError } from './event-bounds.js';

describe('F09: boundEventPayload', () => {
  it('fits a payload of many large strings under the budget, keeping identifiers', () => {
    const payload = {
      turnId: 't-1',
      toolCallId: 'call-1',
      title: 'write files',
      kind: 'edit',
      input: { files: Array.from({ length: 200 }, (_, i) => `${String(i)}${'"'.repeat(5000)}`) },
    };
    // 200 strings of 5,001 quotes: about 2 M characters once escaped.
    const bounded = boundEventPayload(payload, 1_000_000);
    expect(JSON.stringify(bounded).length).toBeLessThanOrEqual(1_000_000);
    expect(bounded).toMatchObject({ turnId: 't-1', toolCallId: 'call-1', kind: 'edit' });
    expect(bounded.input.files).toHaveLength(200);
    expect(payload.input.files[0]).toHaveLength(5001); // the input is not modified
  });

  it('marks a payload that has a truncated flag', () => {
    const bounded = boundEventPayload(
      {
        turnId: 't',
        toolCallId: 'c',
        status: 'completed',
        output: 'x'.repeat(50_000),
        truncated: false,
      },
      10_000,
    );
    expect(bounded.truncated).toBe(true);
  });

  it('leaves a small payload untouched', () => {
    const payload = { turnId: 't', messageId: 'm', text: 'hello' };
    expect(boundEventPayload(payload, 10_000)).toBe(payload);
  });

  it('refuses a payload that cannot fit even with every string cut short', () => {
    const payload = {
      turnId: 't',
      toolCallId: 'c',
      input: Array.from({ length: 50_000 }, () => 1),
    };
    expect(() => boundEventPayload(payload, 10_000)).toThrow(EventTooLargeError);
  });

  it('measures the budget in UTF-8 bytes, what the server stores', () => {
    const payload = { turnId: 't', messageId: 'm', text: '\u4e2d'.repeat(5000) };
    const bounded = boundEventPayload(payload, 10_000);
    expect(Buffer.byteLength(JSON.stringify(bounded), 'utf8')).toBeLessThanOrEqual(10_000);
  });
});
