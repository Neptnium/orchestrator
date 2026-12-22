import { idleAuthorization } from '../streams/idle-authorization.js';
import type { AuthedRequest } from '../auth/auth.guard.js';
import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import {
  type Notification,
  type NotificationList,
  NOTIFICATION_PAGE_SIZE,
  notificationGroupCounts,
  NOTIFICATION_SSE_EVENT_NAMES,
} from '@app/protocol';
import type { Response } from 'express';
import { AuthService, SESSION_COOKIE } from '../auth/auth.service.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { NotificationsService } from './notifications.service.js';

const HEARTBEAT_MS = 15_000;
const SAFETY_POLL_MS = 30_000;
const AUTH_POLL_MS = 1_000;
const DRAIN_TIMEOUT_MS = 30_000;

/** Per-user notification snapshots and updates, backed by fresh database reads. */
@Injectable()
export class NotificationStream {
  constructor(
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(LOGGER) private readonly logger: JsonLogger,
  ) {}

  /**
   * Serves the signed-in user's notification stream, starting with a snapshot.
   * @param request - HTTP request with the login cookie.
   * @param response - Response for SSE frames.
   * @param userId - Authenticated user from the guard.
   * @throws UnauthorizedException when the login cookie is absent.
   */
  async serve(request: AuthedRequest, response: Response, userId: string): Promise<void> {
    const token = (request.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    const authorized =
      request.bearerStillValid ??
      (async () =>
        token !== undefined &&
        token !== '' &&
        (await this.auth.userForToken(token))?.id === userId);
    if (request.bearerStillValid === undefined && (token === undefined || token === '')) {
      throw new UnauthorizedException();
    }
    if (response.destroyed) return;
    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');

    let previous: Map<string, Notification> | null = null;
    let closed = false;
    let pumping = false;
    let pending = true;
    let keepAlive = false;
    let finishDrain: (() => void) | null = null;
    let authCheck: Promise<boolean> | null = null;

    const isClosed = (): boolean => closed;

    const credential = request.bearerTokenId ?? token ?? '';
    const checkAuth = (idle = false): Promise<boolean> => {
      const check = async (): Promise<boolean> => {
        const deadline = setTimeout(() => {
          close();
        }, AUTH_POLL_MS);
        try {
          const ok = idle
            ? await idleAuthorization(
                this.auth,
                credential,
                `notifications:${userId}:${request.bearerTokenId !== undefined}`,
                authorized,
              )
            : await authorized();
          if (ok) return !closed;
        } catch {
          this.logger.warn('notification stream authentication failed');
        } finally {
          clearTimeout(deadline);
          if (!idle) authCheck = null;
        }
        close();
        return false;
      };
      return idle ? check() : (authCheck ??= check());
    };

    const write = async (chunk: string): Promise<void> => {
      if (closed || response.write(chunk)) return;
      await new Promise<void>((resolve) => {
        const deadline = setTimeout(() => {
          close(true);
        }, DRAIN_TIMEOUT_MS);
        finishDrain = () => {
          clearTimeout(deadline);
          if (finishDrain !== null) response.off('drain', finishDrain);
          finishDrain = null;
          resolve();
        };
        response.once('drain', finishDrain);
      });
    };

    let accessRevision = 0;
    const pump = async (): Promise<void> => {
      if (pumping || closed) return;
      pumping = true;
      try {
        while (!isClosed() && (pending || keepAlive)) {
          if (pending) {
            pending = false;
            const revision = accessRevision;
            const rows = await this.notifications.streamRows(userId);
            const frame = notificationFrame(previous, rows);
            if (frame !== null && !(await checkAuth())) return;
            if (revision !== accessRevision) continue;
            previous = new Map(rows.map((row) => [row.id, row]));
            if (frame !== null) await write(frame);
          }
          if (keepAlive) {
            keepAlive = false;
            await write(': keep-alive\n\n');
          }
        }
      } catch {
        onError();
      } finally {
        pumping = false;
      }
    };
    const refresh = (): void => {
      pending = true;
      void pump();
    };
    const unsubscribe = this.bus.subscribe('notifications.changed', (signal) => {
      if (signal.userId === userId) refresh();
    });
    const unsubscribeAccess = this.bus.subscribe('project.access_changed', () => {
      accessRevision++;
      refresh();
    });
    const safety = setInterval(refresh, SAFETY_POLL_MS);
    const heartbeat = setInterval(() => {
      keepAlive = true;
      void pump();
    }, HEARTBEAT_MS);
    const auth = setInterval(() => void checkAuth(true), AUTH_POLL_MS);
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(safety);
      clearInterval(heartbeat);
      clearInterval(auth);
      unsubscribe();
      unsubscribeAccess();
      finishDrain?.();
      response.off('close', cleanup);
      response.off('error', onError);
    };
    const close = (abort = false): void => {
      if (closed) return;
      const destroy = abort || finishDrain !== null;
      cleanup();
      if (destroy) response.destroy();
      else response.end();
    };
    const onError = (): void => {
      this.logger.warn('notification stream failed');
      close(true);
    };
    response.once('close', cleanup);
    response.once('error', onError);
    response.flushHeaders();
    await pump();
  }
}

/**
 * The stream frame that brings a client from the rows it last got to the
 * current ones: a single `notification` frame for one changed row (its read
 * state, its session or project, or its text, which a refusal count
 * rewrites), else a whole snapshot.
 *
 * @param previous - The rows last sent, by id, or null before the first frame.
 * @param rows - The current rows, newest first.
 * @returns The frame, or null when nothing the client shows changed.
 */
export function notificationFrame(
  previous: Map<string, Notification> | null,
  rows: Notification[],
): string | null {
  const counts = {
    total: rows.length,
    unreadCount: rows.filter((row) => row.readAt === null).length,
  };
  const groupCounts =
    rows.length > NOTIFICATION_PAGE_SIZE ? { groupCounts: notificationGroupCounts(rows) } : {};
  const page: NotificationList = {
    ...groupCounts,
    ...counts,
    notifications: rows.slice(0, NOTIFICATION_PAGE_SIZE),
    hasMore: rows.length > NOTIFICATION_PAGE_SIZE,
  };
  if (previous !== null) {
    const changed = rows.filter((row) => {
      const old = previous.get(row.id);
      return (
        old === undefined ||
        old.readAt !== row.readAt ||
        // A refusal count rewrites an unread notification's text.
        old.title !== row.title ||
        old.description !== row.description ||
        old.sessionId !== row.sessionId ||
        old.projectId !== row.projectId
      );
    });
    const added = changed.filter((row) => !previous.has(row.id)).length;
    page.arrivals = page.notifications
      .filter((row) => row.readAt === null && !previous.has(row.id))
      .map((row) => row.id);
    if (previous.size + added === rows.length) {
      if (changed.length === 0) return null;
      const [notification] = changed;
      if (changed.length === 1 && notification !== undefined) {
        return sse(NOTIFICATION_SSE_EVENT_NAMES.notification, {
          ...counts,
          ...groupCounts,
          notification,
          arrived: !previous.has(notification.id),
        });
      }
    }
  }
  return sse(NOTIFICATION_SSE_EVENT_NAMES.snapshot, page);
}

function sse(event: string, value: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`;
}
