import { Controller, Get, Header, Inject, Param } from '@nestjs/common';
import { IdSchema, type Me, type SessionIssueDocument } from '@app/protocol';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { IssueDetailService } from './issue-detail.service.js';

/** Serves a session's issue view. */
@Controller()
export class IssueDetailController {
  constructor(
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(IssueDetailService) private readonly issues: IssueDetailService,
  ) {}

  /**
   * Reads the issue a session was started from, live from its tracker
   * (cached for 30 seconds): summary, body, labels, assignees, comments.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @returns The `SessionIssueDocument`.
   * @throws NotFoundException when the session is absent or not readable by
   *   the caller, or has no linked issue; HttpException 429, 502, 503 or 504
   *   when the tracker cannot be read.
   */
  @Get('api/sessions/:id/issue')
  @Header('Cache-Control', 'private, no-store')
  async get(@CurrentUser() user: Me, @Param('id') id: string): Promise<SessionIssueDocument> {
    const sessionId = parseInput(IdSchema, id);
    await this.sessions.get(user, sessionId);
    return this.issues.read(sessionId);
  }
}
