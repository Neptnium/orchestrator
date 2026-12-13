import { mayManageSourceControl } from '../organizations/organization-access.js';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  type GitLabAuthorizationStart,
  GitLabCallbackQuerySchema,
  type Me,
  RegisterGitLabRequestSchema,
  SOURCE_CONTROL_API_PATH,
  type SourceControlConnection,
  type SourceControlRedirectQuery,
  sourceControlSettingsUrl,
} from '@app/protocol';
import type { Request, Response } from 'express';
import {
  type AuthedRequest,
  BodylessMutation,
  browserOrigin,
  CurrentUser,
  Public,
} from '../auth/auth.guard.js';
import { ANONYMOUS_ACTOR, repeatableRefusal, userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { AuthService, SESSION_COOKIE } from '../auth/auth.service.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { parseInput } from '../common/validation.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { connectionIdOf, requireAdmin } from '../source-control/source-control.controller.js';
import { sourceControlError } from '../source-control/source-control.service.js';
import { GitLabConnections, GitLabRouteError } from './gitlab-connections.service.js';

/** Root of the GitLab routes, without the leading `/`. */
const GITLAB_ROOT = `${SOURCE_CONTROL_API_PATH.slice(1)}/gitlab`;

/**
 * GitLab's routes under `/api/source-control/gitlab` (docs/protocol.md,
 * "Routes", "GitLab: OAuth application"): register an OAuth application,
 * start its authorization, and GitLab's browser callback. The JSON routes
 * need an admin's login; the callback needs the login of the admin who
 * started the flow and always answers a redirect to the settings page.
 */
@Controller(GITLAB_ROOT)
export class GitLabController {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(GitLabConnections) private readonly gitlab: GitLabConnections,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('gitlab');
  }

  /**
   * Registers a GitLab OAuth application (`POST /api/source-control/gitlab/applications`).
   *
   * @param user - Authenticated user.
   * @param body - `RegisterGitLabRequest`; the secret is write-only.
   * @param request - The request, for the audit log.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns The connection (201), `action_required` with `authorization_required`.
   * @throws HttpException `admin_required`, `encryption_key_missing`,
   *   `already_connected`, `limit_reached`, or 400 for an invalid body.
   */
  @Post('applications')
  @HttpCode(201)
  async register(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SourceControlConnection> {
    response.setHeader('Cache-Control', 'no-store');
    return this.audit.audited(
      {
        action: 'source_control.connection_create',
        actor: userActor(user),
        target: { kind: 'source_control_connection', id: null },
        origin: this.audit.origin(request),
        metadata: { provider: 'gitlab' },
      },
      async () => {
        requireAdmin(user);
        const input = parseInput(RegisterGitLabRequestSchema, body);
        return this.routed(() => this.gitlab.register(user, input));
      },
      (connection) => ({
        target: { kind: 'source_control_connection', id: connection.id },
        metadata: { baseUrl: connection.baseUrl },
      }),
    );
  }

  /**
   * Starts the authorization of a GitLab connection
   * (`POST /api/source-control/gitlab/:id/authorize`).
   *
   * @param user - Authenticated user.
   * @param id - Connection id.
   * @param request - The request, for the public origin.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns Where to send the browser, and the state's expiry.
   * @throws HttpException `admin_required`, `not_found`, `wrong_provider`,
   *   `encryption_key_missing`, `limit_reached`, or `internal` when the
   *   request has no usable origin.
   */
  @Post(':id/authorize')
  @HttpCode(200)
  @BodylessMutation()
  async authorize(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<GitLabAuthorizationStart> {
    response.setHeader('Cache-Control', 'no-store');
    requireAdmin(user);
    const connectionId = connectionIdOf(id);
    const origin = browserOrigin(request, this.config.publicOrigin);
    if (origin === null) throw sourceControlError('internal', 'The request has no usable origin');
    return this.routed(() => this.gitlab.startAuthorization(user, connectionId, origin));
  }

  /**
   * GitLab's browser callback (`GET /api/source-control/gitlab/callback`):
   * completes the authorization and redirects (303) to the settings page.
   *
   * @param query - `code` and `state`, or `error` and `state`.
   * @param request - The request: its login cookie and origin.
   * @param response - Receives the redirect.
   */
  @Get('callback')
  @Public()
  async callback(
    @Query() query: unknown,
    @Req() request: AuthedRequest,
    @Res() response: Response,
  ): Promise<void> {
    const origin = browserOrigin(request, this.config.publicOrigin);
    let target: SourceControlRedirectQuery;
    let user: Me | null = null;
    try {
      if (origin === null) throw new Error('The request has no usable origin');
      const parsed = GitLabCallbackQuerySchema.parse(query ?? {});
      user = await this.loggedIn(request);
      target = await this.gitlab.completeAuthorization({
        userId: mayManageSourceControl(user) ? user.id : null,
        query: parsed,
        publicOrigin: origin,
      });
    } catch (error) {
      this.logger.error('gitlab callback failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      target = { error: 'internal' };
    }
    // A callback that names no flow (a forged or stale state) is not recorded:
    // anyone can call this public route.
    if (target.connection !== undefined) {
      const origin = this.audit.origin(request);
      const result = target.outcome ?? target.error ?? 'unknown';
      await this.audit.record({
        action: 'source_control.connection_install',
        actor: user === null ? ANONYMOUS_ACTOR : userActor(user),
        target: { kind: 'source_control_connection', id: target.connection },
        outcome:
          target.error === undefined
            ? 'success'
            : target.error === 'admin_required'
              ? 'denied'
              : 'failure',
        origin,
        metadata: { provider: 'gitlab', result },
        // A refused callback leaves its state usable: anyone holding it can repeat it.
        ...(target.error === undefined
          ? {}
          : { dedupe: repeatableRefusal(origin, target.connection, result) }),
      });
    }
    response.setHeader('Cache-Control', 'no-store');
    response.redirect(303, `${origin ?? ''}${sourceControlSettingsUrl(target)}`);
  }

  /**
   * Reads the account of the request's login cookie, on a public route.
   *
   * @param request - The request.
   * @returns The account, or null without a valid login.
   */
  private async loggedIn(request: AuthedRequest): Promise<Me | null> {
    const token = (request.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    if (token === undefined || token === '') return null;
    return this.auth.userForToken(token);
  }

  /**
   * Runs a route's work, turning its refusals into API errors.
   *
   * @param work - The work.
   * @returns What it returns.
   * @throws HttpException with the refusal's code.
   */
  private async routed<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof GitLabRouteError) throw sourceControlError(error.code, error.message);
      throw error;
    }
  }
}
