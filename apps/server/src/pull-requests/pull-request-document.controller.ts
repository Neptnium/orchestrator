import { Controller, Get, Header, Inject, Param } from '@nestjs/common';
import { IdSchema, type Me, type PullRequestDocument } from '@app/protocol';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { PullRequestDocumentService } from './pull-request-document.service.js';

/** Serves the live part of a session's pull request view. */
@Controller()
export class PullRequestDocumentController {
  constructor(
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(PullRequestDocumentService) private readonly documents: PullRequestDocumentService,
  ) {}

  /**
   * Reads the description and changed files of a session's pull request,
   * live from the git host (cached for 30 seconds).
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @returns The `PullRequestDocument`.
   * @throws NotFoundException when the session is absent or not readable by
   *   the caller, or has no pull request; HttpException 429, 501, 502 or 504
   *   when the git host cannot be read.
   */
  @Get('api/sessions/:id/pull-request/document')
  @Header('Cache-Control', 'private, no-store')
  async get(@CurrentUser() user: Me, @Param('id') id: string): Promise<PullRequestDocument> {
    const sessionId = parseInput(IdSchema, id);
    await this.sessions.get(user, sessionId);
    return this.documents.read(sessionId);
  }
}
