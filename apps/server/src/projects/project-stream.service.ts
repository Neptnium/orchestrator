import { idleAuthorization } from '../streams/idle-authorization.js';
import type { AuthedRequest } from '../auth/auth.guard.js';
import { OrganizationAccess, routeAction } from '../organizations/organization-access.js';
import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { NO_PROJECT, type ProjectScope } from '@app/protocol';
import type { Response } from 'express';
import { AuthService, SESSION_COOKIE } from '../auth/auth.service.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import type { Actor } from '../sessions/sessions.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { toProject } from './mappers.js';
import { ProjectStream, type ProjectStreamSource } from './project-stream.js';

/**
 * Serves `GET /api/projects/:scope/stream`: the sidebar's and the board's
 * live view of one project, or of the project-less sessions.
 *
 * @remarks
 * Connects a {@link ProjectStream} to Postgres (every frame is a fresh
 * read), to the bus (`project.changed` for the scope, `session.changed`)
 * and to the HTTP response (backpressure through `drain`).
 */
@Injectable()
export class ProjectStreamService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(OrganizationAccess) private readonly organizations: OrganizationAccess,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('project-stream');
  }

  /**
   * Serves the stream until the client disconnects or its login session
   * ends. The caller has checked that the scope is the actor's.
   *
   * @param request - Express request with the login session cookie.
   * @param response - Express response, written directly.
   * @param actor - Authenticated user.
   * @param scope - A project id, or `none`.
   * @throws UnauthorizedException when the session cookie is absent.
   */
  async serve(
    request: AuthedRequest,
    response: Response,
    actor: Actor,
    scope: ProjectScope,
  ): Promise<void> {
    const token = (request.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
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
      if (scope !== 'none')
        await this.organizations.checkProject(
          user,
          scope,
          routeAction('/api/projects/:scope/stream'),
          true,
        );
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
    response.flushHeaders();
    response.write('retry: 2000\n\n');

    const source: ProjectStreamSource = {
      readScope: async (pick) => {
        const read = await this.sessions.readScope(actor, scope, pick);
        if (read === undefined) return undefined;
        return { ...read, project: read.project === null ? null : toProject(read.project) };
      },
      readSessions: (ids) => this.sessions.readSessions(actor, scope, ids),
      authorized,
    };
    const unsubscribe: (() => void)[] = [];
    const stream = new ProjectStream(
      source,
      {
        write: (chunk) => response.write(chunk),
        end: () => {
          if (!response.writableEnded) response.end();
        },
        destroy: () => {
          response.destroy();
        },
      },
      {
        idleAuthorized: () =>
          idleAuthorization(
            this.auth,
            request.bearerTokenId ?? token ?? '',
            `board:${actor.id}:${scope}:${request.bearerTokenId !== undefined}`,
            authorized,
          ),
        onError: (error) => {
          this.logger.warn('project stream read failed', { scope, error: String(error) });
        },
        onClose: () => {
          for (const off of unsubscribe) off();
          response.off('drain', onDrain);
        },
      },
    );
    const onDrain = (): void => {
      stream.onDrain();
    };
    unsubscribe.push(
      this.bus.subscribe('project.changed', ({ projectId }) => {
        if ((projectId ?? NO_PROJECT) === scope) stream.onProjectChanged();
      }),
      this.bus.subscribe('session.changed', ({ sessionId }) => {
        stream.onSessionChanged(sessionId);
      }),
      this.bus.subscribe('project.access_changed', ({ projectId }) => {
        if (scope === NO_PROJECT || (projectId !== null && projectId !== scope)) return;
        void authorized()
          .then((allowed) => {
            if (!allowed) stream.close();
          })
          .catch(() => {
            stream.close();
          });
      }),
    );
    response.on('drain', onDrain);
    response.once('close', () => {
      stream.close();
    });
    await stream.start();
  }
}
