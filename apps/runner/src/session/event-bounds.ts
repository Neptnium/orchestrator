import { MAX_CHUNKED_EVENT_CHARS, MAX_EVENT_TEXT_CHARS } from '@app/protocol';

/** Appended to a string the runner shortened. */
export const TRUNCATION_NOTE = '\n[truncated by the runner]';

/**
 * Largest serialised payload of one event, in UTF-8 bytes: what the server
 * accepts as `event.chunk` parts (counted in UTF-16 code units, never more
 * than the UTF-8 bytes), minus room for the event envelope (seq, type,
 * timestamp). It also stays far below Postgres's `jsonb` limit (256 MiB).
 */
export const MAX_EVENT_PAYLOAD_CHARS = MAX_CHUNKED_EVENT_CHARS - 64 * 1024;

/** Smallest per-string cap tried before an event is refused. */
const MIN_STRING_CHARS = 1024;

/** Thrown when an event cannot fit even with every string shortened (sizes in UTF-8 bytes). */
export class EventTooLargeError extends Error {
  /**
   * Creates the error.
   *
   * @param size - Serialised size of the smallest version tried, in UTF-16 code units.
   * @param budget - The limit.
   */
  constructor(
    readonly size: number,
    readonly budget: number,
  ) {
    super(`The event is too large to deliver (${String(size)} bytes, limit ${String(budget)})`);
    this.name = 'EventTooLargeError';
  }
}

/**
 * Shortens a string to at most `max` UTF-16 code units without splitting a
 * surrogate pair (a lone surrogate is not valid in Postgres `jsonb`).
 *
 * @param text - Text.
 * @param max - Maximum length.
 * @returns The prefix.
 */
export function sliceText(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/**
 * Bounds an event payload so that every event can be delivered (F09).
 *
 * @remarks
 * Every string is capped at {@link MAX_EVENT_TEXT_CHARS} (with
 * {@link TRUNCATION_NOTE}), at any depth: tool inputs, titles and
 * descriptions as well as text. Identifiers (keys ending in `Id`) are never
 * shortened. If the serialised payload is still above the budget (JSON
 * escaping can multiply text by six, UTF-8 by three), the cap is divided by
 * four until it fits. A payload with a `truncated` flag gets it set when anything was cut.
 *
 * @param payload - A validated event payload; not modified.
 * @param budget - Largest serialised size in UTF-8 bytes, {@link MAX_EVENT_PAYLOAD_CHARS} by default.
 * @returns The payload itself when nothing was cut, else a bounded copy.
 * @throws EventTooLargeError when even a 1 KiB cap per string does not fit.
 */
export function boundEventPayload<P extends object>(
  payload: P,
  budget = MAX_EVENT_PAYLOAD_CHARS,
): P {
  let cap = MAX_EVENT_TEXT_CHARS;
  for (;;) {
    const state = { cut: false };
    const bounded = capStrings(payload, cap, state) as P;
    const size = Buffer.byteLength(JSON.stringify(bounded), 'utf8');
    if (size <= budget) {
      if (!state.cut) return payload;
      if ('truncated' in bounded) (bounded as Record<string, unknown>).truncated = true;
      return bounded;
    }
    if (cap <= MIN_STRING_CHARS) throw new EventTooLargeError(size, budget);
    cap = Math.max(MIN_STRING_CHARS, Math.floor(cap / 4));
  }
}

/**
 * Copies a JSON value with every string longer than `cap` shortened.
 *
 * @param value - JSON value.
 * @param cap - Per-string cap.
 * @param state - Its `cut` flag is set when a string was shortened.
 * @param key - Key the value is stored under (identifiers are kept whole).
 * @returns The copy (or the value itself when it holds no string).
 */
function capStrings(value: unknown, cap: number, state: { cut: boolean }, key = ''): unknown {
  if (typeof value === 'string') {
    if (value.length <= cap || key.endsWith('Id')) return value;
    state.cut = true;
    return `${sliceText(value, cap)}${TRUNCATION_NOTE}`;
  }
  if (Array.isArray(value)) return value.map((item: unknown) => capStrings(item, cap, state));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, capStrings(item, cap, state, name)]),
    );
  }
  return value;
}
