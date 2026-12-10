import {
  parseSessionEvent,
  type EventPayloadInput,
  type SessionEvent,
  type SessionEventType,
} from '@app/protocol';

/**
 * Builds a validated session event for tests (payload defaults applied).
 *
 * @param seq - Sequence number.
 * @param type - Event type.
 * @param payload - Payload input.
 * @returns The event, with a timestamp derived from `seq`.
 * @throws ZodError when the payload is invalid, so fixtures stay protocol-correct.
 */
export function makeEvent<T extends SessionEventType>(
  seq: number,
  type: T,
  payload: EventPayloadInput<T>,
): SessionEvent {
  const ts = new Date(Date.UTC(2026, 11, 10, 22, 0, seq)).toISOString();
  return parseSessionEvent({ seq, type, payload, ts });
}
