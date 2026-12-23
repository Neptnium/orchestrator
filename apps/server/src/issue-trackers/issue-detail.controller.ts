import { Controller, Get, Header, Inject, NotFoundException, Param, Query } from '@nestjs/common';
import {
  IdSchema,
  IssueDocumentRefSchema,
  type IssueReferenceLookup,
  IssueReferenceRefsSchema,
  type Me,
  type SessionIssueDocument,
} from '@app/protocol';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { OrganizationAccess } from '../organizations/organization-access.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { IssueDetailService } from './issue-detail.service.js';

/** Serves a session's issue view. */
@Controller()
export class IssueDetailController {
  constructor(
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(IssueDetailService) private readonly issues: IssueDetailService,
    @Inject(OrganizationAccess) private readonly access: OrganizationAccess,
  ) {}

  /**
   * Reads the issue a session was started from, live from its tracker
   * (cached for 30 seconds): summary, body, labels, assignees, comments.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param ref - A repository issue number or linked tracker key.
   * @returns The `SessionIssueDocument`.
   * @throws NotFoundException when the session is absent or not readable by
   *   the caller, or has no linked issue; HttpException 429, 502, 503 or 504
   *   when the tracker cannot be read.
   */
  @Get('api/sessions/:id/issue')
  @Header('Cache-Control', 'private, no-store')
  async get(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Query('ref') ref: unknown,
  ): Promise<SessionIssueDocument> {
    const sessionId = parseInput(IdSchema, id);
    const requested = parseInput(IssueDocumentRefSchema, ref);
    const session = await this.sessions.get(user, sessionId);
    return this.issues.read(session, requested, async () => {
      if (session.projectId === null) throw new NotFoundException('Issue not found');
      await this.access.checkProject(user, session.projectId, 'project.read', true);
    });
  }

  /**
   * Resolves the issues a text refers to, for its reference chips: identity
   * and state only, in one request for the whole text (at most
   * `MAX_ISSUE_REFERENCE_LOOKUPS` references), each read once from the
   * provider and kept for 30 seconds.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param ref - Repository issue numbers and linked tracker keys, once or repeated.
   * @returns One reference or null per `ref`, in order; all null for a
   *   reader of the session who may not read the project.
   * @throws NotFoundException when the session is absent or not readable by
   *   the caller; BadRequestException for no reference, more than the
   *   limit, or a malformed one.
   */
  @Get('api/sessions/:id/issues/lookup')
  @Header('Cache-Control', 'private, no-store')
  async lookup(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Query('ref') ref: unknown,
  ): Promise<IssueReferenceLookup> {
    const sessionId = parseInput(IdSchema, id);
    const refs = parseInput(IssueReferenceRefsSchema, ref);
    const session = await this.sessions.get(user, sessionId);
    return this.issues.lookup(session, refs, async () => {
      if (session.projectId === null) throw new NotFoundException('Issue not found');
      await this.access.checkProject(user, session.projectId, 'project.read', true);
    });
  }
}
