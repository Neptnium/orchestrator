import { STATUS_CODES } from 'node:http';
import { Body, Controller, HttpException, Inject, Param, Post, Res } from '@nestjs/common';
import {
  IdSchema,
  type Me,
  OpenPullRequestRequestSchema,
  PULL_REQUEST_ERROR_HTTP_STATUS,
  type PullRequestApiError,
  type PullRequestDetail,
} from '@app/protocol';
import type { Response } from 'express';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { PullRequestFailure, PullRequestOpeningService } from './pull-request-opening.service.js';

/** The pull request of a session, for its owner. Requires a login session. */
@Controller('api/sessions')
export class PullRequestOpeningController {
  constructor(
    @Inject(PullRequestOpeningService) private readonly pullRequests: PullRequestOpeningService,
  ) {}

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
