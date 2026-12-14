import { idleAuthorization } from '../streams/idle-authorization.js';
import type { AuthedRequest } from '../auth/auth.guard.js';
import { OrganizationAccess, routeAction } from '../organizations/organization-access.js';
import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { SSE_EVENT_NAMES } from '@app/protocol';
import type { Response } from 'express';
import { AuthService, SESSION_COOKIE } from '../auth/auth.service.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { EventLogService } from '../events/event-log.service.js';
import { PullRequestsService } from '../pull-requests/pull-requests.service.js';
import { ReviewsService } from '../reviews/reviews.service.js';
import { type Actor, SessionsService } from './sessions.service.js';

/** Interval of keep-alive comments, so proxies do not close idle streams. */
const HEARTBEAT_MS = 15_000;
/** Interval of a safety re-read, in case a bus signal was lost. */
const SAFETY_POLL_MS = 30_000;
/** Idle auth check interval and maximum time allowed for that check. */
const AUTH_POLL_MS = 1_000;
/** Status snapshots are coalesced over this window (deltas arrive in bursts). */
const STATUS_DEBOUNCE_MS = 100;
/** Events per database read while catching up. */
const PAGE = 500;
/** Maximum time a write may wait for the response buffer to drain. */
const DRAIN_TIMEOUT_MS = 30_000;

/**
 * Server-sent event stream of one session: history replay, then live events,
 * plus status and pull request snapshots.
 *
 * @remarks
 * Events, status and the pull request come from fresh Postgres reads
 * triggered by a bus signal or timer. The `pull-request` frame is sent on
 * connect (`null` when the session has none) and whenever the stored pull
 * request differs from the one last sent. A reconnecting client can catch
 * up with `Last-Event-ID`.
 * One byte-bounded page is replayed at a time. When the response buffer
 * fills, all writes and further replay reads wait for drain, with a deadline
 * for slow readers.
 * Postgres also revalidates before data writes and shares idle revalidation across
 * streams with the same credential and session. The stream closes if that check fails or stalls.
 */
