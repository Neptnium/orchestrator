import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import {
  type CommandAccepted,
  ContinueSessionRequestSchema,
  type Continuation,
  type HandoffReceiver,
  IdSchema,
  type Me,
  TransferSessionRequestSchema,
} from '@app/protocol';
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { SessionHandoffService } from './session-handoff.service.js';

/** Project session handoff routes, available to the owner or an organization admin. */
@Controller('api/sessions/:id/handoff')
export class SessionHandoffController {
  constructor(
    @Inject(SessionHandoffService) private readonly handoff: SessionHandoffService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Lists teammates who can receive the source session.
   * @param user - Authenticated user.
   * @param id - Source session id.
   * @returns Eligible receivers.
   */
  @Get('receivers')
  receivers(@CurrentUser() user: Me, @Param('id') id: string): Promise<HandoffReceiver[]> {
    return this.handoff.receivers(user, parseInput(IdSchema, id));
  }

  /**
   * Transfers the session to a teammate.
   * @param user - Authenticated user.
   * @param id - Source session id.
   * @param body - Receiver and optional timeline note.
   * @param request - HTTP request for the audit origin.
   * @returns The runner transfer command.
   */
  @Post('transfer')
  @HttpCode(202)
  transfer(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<CommandAccepted> {
    const sessionId = parseInput(IdSchema, id);
    const input = TransferSessionRequestSchema.safeParse(body);
    return this.audit.audited(
      {
        action: 'session.transfer',
        actor: userActor(user),
        target: { kind: 'session', id: sessionId },
        origin: this.audit.origin(request),
        ...(input.success ? { metadata: { receiverId: input.data.receiverId } } : {}),
      },
      () => this.handoff.transfer(user, sessionId, parseInput(TransferSessionRequestSchema, body)),
      ({ commandId }) => ({ metadata: { commandId } }),
    );
  }

  /**
   * Returns the source session's current continuation draft.
   * @param user - Authenticated user.
   * @param id - Source session id.
   * @returns The draft or null.
   */
  @Get('continuation')
  continuation(@CurrentUser() user: Me, @Param('id') id: string): Promise<Continuation | null> {
    return this.handoff.continuation(user, parseInput(IdSchema, id));
  }

  /**
   * Asks the current agent for a handoff note.
   * @param user - Authenticated user.
   * @param id - Source session id.
   * @param request - HTTP request for the audit origin.
   * @returns The note request or current draft.
   */
  @BodylessMutation()
  @Post('continuation')
  @HttpCode(202)
  requestNote(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Req() request: Request,
  ): Promise<Continuation> {
    const sessionId = parseInput(IdSchema, id);
    return this.audit.audited(
      {
        action: 'session.continuation_request',
        actor: userActor(user),
        target: { kind: 'session', id: sessionId },
        origin: this.audit.origin(request),
      },
      () => this.handoff.requestNote(user, sessionId),
      (draft) => ({ metadata: { draftId: draft.id } }),
    );
  }

  /**
   * Starts a successor with the note the user reviewed.
   * @param user - Authenticated user.
   * @param id - Source session id.
   * @param body - Draft id, driver, model and note.
   * @param request - HTTP request for the audit origin.
   * @returns The allocated continuation.
   */
  @Post('continuation/start')
  @HttpCode(202)
  continue(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<Continuation> {
    const sessionId = parseInput(IdSchema, id);
    return this.audit.audited(
      {
        action: 'session.continuation_start',
        actor: userActor(user),
        target: { kind: 'session', id: sessionId },
        origin: this.audit.origin(request),
      },
      () => this.handoff.continue(user, sessionId, parseInput(ContinueSessionRequestSchema, body)),
      (draft) => ({ metadata: { draftId: draft.id, successorId: draft.successorId } }),
    );
  }
}
