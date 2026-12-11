import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { SSE_EVENT_NAMES } from '@app/protocol';
import type { Request, Response } from 'express';
import { AuthService, SESSION_COOKIE } from '../auth/auth.service.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { EventLogService } from '../events/event-log.service.js';
import { SessionsService } from './sessions.service.js';

/** Interval of keep-alive comments, so proxies do not close idle streams. */
const HEARTBEAT_MS = 15_000;
/** Interval of a safety re-read, in case a bus signal was lost. */
const SAFETY_POLL_MS = 10_000;
/** Idle auth check interval and maximum time allowed for that check. */
const AUTH_POLL_MS = 1_000;
/** Status snapshots are coalesced over this window (deltas arrive in bursts). */
const STATUS_DEBOUNCE_MS = 100;
/** Events per database read while catching up. */
const PAGE = 500;

/**
 * Server-sent event stream of one session: history replay, then live events,
 * plus status snapshots.
 *
 * @remarks
 * Events and status come from fresh Postgres reads triggered by a bus signal
 * or timer. A reconnecting client can catch up with `Last-Event-ID`.
 * Postgres also revalidates the login session before data writes and once
 * per second while idle. The stream closes if that check fails or stalls.
 */
@Injectable()
export class SessionStreamService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(EventLogService) private readonly eventLog: EventLogService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('sse');
  }

  /**
   * Serves the stream until the client disconnects or its login session is
   * invalid. The caller has checked that the user owns the session.
   *
   * @param request - Express request with the authenticated session cookie.
   * @param response - Express response, written directly.
   * @param sessionId - Session to stream.
   * @param after - Replay events with seq greater than this.
   * @throws UnauthorizedException when the session cookie is absent.
   */
  async serve(
    request: Request,
    response: Response,
    sessionId: string,
    after: number,
  ): Promise<void> {
    const token = (request.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    if (token === undefined || token === '') throw new UnauthorizedException();
    if (response.destroyed) return;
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

    const checkAuth = async (): Promise<boolean> => {
      if (state.closed) return false;
      try {
        if ((await this.auth.userForToken(token)) !== null) return !state.closed;
      } catch (error) {
        this.logger.warn('stream authentication check failed', { sessionId, error: String(error) });
      }
      closeStream();
      return false;
    };

    const sendStatus = async (): Promise<void> => {
      const detail = await this.sessions.detailById(sessionId);
      if (detail !== null && (await checkAuth()))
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
            if (events.length > 0 && !(await checkAuth())) return;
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
    let authPending = false;
    const authPoll = setInterval(() => {
      if (authPending) {
        closeStream();
        return;
      }
      authPending = true;
      void checkAuth().finally(() => {
        authPending = false;
      });
    }, AUTH_POLL_MS);

    const cleanup = (): void => {
      state.closed = true;
      response.off('close', cleanup);
      unsubscribeEvents();
      unsubscribeChanged();
      clearInterval(heartbeat);
      clearInterval(safety);
      clearInterval(authPoll);
      if (statusTimer !== null) clearTimeout(statusTimer);
    };
    const closeStream = (): void => {
      if (state.closed) return;
      cleanup();
      response.end();
    };
    response.once('close', cleanup);

    write('retry: 2000\n\n');
    await sendStatus();
    await drain();
  }
}
