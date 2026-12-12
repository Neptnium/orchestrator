import { Inject, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { NO_PROJECT, type ProjectScope } from '@app/protocol';
import type { Request, Response } from 'express';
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
    request: Request,
    response: Response,
    actor: Actor,
    scope: ProjectScope,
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
    response.write('retry: 2000\n\n');

    const source: ProjectStreamSource = {
      project: async () => {
        try {
          const project = await this.sessions.requireScope(actor, scope);
          return project === null ? null : toProject(project);
        } catch (error) {
          if (error instanceof NotFoundException) return undefined;
          throw error;
        }
      },
      // A project that is gone ends the stream through `project()`.
      activeSessions: () =>
        this.sessions.list(actor, { projectId: scope, archived: false }).catch((error: unknown) => {
          if (error instanceof NotFoundException) return [];
          throw error;
        }),
      archived: () => this.sessions.archivedOf(actor, scope),
      archivedCount: () => this.sessions.countArchived(actor, scope),
      sessionsByIds: (ids) => this.sessions.listByIds(actor, scope, ids),
      authorized: async () => (await this.auth.userForToken(token))?.id === actor.id,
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
    );
    response.on('drain', onDrain);
    response.once('close', () => {
      stream.close();
    });
    await stream.start();
  }
}
