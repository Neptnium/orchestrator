import { describe, expect, it } from 'vitest';
import {
  EventChunkAssembler,
  FRAME_BUDGET_BYTES,
  MAX_FRAME_BYTES,
  planEventFrames,
  RunnerMessageSchema,
  type SessionEvent,
} from './index.js';

const SESSION = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const TS = '2026-12-11T10:00:00.000Z';

function result(seq: number, output: string): SessionEvent {
  return {
    seq,
    type: 'tool.result',
    payload: {
      turnId: 't',
      toolCallId: `c${String(seq)}`,
      status: 'completed',
      output,
      truncated: false,
      blobKey: null,
    },
    ts: TS,
  };
}

const bytes = (message: unknown) => new TextEncoder().encode(JSON.stringify(message)).length;

describe('F09: frames are planned by encoded size', () => {
  it('keeps every frame under the budget and the events in order', () => {
    const events = Array.from({ length: 300 }, (_, i) => result(i + 1, 'x'.repeat(20_000)));
    const frames = planEventFrames(SESSION, events);
    expect(frames.length).toBeGreaterThan(1);
    for (const frame of frames) {
      expect(bytes(frame)).toBeLessThanOrEqual(FRAME_BUDGET_BYTES);
      expect(RunnerMessageSchema.safeParse(frame).success).toBe(true);
    }
    const seqs = frames.flatMap((f) => (f.type === 'events' ? f.events.map((e) => e.seq) : []));
    expect(seqs).toEqual(events.map((e) => e.seq));
  });

  it('splits an event larger than a frame into chunks that reassemble exactly', () => {
    // Multi-byte text, larger than the server's frame limit.
    const output = 'é€😀 '.repeat(Math.ceil((MAX_FRAME_BYTES + 1024) / 10));
    const big = result(7, output);
    const frames = planEventFrames(SESSION, [result(6, 'before'), big, result(8, 'after')]);
    const chunks = frames.flatMap((f) => (f.type === 'event.chunk' ? [f] : []));
    expect(chunks.length).toBeGreaterThan(8);
    for (const frame of frames) {
      expect(bytes(frame)).toBeLessThanOrEqual(FRAME_BUDGET_BYTES);
      expect(RunnerMessageSchema.safeParse(frame).success).toBe(true);
    }
    const assembler = new EventChunkAssembler();
    let rebuilt: SessionEvent | null = null;
    for (const chunk of chunks) rebuilt = assembler.add(chunk) ?? rebuilt;
    expect(rebuilt).toEqual(big);
    expect(frames.map((f) => (f.type === 'events' ? `e${String(f.events[0]?.seq)}` : 'c'))[0]).toBe(
      'e6',
    );
    expect(frames.at(-1)).toMatchObject({ type: 'events', events: [{ seq: 8 }] });
  });

  it('refuses chunks out of order', () => {
    const frames = planEventFrames(SESSION, [result(2, 'y'.repeat(3 * FRAME_BUDGET_BYTES))]);
    const assembler = new EventChunkAssembler();
    const second = frames[1];
    if (second?.type !== 'event.chunk') throw new Error('expected chunks');
    expect(() => assembler.add(second)).toThrow(/order/);
  });
});
