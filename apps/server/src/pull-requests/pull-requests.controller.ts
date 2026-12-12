import { STATUS_CODES } from 'node:http';
import {
  Body,
  Controller,
  Get,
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
} from '@app/protocol';
import type { Response } from 'express';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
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
 * Opens and reads a session's pull request and provides its activity.
 * All routes require the session's owner.
 */
@Controller('api/sessions')
export class PullRequestsController {
  constructor(
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(PullRequestsService) private readonly pullRequests: PullRequestsService,
    @Inject(SessionActivityService) private readonly activities: SessionActivityService,
  ) {}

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
  @Get(':id/activity')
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
   * @throws HttpException 501 with the code `not_configured` when the server
   *   has no git host.
   */
  @Get(':id/pull-request')
  async get(@CurrentUser() user: Me, @Param('id') id: string): Promise<PullRequestDetail> {
    const sessionId = parseInput(IdSchema, id);
    await this.sessions.get(user, sessionId);
    if (!this.pullRequests.configured) {
      const statusCode = PULL_REQUEST_ERROR_HTTP_STATUS.not_configured;
      const body: PullRequestApiError = {
        statusCode,
        error: 'Not Implemented',
        message: 'No git host is configured on this server',
        code: 'not_configured',
      };
      throw new HttpException(body, statusCode);
    }
    const detail = await this.pullRequests.detail(sessionId);
    if (detail === null) throw new NotFoundException('The session has no pull request');
    return detail;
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
  @Post(':id/pull-request')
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
