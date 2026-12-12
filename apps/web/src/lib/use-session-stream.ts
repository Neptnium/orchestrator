import {
  SSE_EVENT_NAMES,
  SessionDetailSchema,
  isTerminalEventType,
  parseSessionEvent,
  type SessionDetail,
  type SessionEvent,
} from '@app/protocol';
import { useEffect, useEffectEvent, useState } from 'react';
import { mergeEvents } from './event-log';
import { publishSessionEvents } from './session-event-signal';
import {
  SESSION_SNAPSHOT_FRAMES,
  forgetSessionFrames,
  publishSessionFrame,
  type SessionSnapshotFrame,
} from './session-frame-signal';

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

/** What {@link useSessionStream} needs from the caller. */
export interface SessionStreamOptions {
  /** URL of the stream that replays events with a greater seq (0: everything). */
  url: (after: number) => string;
  /** Called with each `status` frame (a session snapshot). */
  onStatus: (detail: SessionDetail) => void;
  /** Called once after the terminal event (the final snapshot may follow it). */
  onEnded: () => void;
  /** Called when the browser gave up on the stream (often an expired login). */
  onClosed: () => void;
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
 * `?after=<last seq>`. The stream is closed on unmount and after a terminal
 * event. Mount the caller with `key={sessionId}` so a new session starts from
 * an empty list. The callbacks may change between renders without reopening
 * the stream.
 *
 * @param sessionId - Session to follow.
 * @param options - Stream URL and frame handlers.
 * @returns The events and the connection state.
 */
export function useSessionStream(sessionId: string, options: SessionStreamOptions): SessionStream {
  const [events, setEvents] = useState<readonly SessionEvent[]>([]);
  const [state, setState] = useState<StreamState>('connecting');
  const streamUrl = useEffectEvent((after: number) => options.url(after));
  const onStatus = useEffectEvent((detail: SessionDetail) => {
    options.onStatus(detail);
  });
  const onEnded = useEffectEvent(() => {
    options.onEnded();
  });
  const onClosed = useEffectEvent(() => {
    options.onClosed();
  });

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
      publishSessionEvents(sessionId, batch);
    };

    const end = (): void => {
      ended = true;
      source?.close();
      setState('ended');
      onEnded();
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

    const onStatusFrame = (message: MessageEvent<string>): void => {
      const parsed = SessionDetailSchema.safeParse(decode(message));
      if (parsed.success) onStatus(parsed.data);
      else console.warn('Ignoring an invalid status frame', message.data, parsed.error);
    };

    // `pull-request` and `reviews` snapshots go to the views that follow them
    // (session-frame-signal.ts), which parse them with their own schemas.
    const onSnapshotFrame =
      (frame: SessionSnapshotFrame) =>
      (message: MessageEvent<string>): void => {
        const data = decode(message);
        if (data === undefined) console.warn(`Ignoring an invalid ${frame} frame`, message.data);
        else publishSessionFrame(sessionId, frame, data);
      };

    const connect = (): void => {
      const stream = new EventSource(streamUrl(lastSeq));
      source = stream;
      stream.addEventListener('open', () => {
        if (!ended) setState('live');
      });
      stream.addEventListener(SSE_EVENT_NAMES.sessionEvent, onSessionEvent);
      stream.addEventListener(SSE_EVENT_NAMES.status, onStatusFrame);
      for (const frame of SESSION_SNAPSHOT_FRAMES) {
        stream.addEventListener(frame, onSnapshotFrame(frame));
      }
      stream.addEventListener('error', () => {
        if (ended) return;
        setState('reconnecting');
        if (stream.readyState === EventSource.CLOSED) {
          retryTimer = setTimeout(connect, RETRY_AFTER_CLOSE_MS);
          onClosed();
        }
      });
    };

    connect();
    return () => {
      ended = true;
      source?.close();
      clearTimeout(retryTimer);
      clearTimeout(flushTimer);
      forgetSessionFrames(sessionId);
    };
  }, [sessionId]);

  return { events, state };
}
