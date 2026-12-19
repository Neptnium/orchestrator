import { IdSchema, type Me, type SessionPresence } from '@app/protocol';
import {
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { userActor } from '../../audit/audit-record.js';
import { AuditService } from '../../audit/audit.service.js';
import { BodylessMutation, CurrentUser, type AuthedRequest } from '../../auth/auth.guard.js';
import { AuthService, SESSION_COOKIE } from '../../auth/auth.service.js';
import { EVENT_BUS, type EventBus } from '../../bus/event-bus.js';
import { parseInput } from '../../common/validation.js';
import { StreamLimits } from '../../streams/stream-limits.service.js';
import { SessionPresenceService } from './session-presence.service.js';

/** Session viewer snapshots, heartbeat and composer lease routes. */
@Controller('api/sessions')
export class SessionPresenceController {
  constructor(
    @Inject(SessionPresenceService) private readonly presence: SessionPresenceService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(StreamLimits) private readonly limits: StreamLimits,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
  ) {}

  /**
   * Reads current session presence after checking access.
   * @param user - Authenticated reader.
   * @param id - Session id.
   * @returns The viewer and composer lease snapshot.
   */
  @Get(':id/presence')
  @Header('Cache-Control', 'no-store')
  read(@CurrentUser() user: Me, @Param('id') id: string): Promise<SessionPresence> {
    return this.presence.snapshot(parseInput(IdSchema, id), user.id);
  }

  /**
   * Subscribes to presence refresh signals. Each signal and keepalive rechecks authorization.
   * @param user - Authenticated reader.
   * @param id - Session id.
   * @param request - HTTP request supplying cookies or bearer credentials.
   * @param response - Server-sent events response.
   */
  @Get(':id/presence/stream')
  async stream(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Req() request: AuthedRequest,
    @Res() response: Response,
  ): Promise<void> {
    const sessionId = parseInput(IdSchema, id);
    if (!(await this.presence.canRead(sessionId, user.id))) {
      throw new NotFoundException('Session not found');
    }
    await this.limits.admitSse(request, response, user.id);
    if (response.destroyed) return;
    const token = (request.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    const authorized = async () => {
      const current =
        request.bearerStillValid !== undefined
          ? (await request.bearerStillValid())
            ? request.user
            : undefined
          : token === undefined
            ? undefined
            : await this.auth.userForToken(token);
      return current?.id === user.id && (await this.presence.canRead(sessionId, user.id));
    };
    response.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    response.flushHeaders();

    let closed = false;
    let checking = false;
    let pending = true;
    const isClosed = () => closed || response.destroyed;
    const pump = async () => {
      if (isClosed() || checking) return;
      checking = true;
      try {
        if (!(await authorized())) {
          response.end();
          return;
        }
        if (isClosed()) return;
        const frame = pending ? 'event: refresh\ndata: {}\n\n' : ': keep-alive\n\n';
        pending = false;
        if (!response.write(frame)) response.destroy();
      } catch {
        response.destroy();
      } finally {
        checking = false;
      }
    };
    const unsubscribe = this.bus.subscribe('session.presence', ({ sessionId: changed }) => {
      if (sessionId !== changed) return;
      pending = true;
      void pump();
    });
    const timer = setInterval(() => {
      void pump();
    }, 10_000);
    response.once('close', () => {
      closed = true;
      unsubscribe();
      clearInterval(timer);
    });
    await pump();
  }

  /**
   * Renews the reader's presence for this page.
   * @param user - Authenticated reader.
   * @param id - Session id.
   * @param pageId - Browser page id.
   * @returns Once the request has been applied.
   */
  @Put(':id/presence/:pageId')
  @BodylessMutation()
  @HttpCode(204)
  heartbeat(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('pageId') pageId: string,
  ): Promise<void> {
    return this.presence.heartbeat(parseInput(IdSchema, id), user.id, parseInput(IdSchema, pageId));
  }

  /**
   * Clears the reader's presence and any lease held by this page.
   * @param user - Authenticated reader.
   * @param id - Session id.
   * @param pageId - Browser page id.
   * @returns Once the request has been applied.
   */
  @Delete(':id/presence/:pageId')
  @BodylessMutation()
  @HttpCode(204)
  leave(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('pageId') pageId: string,
  ): Promise<void> {
    return this.presence.release(
      parseInput(IdSchema, id),
      user.id,
      parseInput(IdSchema, pageId),
      true,
    );
  }

  /**
   * Acquires or renews the writer's temporary composer lease.
   * @param user - Authenticated writer.
   * @param id - Session id.
   * @param pageId - Browser page id.
   * @returns The updated snapshot.
   */
  @Put(':id/composer-lease/:pageId')
  @BodylessMutation()
  claim(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('pageId') pageId: string,
  ): Promise<SessionPresence> {
    return this.presence.claim(parseInput(IdSchema, id), user.id, parseInput(IdSchema, pageId));
  }

  /**
   * Releases the writer's lease for this page if it still holds it.
   * @param user - Authenticated reader.
   * @param id - Session id.
   * @param pageId - Browser page id.
   * @returns Once the request has been applied.
   */
  @Delete(':id/composer-lease/:pageId')
  @BodylessMutation()
  @HttpCode(204)
  release(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('pageId') pageId: string,
  ): Promise<void> {
    return this.presence.release(parseInput(IdSchema, id), user.id, parseInput(IdSchema, pageId));
  }

  /**
   * Audits and applies an explicit takeover.
   * @param user - Authenticated writer.
   * @param id - Session id.
   * @param pageId - Browser page id.
   * @param request - Request that supplied audit origin.
   * @returns The updated snapshot.
   */
  @Post(':id/composer-lease/:pageId/takeover')
  @BodylessMutation()
  @HttpCode(200)
  takeover(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('pageId') pageId: string,
    @Req() request: AuthedRequest,
  ): Promise<SessionPresence> {
    const sessionId = parseInput(IdSchema, id);
    const origin = this.audit.origin(request);
    return this.presence.claim(
      sessionId,
      user.id,
      parseInput(IdSchema, pageId),
      (tx, previousUserId) =>
        this.audit.recordIn(tx, {
          action: 'session.composer_takeover',
          actor: userActor(user),
          target: { kind: 'session', id: sessionId },
          origin,
          outcome: 'success',
          metadata: { previousUserId },
        }),
    );
  }
}
