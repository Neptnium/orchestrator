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
import { type GitHubManifestStart, type Me, StartGitHubAppRequestSchema } from '@app/protocol';
import type { Request, Response } from 'express';
import { AuditService } from '../audit/audit.service.js';
import { AuthService, SESSION_COOKIE } from '../auth/auth.service.js';
import { browserOrigin, CurrentUser, Public } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { requireAdmin } from '../source-control/source-control.controller.js';
import { sourceControlError } from '../source-control/source-control.service.js';
import { type BrowserAnswer, GitHubAppFlowService } from './github-app-flow.service.js';

/**
 * The routes of the one-click GitHub App (docs/protocol.md, "GitHub:
 * one-click App"): the start (JSON, admin), and the browser routes (the
 * manifest's form page, GitHub's callback, the setup after an installation).
 *
 * @remarks
 * The browser routes take no login guard: a browser that comes from GitHub
 * must get a redirect, never a JSON error. They read the login themselves
 * and answer `admin_required` through the settings page.
 */
@Controller('api/source-control/github')
export class GitHubAppController {
  constructor(
    @Inject(GitHubAppFlowService) private readonly flow: GitHubAppFlowService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Starts creating a GitHub App.
   *
   * @param user - Authenticated user; must be the admin.
   * @param body - `StartGitHubAppRequest`.
   * @param request - The request, for the server's origin.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns 201 `GitHubManifestStart`.
   * @throws HttpException 403 `admin_required`, 409 `encryption_key_missing`
   *   or `limit_reached`, 400 for an invalid body.
   */
  @Post('manifest')
  @HttpCode(201)
  start(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<GitHubManifestStart> {
    requireAdmin(user);
    response.setHeader('Cache-Control', 'no-store');
    const input = parseInput(StartGitHubAppRequestSchema, body ?? {});
    return this.flow.start(user, input, this.origin(request));
  }

  /**
   * The page that posts a flow's manifest to GitHub, once, with its own
   * Content-Security-Policy.
   *
   * @param state - The flow's state.
   * @param request - The request, for the login and the origin.
   * @param response - Receives the page or the redirect.
   */
  @Public()
  @Get('manifest/form')
  async form(
    @Query('state') state: unknown,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    const answer = await this.flow.form(await this.user(request), state, this.origin(request));
    send(response, answer);
  }

  /**
   * GitHub's callback with the code of the new App.
   *
   * @param query - `code` and `state`.
   * @param request - The request, for the login and the origin.
   * @param response - Receives the redirect.
   */
  @Public()
  @Get('callback')
  async callback(
    @Query() query: unknown,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    send(
      response,
      await this.flow.callback(
        await this.user(request),
        query,
        this.origin(request),
        this.audit.origin(request),
      ),
    );
  }

  /**
   * GitHub's setup callback after an installation of a connection's App.
   *
   * @param id - The connection.
   * @param query - `installation_id` and `setup_action`, never trusted.
   * @param request - The request, for the login and the origin.
   * @param response - Receives the redirect.
   */
  @Public()
  @Get(':id/setup')
  async setup(
    @Param('id') id: string,
    @Query() query: unknown,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    send(
      response,
      await this.flow.setup(
        await this.user(request),
        id,
        query,
        this.origin(request),
        this.audit.origin(request),
      ),
    );
  }

  private async user(request: Request): Promise<Me | null> {
    const token = (request.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    if (token === undefined || token === '') return null;
    return this.auth.userForToken(token);
  }

  private origin(request: Request): string {
    const origin = browserOrigin(request, this.config.publicOrigin);
    if (origin === null) throw sourceControlError('internal', 'The request has no usable origin');
    return origin;
  }
}

/**
 * Sends a browser route's answer: a page with its own policy, or a
 * `303 See Other`. Neither may be cached.
 *
 * @param response - The response.
 * @param answer - The page or the redirect.
 */
function send(response: Response, answer: BrowserAnswer): void {
  response.setHeader('Cache-Control', 'no-store');
  if (answer.kind === 'redirect') {
    response.redirect(303, answer.location);
    return;
  }
  response.setHeader('Content-Security-Policy', answer.contentSecurityPolicy);
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.status(200).type('html').send(answer.html);
}
