import {
  SSE_EVENT_NAMES,
  SessionDetailSchema,
  isTerminalEventType,
  parseSessionEvent,
  type SessionEvent,
} from '@app/protocol';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { sessionStreamPath } from './api';
import { mergeEvents } from './event-log';
import { queryKeys } from './queries';

/**
 * State of the SSE connection: `connecting` before the first open,
 * `live` while open, `reconnecting` after an error, `ended` after the terminal
 * event (nothing more can arrive, the stream is closed).
 */
export type StreamState = 'connecting' | 'live' | 'reconnecting' | 'ended';

/** Value returned by {@link useSessionStream}. */
export interface SessionStream {
  /** Every event received so far, sorted by seq, without duplicates. */
  events: readonly SessionEvent[];
  /** Connection state, for the UI indicator. */
  state: StreamState;
}

/** Delay before re-creating a stream the browser gave up on, in milliseconds. */
const RETRY_AFTER_CLOSE_MS = 3000;

/** Delay used to batch incoming events into one render, in milliseconds. */
const FLUSH_DELAY_MS = 30;

/**
 * Decodes the data of an SSE frame.
 *
 * @param message - SSE message.
 * @returns The decoded JSON, or undefined when it is not JSON.
 */
function decode(message: MessageEvent<string>): unknown {
  try {
    return JSON.parse(message.data);
  } catch {
    return undefined;
  }
}

/**
 * Follows a session's history and live events over one `EventSource`.
 *
 * @remarks
 * The stream replays every event from the start, then follows live. On a
 * network error the browser reconnects by itself and sends `Last-Event-ID`;
 * if it gives up (non-200 answer), a new stream is opened after a delay with
 * `?after=<last seq>`. `status` frames replace the session query data. The
 * stream is closed on unmount and after a terminal event. Mount the caller
 * with `key={sessionId}` so a new session starts from an empty list.
 *
 * @param sessionId - Session to follow.
 * @returns The events and the connection state.
 */
export function useSessionStream(sessionId: string): SessionStream {
  const queryClient = useQueryClient();
  const [events, setEvents] = useState<readonly SessionEvent[]>([]);
  const [state, setState] = useState<StreamState>('connecting');

  useEffect(() => {
    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let pending: SessionEvent[] = [];
    let lastSeq = 0;
    let ended = false;

    const flush = (): void => {
      flushTimer = undefined;
      const batch = pending;
      pending = [];
      setEvents((current) => mergeEvents(current, batch));
    };

    const end = (): void => {
      ended = true;
      source?.close();
      setState('ended');
      // The final snapshot (sandbox removed, status terminal) may follow the event.
      void queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) });
    };

    const onSessionEvent = (message: MessageEvent<string>): void => {
      let event: SessionEvent;
      try {
        event = parseSessionEvent(decode(message));
      } catch (error) {
        console.warn('Ignoring an invalid session event', message.data, error);
        return;
      }
      lastSeq = Math.max(lastSeq, event.seq);
      pending.push(event);
      flushTimer ??= setTimeout(flush, FLUSH_DELAY_MS);
      if (isTerminalEventType(event.type)) end();
    };

    const onStatus = (message: MessageEvent<string>): void => {
      const parsed = SessionDetailSchema.safeParse(decode(message));
      if (parsed.success) queryClient.setQueryData(queryKeys.session(sessionId), parsed.data);
      else console.warn('Ignoring an invalid status frame', message.data, parsed.error);
    };

    const connect = (): void => {
      const stream = new EventSource(sessionStreamPath(sessionId, lastSeq));
      source = stream;
      stream.addEventListener('open', () => {
        if (!ended) setState('live');
      });
      stream.addEventListener(SSE_EVENT_NAMES.sessionEvent, onSessionEvent);
      stream.addEventListener(SSE_EVENT_NAMES.status, onStatus);
      stream.addEventListener('error', () => {
        if (ended) return;
        setState('reconnecting');
        if (stream.readyState === EventSource.CLOSED) {
          retryTimer = setTimeout(connect, RETRY_AFTER_CLOSE_MS);
          // A closed stream is often an expired login: re-check it.
          void queryClient.invalidateQueries({ queryKey: queryKeys.me });
        }
      });
    };

    connect();
    return () => {
      ended = true;
      source?.close();
      clearTimeout(retryTimer);
      clearTimeout(flushTimer);
    };
  }, [sessionId, queryClient]);

  return { events, state };
}
