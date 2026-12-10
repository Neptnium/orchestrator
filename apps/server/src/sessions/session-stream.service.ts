import { Inject, Injectable } from '@nestjs/common';
import { SSE_EVENT_NAMES } from '@app/protocol';
import type { Request, Response } from 'express';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { EventLogService } from '../events/event-log.service.js';
import { SessionsService } from './sessions.service.js';

/** Interval of keep-alive comments, so proxies do not close idle streams. */
const HEARTBEAT_MS = 15_000;
/** Interval of a safety re-read, in case a bus signal was lost. */
const SAFETY_POLL_MS = 10_000;
/** Status snapshots are coalesced over this window (deltas arrive in bursts). */
const STATUS_DEBOUNCE_MS = 100;
/** Events per database read while catching up. */
const PAGE = 500;

/**
 * Server-sent event stream of one session: history replay, then live events,
 * plus status snapshots.
 *
 * @remarks
 * The stream keeps no state but its cursor: every write comes from a fresh
 * Postgres read triggered by a bus signal (or a timer), so a reconnecting
 * client resuming with `Last-Event-ID` gets exactly the events it missed,
 * whichever server instance it reaches.
 */
@Injectable()
export class SessionStreamService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(EventLogService) private readonly eventLog: EventLogService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('sse');
  }

  /**
   * Serves the stream until the client disconnects. The caller has checked
   * that the user owns the session.
   *
   * @param request - Express request (for the close event).
   * @param response - Express response, written directly.
   * @param sessionId - Session to stream.
   * @param after - Replay events with seq greater than this.
   */
  async serve(
    request: Request,
    response: Response,
    sessionId: string,
    after: number,
  ): Promise<void> {
    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders();

    let cursor = after;
    // Mutated from callbacks; an object keeps TypeScript from narrowing the flags.
    const state = { closed: false, drainAgain: false };
    let draining = false;
    let statusTimer: NodeJS.Timeout | null = null;

    const pendingDrain = (): boolean => state.drainAgain;

    const write = (chunk: string): void => {
      if (!state.closed) response.write(chunk);
    };

    const sendStatus = async (): Promise<void> => {
      const detail = await this.sessions.detailById(sessionId);
      if (detail !== null)
        write(`event: ${SSE_EVENT_NAMES.status}\ndata: ${JSON.stringify(detail)}\n\n`);
    };

    const scheduleStatus = (): void => {
      if (statusTimer !== null) return;
      statusTimer = setTimeout(() => {
        statusTimer = null;
        sendStatus().catch((error: unknown) => {
          this.logger.warn('status snapshot failed', { sessionId, error: String(error) });
        });
      }, STATUS_DEBOUNCE_MS);
    };

    const drain = async (): Promise<void> => {
      if (draining) {
        state.drainAgain = true;
        return;
      }
      draining = true;
      try {
        do {
          state.drainAgain = false;
          for (;;) {
            if (state.closed) return;
            const events = await this.eventLog.listEvents(sessionId, cursor, PAGE);
            for (const event of events) {
              write(
                `id: ${event.seq.toString()}\nevent: ${SSE_EVENT_NAMES.sessionEvent}\ndata: ${JSON.stringify(event)}\n\n`,
              );
              cursor = event.seq;
            }
            if (events.length < PAGE) break;
          }
        } while (pendingDrain());
      } catch (error) {
        this.logger.warn('event replay failed', { sessionId, error: String(error) });
      } finally {
        draining = false;
      }
    };

    const unsubscribeEvents = this.bus.subscribe('session.events', (message) => {
      if (message.sessionId === sessionId) void drain();
    });
    const unsubscribeChanged = this.bus.subscribe('session.changed', (message) => {
      if (message.sessionId === sessionId) scheduleStatus();
    });
    const heartbeat = setInterval(() => {
      write(': keep-alive\n\n');
    }, HEARTBEAT_MS);
    const safety = setInterval(() => void drain(), SAFETY_POLL_MS);

    request.on('close', () => {
      state.closed = true;
      unsubscribeEvents();
      unsubscribeChanged();
      clearInterval(heartbeat);
      clearInterval(safety);
      if (statusTimer !== null) clearTimeout(statusTimer);
    });

    write('retry: 2000\n\n');
    await sendStatus();
    await drain();
  }
}
