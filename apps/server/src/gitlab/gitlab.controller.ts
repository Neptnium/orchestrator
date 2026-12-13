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
  IdSchema,
  type Me,
  RegisterGitLabRequestSchema,
  SOURCE_CONTROL_API_PATH,
  SOURCE_CONTROL_ERROR_HTTP_STATUS,
  type SourceControlConnection,
  type SourceControlErrorCode,
  type SourceControlRedirectQuery,
  sourceControlSettingsUrl,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { type AuthedRequest, BodylessMutation, CurrentUser, Public } from '../auth/auth.guard.js';
import { AuthService, SESSION_COOKIE } from '../auth/auth.service.js';
import { apiError } from '../common/api-error.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { parseInput } from '../common/validation.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { GitLabConnections, GitLabRouteError } from './gitlab-connections.service.js';

/** Root of the GitLab routes, without the leading `/`. */
const GITLAB_ROOT = `${SOURCE_CONTROL_API_PATH.slice(1)}/gitlab`;

/**
 * Builds the error answer of a source control route.
 *
 * @param code - The error code.
 * @param message - Text for the admin.
 * @returns The exception to throw.
 */
function sourceControlError(code: SourceControlErrorCode, message: string): Error {
  return apiError(SOURCE_CONTROL_ERROR_HTTP_STATUS[code], message, { code });
}

/**
 * Tells whether an account may manage source control connections.
 *
 * @remarks
 * `Me.admin` says so when the server sets it. Without it (an account read
 * before `Me.admin` existed), the first account is the admin, as the
 * first-run setup and `ORCH_ADMIN_EMAIL` make it (ARCHITECTURE.md, "First
 * admin").
 *
 * @param db - Database.
 * @param user - The account.
 * @returns True for an admin.
 */
export async function isSourceControlAdmin(db: Db, user: Me): Promise<boolean> {
  if (user.admin !== undefined) return user.admin;
  const first = await db
    .selectFrom('users')
    .select('id')
    .orderBy('created_at')
    .orderBy('id')
    .limit(1)
    .executeTakeFirst();
  return first?.id === user.id;
}

/**
 * Returns the server's public origin: `ORCH_PUBLIC_ORIGIN`, else the
 * origin of the request (as the request policy checks it).
 *
 * @param request - The request.
 * @param publicOrigin - `ORCH_PUBLIC_ORIGIN`, or null.
 * @returns The origin, for example `https://orch.example.com`.
 */
export function publicOriginOf(request: Request, publicOrigin: string | null): string {
  if (publicOrigin !== null) return publicOrigin;
  const host = request.headers.host ?? 'localhost';
  return URL.parse(`${request.protocol}://${host}`)?.origin ?? `${request.protocol}://localhost`;
}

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
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('gitlab');
  }

  /**
   * Registers a GitLab OAuth application (`POST /api/source-control/gitlab/applications`).
   *
   * @param user - Authenticated user.
   * @param body - `RegisterGitLabRequest`; the secret is write-only.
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
    @Res({ passthrough: true }) response: Response,
  ): Promise<SourceControlConnection> {
    response.setHeader('Cache-Control', 'no-store');
    await this.requireAdmin(user);
    const input = parseInput(RegisterGitLabRequestSchema, body);
    return this.routed(() => this.gitlab.register(user, input));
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
   *   `encryption_key_missing`, `limit_reached`.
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
    await this.requireAdmin(user);
    const connectionId = IdSchema.safeParse(id);
    if (!connectionId.success) throw sourceControlError('not_found', 'No such connection');
    return this.routed(() =>
      this.gitlab.startAuthorization(
        user,
        connectionId.data,
        publicOriginOf(request, this.config.publicOrigin),
      ),
    );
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
    const origin = publicOriginOf(request, this.config.publicOrigin);
    let target: SourceControlRedirectQuery;
    try {
      const parsed = GitLabCallbackQuerySchema.parse(query ?? {});
      const user = await this.loggedIn(request);
      const admin = user !== null && (await isSourceControlAdmin(this.db, user));
      target = await this.gitlab.completeAuthorization({
        userId: admin ? user.id : null,
        query: parsed,
        publicOrigin: origin,
      });
    } catch (error) {
      this.logger.error('gitlab callback failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      target = { error: 'internal' };
    }
    response.setHeader('Cache-Control', 'no-store');
    response.redirect(303, `${origin}${sourceControlSettingsUrl(target)}`);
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
   * Refuses an account that is not an admin.
   *
   * @param user - The account.
   * @throws HttpException 403 `admin_required`.
   */
  private async requireAdmin(user: Me): Promise<void> {
    if (!(await isSourceControlAdmin(this.db, user))) {
      throw sourceControlError('admin_required', 'Only an admin manages source control');
    }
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
