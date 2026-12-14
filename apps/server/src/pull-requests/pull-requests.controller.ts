import { STATUS_CODES } from 'node:http';
import {
  Body,
  Controller,
  Get,
  Header,
  HttpException,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import {
  type ActivityEntry,
  IdSchema,
  MAX_ACTIVITY_ENTRIES,
  type Me,
  OpenPullRequestRequestSchema,
  PULL_REQUEST_ERROR_HTTP_STATUS,
  type PullRequestApiError,
  type PullRequestDetail,
  PullRequestLookupUrlsSchema,
  type PullRequestPreview,
} from '@app/protocol';
import type { Response } from 'express';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { ProjectsService } from '../projects/projects.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { PullRequestFailure, PullRequestsService } from './pull-requests.service.js';
import { SessionActivityService } from './session-activity.service.js';

const ActivityLimitSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(MAX_ACTIVITY_ENTRIES)
  .default(MAX_ACTIVITY_ENTRIES);

/**
 * Opens and reads session pull requests, resolves project chat previews, and provides activity.
 */
@Controller()
export class PullRequestsController {
  constructor(
    @Inject(ProjectsService) private readonly projects: ProjectsService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(PullRequestsService) private readonly pullRequests: PullRequestsService,
    @Inject(SessionActivityService) private readonly activities: SessionActivityService,
  ) {}

  /**
   * Resolves PR links for the repository of a readable project.
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param urls - One or more `url` query fields.
   * @returns One compact preview or null per requested link.
   * @throws NotFoundException if the project is not readable by the caller.
   */
  @Get('api/projects/:id/pull-requests/lookup')
  @Header('Cache-Control', 'private, no-store')
  async lookup(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Query('url') urls: unknown,
  ): Promise<(PullRequestPreview | null)[]> {
    const project = await this.projects.requireOwned(user, parseInput(IdSchema, id));
    return this.pullRequests.lookupPreviews(project, parseInput(PullRequestLookupUrlsSchema, urls));
  }

  /**
   * Lists the rows of a session's Activity section: its current state, then
   * what it did (workspace, branch, commits, pull request, automatic fixes,
   * reviews), newest first.
   *
   * @remarks
   * The protocol's `sessionActivityEntries` over the session's events,
   * computed here. Works with or without a git host.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param limit - `?limit=`: most rows, 1 to `MAX_ACTIVITY_ENTRIES` (the default).
   * @returns `ActivityEntry[]`.
   * @throws NotFoundException when the session is absent or owned by someone else.
   */
  @Get('api/sessions/:id/activity')
  async activity(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Query('limit') limit: unknown,
  ): Promise<ActivityEntry[]> {
    const sessionId = parseInput(IdSchema, id);
    const session = await this.sessions.get(user, sessionId);
    return this.activities.entries(sessionId, session, parseInput(ActivityLimitSchema, limit));
  }

  /**
   * Reads the pull request of a session: the stored copy of what the git
   * host says, never a call to the host.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @returns The `PullRequestDetail`.
   * @throws NotFoundException when the session is absent or owned by someone
   *   else, or has no pull request.
   * @throws HttpException 501 with the code `not_configured` when the
   *   session has no stored pull request and no source control connection
   *   serves its repository.
   */
  @Get('api/sessions/:id/pull-request')
  async get(@CurrentUser() user: Me, @Param('id') id: string): Promise<PullRequestDetail> {
    const sessionId = parseInput(IdSchema, id);
    await this.sessions.get(user, sessionId);
    // The stored copy if there is one, whichever connection serves it now.
    const detail = await this.pullRequests.detail(sessionId);
    if (detail !== null) return detail;
    const served = await this.pullRequests.servesSession(sessionId);
    if (served !== 'served') {
      const statusCode = PULL_REQUEST_ERROR_HTTP_STATUS.not_configured;
      const body: PullRequestApiError = {
        statusCode,
        error: 'Not Implemented',
        message:
          served === 'no_connection'
            ? 'No git host is configured on this server'
            : "No source control connection serves this session's repository",
        code: 'not_configured',
      };
      throw new HttpException(body, statusCode);
    }
    throw new NotFoundException('The session has no pull request');
  }

  /**
   * Opens the pull request of a session: from its branch to its project's
   * default branch, which the body cannot change.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param body - `OpenPullRequestRequest`: `{ title, body?, draft? }`.
   * @param response - Receives 201 when opened, 200 when the branch already
   *   had an open pull request (which is then linked).
   * @returns The pull request.
   * @throws HttpException with a `PullRequestApiError` body and the status
   *   of its code.
   */
  @Post('api/sessions/:id/pull-request')
  async open(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<PullRequestDetail> {
    const sessionId = parseInput(IdSchema, id);
    const request = parseInput(OpenPullRequestRequestSchema, body);
    try {
      const { created, pullRequest } = await this.pullRequests.openForUser(
        user,
        sessionId,
        request,
      );
      response.status(created ? 201 : 200);
      return pullRequest;
    } catch (error) {
      if (!(error instanceof PullRequestFailure)) throw error;
      const statusCode = PULL_REQUEST_ERROR_HTTP_STATUS[error.code];
      const answer: PullRequestApiError = {
        statusCode,
        error: STATUS_CODES[statusCode] ?? 'Pull request error',
        message: error.message,
        code: error.code,
      };
      throw new HttpException(answer, statusCode);
    }
  }
}
