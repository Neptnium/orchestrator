import { z } from 'zod';
import { IdSchema, SeqSchema } from './common.js';
import { parseSessionEvent, type SessionEvent } from './events.js';

/**
 * Largest WebSocket frame the server accepts from a runner, in bytes.
 *
 * @remarks
 * The server's `ws` `maxPayload`. Runners never send a frame this large:
 * they plan frames against {@link FRAME_BUDGET_BYTES}.
 */
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;

/**
 * Target size of a runner frame, in bytes: well under
 * {@link MAX_FRAME_BYTES}, so a frame always fits whatever the escaping.
 */
export const FRAME_BUDGET_BYTES = 1024 * 1024;

/**
 * UTF-16 code units of serialized event per `event.chunk` frame. At most 3
 * bytes per code unit in UTF-8 and at most a doubling by JSON escaping keep
 * a chunk frame under {@link FRAME_BUDGET_BYTES}.
 */
export const EVENT_CHUNK_CHARS = 128 * 1024;

/** Largest serialized event, in UTF-16 code units, that can be sent in chunks. */
export const MAX_CHUNKED_EVENT_CHARS = 128 * 1024 * 1024;

/**
 * Longest text a single event may carry (tool output, delta text), in UTF-16
 * code units. The runner truncates longer text before writing the event, so
 * every event stays under {@link MAX_CHUNKED_EVENT_CHARS} once serialized,
 * even when JSON escaping multiplies its length by six (control characters).
 */
export const MAX_EVENT_TEXT_CHARS = 16 * 1024 * 1024;

/** Most events in one `events` frame (the schema's limit). */
export const MAX_EVENTS_PER_FRAME = 500;

/** Schema of an `event.chunk` runner message: one part of a serialized event. */
export const EventChunkMessageSchema = z.object({
  type: z.literal('event.chunk'),
  sessionId: IdSchema,
  /** Seq of the event being sent. */
  seq: SeqSchema,
  /** Index of this part, from 0. */
  index: z.int().min(0),
  /** Number of parts. */
  count: z
    .int()
    .min(2)
    .max(Math.ceil(MAX_CHUNKED_EVENT_CHARS / EVENT_CHUNK_CHARS)),
  /** This part of the event's JSON text. */
  data: z.string().max(EVENT_CHUNK_CHARS),
});

/** One part of an event too large for a single frame. */
export type EventChunkMessage = z.infer<typeof EventChunkMessageSchema>;

/** A frame planned by {@link planEventFrames}. */
export type EventFrame =
  { type: 'events'; sessionId: string; events: SessionEvent[] } | EventChunkMessage;

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;

/**
 * Splits a run of consecutive events into frames that each fit the budget.
 *
 * @remarks
 * Events are grouped by encoded size (not count). An event whose own
 * encoding does not fit a frame is sent as `event.chunk` parts, in order,
 * which the server reassembles ({@link EventChunkAssembler}) before
 * ingesting it like any other event. Frame order preserves seq order.
 *
 * @param sessionId - Session of the events.
 * @param events - Consecutive events, in seq order.
 * @param budget - Byte budget per frame.
 * @returns The frames, in sending order.
 */
export function planEventFrames(
  sessionId: string,
  events: readonly SessionEvent[],
  budget = FRAME_BUDGET_BYTES,
): EventFrame[] {
  const frames: EventFrame[] = [];
  const envelope = byteLength(JSON.stringify({ type: 'events', sessionId, events: [] }));
  let batch: SessionEvent[] = [];
  let batchBytes = envelope;
  const flush = (): void => {
    if (batch.length > 0) frames.push({ type: 'events', sessionId, events: batch });
    batch = [];
    batchBytes = envelope;
  };
  for (const event of events) {
    const json = JSON.stringify(event);
    const size = byteLength(json) + 1;
    if (envelope + size > budget) {
      flush();
      const count = Math.ceil(json.length / EVENT_CHUNK_CHARS);
      for (let index = 0; index < count; index++) {
        frames.push({
          type: 'event.chunk',
          sessionId,
          seq: event.seq,
          index,
          count,
          data: json.slice(index * EVENT_CHUNK_CHARS, (index + 1) * EVENT_CHUNK_CHARS),
        });
      }
      continue;
    }
    if (batchBytes + size > budget || batch.length >= MAX_EVENTS_PER_FRAME) flush();
    batch.push(event);
    batchBytes += size;
  }
  flush();
  return frames;
}

/**
 * Reassembles events sent as `event.chunk` parts, for one connection.
 *
 * @remarks
 * Parts must arrive in order (index 0 to count - 1) with a consistent count;
 * the connection's ordered delivery guarantees that for a correct runner.
 * A part of another event, or out of order, is a protocol error. The total
 * size is bounded by {@link EventChunkMessageSchema}'s count and data limits.
 */
export class EventChunkAssembler {
  private current: { sessionId: string; seq: number; count: number; parts: string[] } | null = null;

  /**
   * Adds a part.
   *
   * @param chunk - The part.
   * @returns The complete event once its last part arrived, otherwise null.
   * @throws Error for a part out of order or of another event; ZodError or
   *   SyntaxError when the reassembled text is not a valid event of that seq.
   */
  add(chunk: EventChunkMessage): SessionEvent | null {
    if (chunk.index === 0) {
      this.current = { sessionId: chunk.sessionId, seq: chunk.seq, count: chunk.count, parts: [] };
    }
    const current = this.current;
    if (
      current === null ||
      current.sessionId !== chunk.sessionId ||
      current.seq !== chunk.seq ||
      current.count !== chunk.count ||
      current.parts.length !== chunk.index
    ) {
      this.current = null;
      throw new Error(
        `Event chunk out of order: seq ${String(chunk.seq)} part ${String(chunk.index)}`,
      );
    }
    current.parts.push(chunk.data);
    if (current.parts.length < current.count) return null;
    this.current = null;
    const event = parseSessionEvent(JSON.parse(current.parts.join('')));
    if (event.seq !== chunk.seq) throw new Error('Reassembled event has another seq');
    return event;
  }
}
