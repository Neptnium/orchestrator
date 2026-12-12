import {
  Controller,
  Get,
  HttpException,
  Inject,
  NotFoundException,
  Param,
  Query,
} from '@nestjs/common';
import {
  type ActivityEntry,
  IdSchema,
  MAX_ACTIVITY_ENTRIES,
  type Me,
  PULL_REQUEST_ERROR_HTTP_STATUS,
  type PullRequestApiError,
  type PullRequestDetail,
} from '@app/protocol';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { PullRequestsService } from './pull-requests.service.js';
import { SessionActivityService } from './session-activity.service.js';

const ActivityLimitSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(MAX_ACTIVITY_ENTRIES)
  .default(MAX_ACTIVITY_ENTRIES);

/**
 * The data of the Info panel that is not the session itself: its pull
 * request and its activity. Requires a login session; another user's
 * session is "not found".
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
}