@Injectable()
export class SessionStreamService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(EventLogService) private readonly eventLog: EventLogService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(OrganizationAccess) private readonly organizations: OrganizationAccess,
    @Inject(LOGGER) logger: JsonLogger,
    @Inject(ReviewsService) private readonly reviews: ReviewsService,
    @Inject(PullRequestsService) private readonly pullRequests: PullRequestsService,
  ) {
    this.logger = logger.child('sse');
  }

  /**
   * Starts replay and keeps the response open for live events until the client
   * disconnects, a write stalls, or the login session is invalid. The caller
   * has checked that the user owns the session.
   *
   * @param request - Express request with the authenticated session cookie.
   * @param response - Express response, written directly.
   * @param sessionId - Session to stream.
   * @param after - Replay events with seq greater than this.
   * @param actor - Owner of the session.
   * @throws UnauthorizedException when the session cookie is absent.
   */
  async serve(
    request: AuthedRequest,
    response: Response,
    sessionId: string,
    after: number,
    actor: Actor,
  ): Promise<void> {
    const token = (request.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    let projectId: string | null | undefined;
    const authorized = async (): Promise<boolean> => {
      const user =
        request.bearerStillValid !== undefined
          ? (await request.bearerStillValid())
            ? request.user
            : undefined
          : token === undefined || token === ''
            ? undefined
            : await this.auth.userForToken(token);
      if (user?.id !== actor.id) return false;
      const session = await this.organizations.checkSession(
        user,
        sessionId,
        routeAction('/api/sessions/:id/stream'),
      );
      projectId = session.project_id;
      return true;
    };
    if (request.bearerStillValid === undefined && (token === undefined || token === '')) {
      throw new UnauthorizedException();
    }
    if (response.destroyed) return;
    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');

    let cursor = after;
    const state = {
      closed: false,
      eventsPending: true,
      statusPending: 'signal' as 'signal' | 'poll' | null,
      pullRequestPending: true,
      reviewsPending: true,
    };
    let lastStatus: string | null = null;
    let lastPullRequest: string | null = null;
    let started = false;
    let pumping = false;
    let finishDrain: (() => void) | null = null;
    let statusTimer: NodeJS.Timeout | null = null;
    let reviewsTimer: NodeJS.Timeout | null = null;
    let lastReviews: string | null = null;
    // Close callbacks can run while the pump awaits a read or drain.
    const isClosed = (): boolean => state.closed;

    const write = (chunk: string): Promise<void> | undefined => {
      if (state.closed || response.write(chunk)) return;
      // A false return still queues this frame. Resume at the next frame.
      return new Promise<void>((resolve) => {
        const onDrain = (): void => {
          clearTimeout(deadline);
          response.off('drain', onDrain);
          finishDrain = null;
          resolve();
        };
        const deadline = setTimeout(() => {
          closeStream(true);
        }, DRAIN_TIMEOUT_MS);
        finishDrain = onDrain;
        response.once('drain', onDrain);
      });
    };

    const credential = request.bearerTokenId ?? token ?? '';
    const checkAuth = async (idle = false): Promise<boolean> => {
      if (state.closed) return false;
      try {
        const ok = idle
          ? await idleAuthorization(
              this.auth,
              credential,
              `session:${actor.id}:${sessionId}:${request.bearerTokenId !== undefined}`,
              authorized,
            )
          : await authorized();
        if (ok) return !state.closed;
      } catch (error) {
        this.logger.warn('stream authentication check failed', { sessionId, error: String(error) });
      }
      closeStream();
      return false;
    };

    const sendStatus = async (onlyChanges: boolean): Promise<void> => {
      const detail = await this.sessions.detailById(sessionId, actor.id);
      if (detail === null) return;
      const data = JSON.stringify(detail);
      if ((onlyChanges && data === lastStatus) || !(await checkAuth())) return;
      await write(`event: ${SSE_EVENT_NAMES.status}\ndata: ${data}\n\n`);
      lastStatus = data;
    };

    const sendReviews = async (): Promise<void> => {
      const snapshot = await this.reviews.read(actor, sessionId);
      if (snapshot === null) return;
      const data = JSON.stringify(snapshot);
      if (data === lastReviews || !(await checkAuth())) return;
      await write(`event: ${SSE_EVENT_NAMES.reviews}\ndata: ${data}\n\n`);
      lastReviews = data;
    };

    const sendPullRequest = async (): Promise<void> => {
      const data = JSON.stringify(await this.pullRequests.detail(sessionId));
      // A snapshot: sent when what it shows changed, not at every signal.
      if (data === lastPullRequest || !(await checkAuth())) return;
      lastPullRequest = data;
      await write(`event: ${SSE_EVENT_NAMES.pullRequest}\ndata: ${data}\n\n`);
    };

    const pump = async (keepAlive = false): Promise<void> => {
      if (pumping || isClosed()) return;
      pumping = true;
      try {
        if (!started) {
          started = true;
          response.flushHeaders();
          await write('retry: 2000\n\n');
        }
        if (keepAlive) await write(': keep-alive\n\n');
        while (
          !isClosed() &&
          (state.statusPending ||
            state.reviewsPending ||
            state.pullRequestPending ||
            state.eventsPending)
        ) {
          const statusPending = state.statusPending;
          if (statusPending !== null) {
            state.statusPending = null;
            await sendStatus(statusPending === 'poll');
          }
          if (state.reviewsPending && !isClosed()) {
            state.reviewsPending = false;
            await sendReviews();
          }
          if (!isClosed() && state.pullRequestPending) {
            state.pullRequestPending = false;
            await sendPullRequest();
          }
          if (isClosed() || !state.eventsPending) continue;
          state.eventsPending = false;
          const { events, hasMore } = await this.eventLog.listEvents(sessionId, cursor, PAGE);
          if (events.length > 0 && !(await checkAuth())) return;
          for (const event of events) {
            if (isClosed()) return;
            await write(
              `id: ${event.seq.toString()}\nevent: ${SSE_EVENT_NAMES.sessionEvent}\ndata: ${JSON.stringify(event)}\n\n`,
            );
            cursor = event.seq;
          }
          if (hasMore) state.eventsPending = true;
        }
      } catch (error) {
        onError(error);
      } finally {
        pumping = false;
      }
    };

    const requestReplay = (): void => {
      state.eventsPending = true;
      void pump();
    };
    const unsubscribeEvents = this.bus.subscribe('session.events', (message) => {
      if (message.sessionId === sessionId) requestReplay();
    });
    const unsubscribeChanged = this.bus.subscribe('session.changed', (message) => {
      if (
        message.sessionId !== sessionId ||
        state.closed ||
        state.statusPending === 'signal' ||
        statusTimer !== null
      )
        return;
      statusTimer = setTimeout(() => {
        statusTimer = null;
        state.statusPending = 'signal';
        void pump();
      }, STATUS_DEBOUNCE_MS);
    });
    const unsubscribeReviews = this.bus.subscribe('session.reviews', (message) => {
      if (
        message.sessionId !== sessionId ||
        state.closed ||
        state.reviewsPending ||
        reviewsTimer !== null
      )
        return;
      reviewsTimer = setTimeout(() => {
        reviewsTimer = null;
        state.reviewsPending = true;
        void pump();
      }, STATUS_DEBOUNCE_MS);
    });
    const unsubscribePullRequest = this.bus.subscribe('pull_request.changed', (message) => {
      if (message.sessionId !== sessionId || state.closed) return;
      state.pullRequestPending = true;
      void pump();
    });
    const unsubscribeAccess = this.bus.subscribe('project.access_changed', (message) => {
      if (message.projectId === null || projectId === undefined || message.projectId === projectId)
        void checkAuth();
    });
    const heartbeat = setInterval(() => void pump(true), HEARTBEAT_MS);
    const safety = setInterval(() => {
      state.statusPending ??= 'poll';
      state.reviewsPending = true;
      // Also recovers a lost pull request signal: connections come and go at runtime.
      state.pullRequestPending = true;
      requestReplay();
    }, SAFETY_POLL_MS);
    let authPending = false;
    const authPoll = setInterval(() => {
      if (authPending) {
        closeStream();
        return;
      }
      authPending = true;
      void checkAuth(true).finally(() => {
        authPending = false;
      });
    }, AUTH_POLL_MS);

    const cleanup = (): void => {
      if (state.closed) return;
      state.closed = true;
      response.off('close', cleanup);
      response.off('error', onError);
      finishDrain?.();
      unsubscribeEvents();
      unsubscribeChanged();
      unsubscribeReviews();
      unsubscribePullRequest();
      unsubscribeAccess();
      clearInterval(heartbeat);
      clearInterval(safety);
      clearInterval(authPoll);
      if (statusTimer !== null) clearTimeout(statusTimer);
      if (reviewsTimer !== null) clearTimeout(reviewsTimer);
    };
    const closeStream = (abort = false): void => {
      if (state.closed) return;
      const destroy = abort || finishDrain !== null;
      cleanup();
      if (destroy) response.destroy();
      else response.end();
    };
    const onError = (error: unknown): void => {
      if (state.closed) return;
      this.logger.warn('session stream failed', { sessionId, error: String(error) });
      closeStream(true);
    };
    response.once('close', cleanup);
    response.once('error', onError);

    await pump();
  }
}
