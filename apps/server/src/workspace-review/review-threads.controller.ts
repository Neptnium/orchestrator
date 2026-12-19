import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import {
  CreateReviewThreadSchema,
  IdSchema,
  SendReviewSelectionSchema,
  SendReviewThreadSchema,
  UpdateReviewThreadSchema,
  type Me,
} from '@app/protocol';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { DATABASE, type Db } from '../db/database.js';
import { OrganizationAccess } from '../organizations/organization-access.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { ReviewThreadsService } from './review-threads.service.js';

/** Session workspace review discussions and prompt delivery. */
@Controller('api/sessions/:id/workspace/threads')
export class ReviewThreadsController {
  private readonly threads: ReviewThreadsService;

  constructor(
    @Inject(DATABASE) db: Db,
    @Inject(SessionsService) sessions: SessionsService,
    @Inject(OrganizationAccess) private readonly access: OrganizationAccess,
  ) {
    this.threads = new ReviewThreadsService(db, sessions);
  }

  /**
   * Lists workspace review discussions.
   * @param actor - Caller.
   * @param id - Session id.
   * @returns Discussions and permissions for the caller.
   */
  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@CurrentUser() actor: Me, @Param('id') id: string) {
    return this.threads.list(actor, parseInput(IdSchema, id));
  }

  /**
   * Creates an anchored discussion and its first comment.
   * @param actor - Caller.
   * @param id - Session id.
   * @param body - Anchor and comment.
   * @returns A promise that resolves when the thread is stored.
   */
  @Post()
  @HttpCode(204)
  async create(@CurrentUser() actor: Me, @Param('id') id: string, @Body() body: unknown) {
    const sessionId = await this.requireWorkspaceRead(actor, id);
    return this.threads.create(actor, sessionId, parseInput(CreateReviewThreadSchema, body));
  }

  /**
   * Changes a discussion or one of its comments.
   * @param actor - Caller.
   * @param id - Session id.
   * @param threadId - Discussion id.
   * @param body - Requested operation and its arguments.
   * @returns A promise that resolves when the change is stored.
   */
  @Patch(':threadId')
  @HttpCode(204)
  async update(
    @CurrentUser() actor: Me,
    @Param('id') id: string,
    @Param('threadId') threadId: string,
    @Body() body: unknown,
  ) {
    const sessionId = await this.requireWorkspaceRead(actor, id);
    return this.threads.update(
      actor,
      sessionId,
      parseInput(IdSchema, threadId),
      parseInput(UpdateReviewThreadSchema, body),
    );
  }

  /**
   * Sends the approved discussion as an ordinary session prompt.
   * @param actor - Caller.
   * @param id - Session id.
   * @param threadId - Discussion id.
   * @param body - Approved preview and optional note.
   * @returns Acknowledgement from the session prompt queue.
   */
  @Post(':threadId/send')
  @HttpCode(202)
  send(
    @CurrentUser() actor: Me,
    @Param('id') id: string,
    @Param('threadId') threadId: string,
    @Body() body: unknown,
  ) {
    return this.threads.send(
      actor,
      parseInput(IdSchema, id),
      parseInput(IdSchema, threadId),
      parseInput(SendReviewThreadSchema, body),
    );
  }

  /**
   * Sends feedback on a fresh line selection and records the resulting thread.
   * @param actor - Caller.
   * @param id - Session id.
   * @param body - Anchor, approved preview and optional note.
   * @returns Acknowledgement from the session prompt queue.
   */
  @Post('send-selection')
  @HttpCode(202)
  sendSelection(@CurrentUser() actor: Me, @Param('id') id: string, @Body() body: unknown) {
    return this.threads.sendSelection(
      actor,
      parseInput(IdSchema, id),
      parseInput(SendReviewSelectionSchema, body),
    );
  }

  private async requireWorkspaceRead(actor: Me, id: string): Promise<string> {
    const sessionId = parseInput(IdSchema, id);
    // The route guard checks the discussion action. Quotes also require
    // the same session-scoped workspace read check as raw file previews.
    await this.access.checkSession(actor, sessionId, 'session.workspace.read');
    return sessionId;
  }
}
