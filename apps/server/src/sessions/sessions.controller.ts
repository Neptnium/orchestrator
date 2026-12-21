import {
  InviteSessionCollaboratorSchema,
  type SessionPeople,
  type SessionPerson,
} from '@app/protocol';
import { StreamLimits } from '../streams/stream-limits.service.js';
import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import {
  chosenAgentFields,
  SelectSessionAccountSchema,
  type AgentRecovery,
  type CommandAccepted,
  CreateSessionRequestSchema,
  type EventsPage,
  IdSchema,
  LocalIdSchema,
  type Me,
  PermissionAnswerRequestSchema,
  PromptRequestSchema,
  EditQueuedPromptRequestSchema,
  ReorderQueuedPromptsRequestSchema,
  SessionConfigRequestSchema,
  agentOptionsAuditValue,
  type SessionDetail,
  SessionListQuerySchema,
  type SessionSummary,
  UpdateSessionRequestSchema,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { auditFailureOf, userActor } from '../audit/audit-record.js';
import { collaboratorMetadata } from '../audit/collaborator-metadata.js';
import { AuditService } from '../audit/audit.service.js';
import { auditPermissionAnswer } from '../audit/permission-answer.js';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { IssueTrackersService } from '../issue-trackers/issue-trackers.service.js';
import { SessionStreamService } from './session-stream.service.js';
import { SessionsService } from './sessions.service.js';

const AfterSchema = z.coerce.number().int().min(0).default(0);
const LimitSchema = z.coerce.number().int().min(1).max(1000).default(500);
const SeqParamSchema = z.coerce.number().int().min(1);
const RequestIdSchema = z.string().min(1).max(200);

/**
 * Sessions REST API and SSE stream. Every route requires a login session.
 * Changes of a live session's settings and answers to permission requests
 * are recorded in the audit log.
 */
@Controller('api/sessions')
export class SessionsController {
  constructor(
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(SessionStreamService) private readonly stream: SessionStreamService,
    @Inject(StreamLimits) private readonly limits: StreamLimits,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(IssueTrackersService) private readonly trackers: IssueTrackersService,
  ) {}

  /**
   * Lists the user's sessions.
   *
   * @param user - Authenticated user.
   * @param query - `?projectId=<id>|none&archived=true|false` (`SessionListQuery`).
   * @returns Sessions, newest first.
   */
  @Get()
  list(@CurrentUser() user: Me, @Query() query: unknown): Promise<SessionSummary[]> {
    return this.sessions.list(user, parseInput(SessionListQuerySchema, query));
  }

  /**
   * Creates a session and its sandbox.
   *
   * @param user - Authenticated user.
   * @param body - `CreateSessionRequest`: name, and optional repoUrl, driver, projectId,
   *   role, title, parentSessionId, model, effort, approvalMode or issue selection.
   * @param incoming - HTTP request for audit attribution.
   * @returns The new session (201).
   */
  @Post()
  create(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() incoming: Request,
  ): Promise<SessionDetail> {
    const request = parseInput(CreateSessionRequestSchema, body);
    // The schema fills absent fields: only the raw body tells what was chosen.
    const choice = chosenAgentFields(body, request);
    return this.audit.audited(
      {
        action: 'session.create',
        actor: userActor(user),
        target: { kind: 'session', id: null },
        projectId: request.projectId ?? undefined,
        origin: this.audit.origin(incoming),
        metadata: {
          linkedIssue: request.issue !== undefined,
          shareSandboxWithSessionId: request.shareSandboxWithSessionId,
        },
      },
      async () => {
        if (request.issue === undefined) return this.sessions.create(user, request, choice);
        const prepared = await this.trackers.prepareSession(user, request);
        return this.sessions.create(user, prepared.request, choice, prepared.hooks);
      },
      (session) => ({ target: { kind: 'session', id: session.id } }),
    );
  }

  /**
   * Reads a session with its sandbox.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @returns The session.
   */
  @Get(':id')
  get(@CurrentUser() user: Me, @Param('id') id: string): Promise<SessionDetail> {
    return this.sessions.get(user, parseInput(IdSchema, id));
  }

  /**
   * Changes a session's title, pin or archive state.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param body - `UpdateSessionRequest`: `{ title?, pinned?, archived? }`, at least one.
   * @returns The updated session.
   */
  @Patch(':id')
  update(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<SessionDetail> {
    return this.sessions.update(
      user,
      parseInput(IdSchema, id),
      parseInput(UpdateSessionRequestSchema, body),
    );
  }

  /**
   * Lists the session owner and invited people.
   * @param user - Authenticated session reader.
   * @param id - Session id.
   * @returns The owner and collaborators.
   */
  @Get(':id/collaborators')
  collaborators(@CurrentUser() user: Me, @Param('id') id: string): Promise<SessionPeople> {
    return this.sessions.collaborators(user, parseInput(IdSchema, id));
  }

  /**
   * Searches project readers eligible for invitation.
   * @param user - Authenticated invitation manager.
   * @param id - Session id.
   * @param search - Name to search for.
   * @returns Matching candidates.
   */
  @Get(':id/collaborators/candidates')
  collaboratorCandidates(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Query('q') search: unknown,
  ): Promise<SessionPerson[]> {
    return this.sessions.collaboratorCandidates(
      user,
      parseInput(IdSchema, id),
      parseInput(z.string().trim().max(120).default(''), search),
    );
  }

  /**
   * Invites a project reader to drive the session.
   * @param user - Authenticated invitation manager.
   * @param id - Session id.
   * @param body - Account id of the invitee.
   * @param request - HTTP request supplying audit origin.
   * @returns Once the invitation has been stored.
   */
  @Post(':id/collaborators')
  @HttpCode(204)
  async inviteCollaborator(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<void> {
    const sessionId = parseInput(IdSchema, id);
    const origin = this.audit.origin(request);
    let userId: string | undefined;
    try {
      userId = parseInput(InviteSessionCollaboratorSchema, body).userId;
      await this.sessions.changeCollaborator(user, sessionId, userId, true, origin);
    } catch (error) {
      const failure = auditFailureOf(error);
      await this.audit.record({
        action: 'session.collaborator_add',
        actor: userActor(user),
        target: { kind: 'session', id: sessionId },
        origin,
        outcome: failure.outcome,
        metadata: { ...collaboratorMetadata(userId), ...failure.metadata },
      });
      throw error;
    }
  }

  /**
   * Removes a collaborator or lets that collaborator leave.
   * @param user - Authenticated caller.
   * @param id - Session id.
   * @param userId - Collaborator id.
   * @param request - HTTP request supplying audit origin.
   * @returns Once the invitation has been removed.
   */
  @BodylessMutation()
  @Delete(':id/collaborators/:userId')
  @HttpCode(204)
  async removeCollaborator(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('userId') userId: string,
    @Req() request: Request,
  ): Promise<void> {
    const sessionId = parseInput(IdSchema, id);
    const origin = this.audit.origin(request);
    let collaboratorId: string | undefined;
    try {
      collaboratorId = parseInput(IdSchema, userId);
      await this.sessions.changeCollaborator(user, sessionId, collaboratorId, false, origin);
    } catch (error) {
      const failure = auditFailureOf(error);
      await this.audit.record({
        action: 'session.collaborator_remove',
        actor: userActor(user),
        target: { kind: 'session', id: sessionId },
        origin,
        outcome: failure.outcome,
        metadata: { ...collaboratorMetadata(collaboratorId), ...failure.metadata },
      });
      throw error;
    }
  }

  /**
   * Changes the account for future turns in an idle gateway session.
   * @param user - Authenticated caller.
   * @param id - Session ID from the route.
   * @param body - Selection body with the account ID or null for the default.
   * @returns The session with its updated selection.
   */
  @Put(':id/agent-account')
  selectAccount(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<SessionDetail> {
    return this.sessions.selectAccount(
      user,
      parseInput(IdSchema, id),
      parseInput(SelectSessionAccountSchema, body).accountId,
    );
  }

  /**
   * Reads a page of history.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param after - Exclusive lower seq bound.
   * @param limit - Page size.
   * @returns The page.
   */
  @Get(':id/events')
  events(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Query('after') after: unknown,
    @Query('limit') limit: unknown,
  ): Promise<EventsPage> {
    return this.sessions.events(
      user,
      parseInput(IdSchema, id),
      parseInput(AfterSchema, after),
      parseInput(LimitSchema, limit),
    );
  }

  /**
   * Returns the full output of a (possibly truncated) tool result or script run.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param seq - Seq of the `tool.result` or `script.finished` event.
   * @returns The output as plain text.
   */
  @Get(':id/events/:seq/output')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  async toolOutput(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('seq') seq: string,
  ): Promise<string | StreamableFile> {
    const output = await this.sessions.toolOutput(
      user,
      parseInput(IdSchema, id),
      parseInput(SeqParamSchema, seq),
    );
    return typeof output === 'string' ? output : new StreamableFile(output);
  }

  /**
   * Streams history then live events as SSE. A stalled write closes the
   * connection. Reconnecting clients resume after `Last-Event-ID` (or `?after=`).
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param after - Optional `?after=` query.
   * @param request - Express request.
   * @param response - Express response.
   */
  @Get(':id/stream')
  async streamEvents(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Query('after') after: unknown,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    const sessionId = parseInput(IdSchema, id);
    await this.sessions.get(user, sessionId);
    const lastEventId = request.headers['last-event-id'];
    const from = parseInput(AfterSchema, typeof lastEventId === 'string' ? lastEventId : after);
    await this.limits.admitSse(request, response, user.id);
    await this.stream.serve(request, response, sessionId, from, user);
  }

  /**
   * Sends a prompt.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param body - `{ text }`.
   * @returns The command id (202).
   */
  @Post(':id/prompts')
  @HttpCode(202)
  prompt(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<CommandAccepted> {
    return this.sessions.prompt(
      user,
      parseInput(IdSchema, id),
      parseInput(PromptRequestSchema, body),
    );
  }

  /**
   * Changes the model, effort or approval mode of a live session.
   *
   * @param user - Authenticated owner.
   * @param id - Session id.
   * @param body - Settings to change.
   * @param request - The request, for the audit log.
   * @returns The command id (202).
   */
  @Post(':id/config')
  @HttpCode(202)
  configure(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<CommandAccepted> {
    const sessionId = parseInput(IdSchema, id);
    const config = parseInput(SessionConfigRequestSchema, body);
    const entries = Object.entries(config) as [string, unknown][];
    const fields = entries
      .filter(([, value]) => value !== undefined)
      .map(([field, value]): [string, unknown] =>
        // Audit metadata takes no objects: the options as `name=value` strings.
        field === 'agentOptions' && config.agentOptions !== undefined
          ? [field, agentOptionsAuditValue(config.agentOptions)]
          : [field, value],
      );
    return this.audit.audited(
      {
        action: 'session.config_update',
        actor: userActor(user),
        target: { kind: 'session', id: sessionId },
        origin: this.audit.origin(request),
        // Model ids, effort, approval mode and agent options: values from closed lists.
        metadata: { fields: fields.map(([field]) => field), ...Object.fromEntries(fields) },
      },
      () => this.sessions.configure(user, sessionId, config),
    );
  }

  /**
   * Drops a prompt while it is still queued.
   *
   * @param user - Authenticated owner.
   * @param id - Session id.
   * @param commandId - Prompt command id.
   * @returns The cancellation command id (202).
   */
  @BodylessMutation()
  @Delete(':id/prompts/:commandId')
  @HttpCode(202)
  cancelPrompt(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('commandId') commandId: string,
  ): Promise<CommandAccepted> {
    return this.sessions.cancelPrompt(
      user,
      parseInput(IdSchema, id),
      parseInput(IdSchema, commandId),
    );
  }

  /**
   * Replaces a queued prompt's text and optionally its attachments.
   * @param user - Authenticated account.
   * @param id - Session id.
   * @param commandId - Prompt command id.
   * @param body - Replacement text and optional attachment ids.
   * @returns The applied edit command id (202).
   */
  @Patch(':id/prompts/:commandId')
  @HttpCode(202)
  editQueuedPrompt(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('commandId') commandId: string,
    @Body() body: unknown,
  ): Promise<CommandAccepted> {
    return this.sessions.editQueuedPrompt(
      user,
      parseInput(IdSchema, id),
      parseInput(IdSchema, commandId),
      parseInput(EditQueuedPromptRequestSchema, body),
    );
  }

  /**
   * Changes the order of the queued prompts.
   * @param user - Authenticated account.
   * @param id - Session id.
   * @param body - The complete new queue order.
   * @returns The applied reorder command id (202).
   */
  @Put(':id/prompts/order')
  @HttpCode(202)
  reorderQueuedPrompts(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<CommandAccepted> {
    return this.sessions.reorderQueuedPrompts(
      user,
      parseInput(IdSchema, id),
      parseInput(ReorderQueuedPromptsRequestSchema, body),
    );
  }

  /**
   * Requests a stop for a running background task.
   * @param user - Authenticated owner.
   * @param id - Session id.
   * @param taskId - Opaque task id.
   * @returns The stop command id (202).
   */
  @BodylessMutation()
  @Post(':id/tasks/:taskId/stop')
  @HttpCode(202)
  stopTask(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('taskId') taskId: string,
  ): Promise<CommandAccepted> {
    return this.sessions.stopTask(
      user,
      parseInput(IdSchema, id),
      parseInput(LocalIdSchema, taskId),
    );
  }

  /**
   * Answers a permission request.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param requestId - Permission request id.
   * @param body - `{ decision, optionId? }`.
   * @param request - The request, for the audit log.
   * @returns The command id (202).
   */
  @Post(':id/permissions/:requestId')
  @HttpCode(202)
  async answerPermission(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('requestId') requestId: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<CommandAccepted> {
    const sessionId = parseInput(IdSchema, id);
    const permission = parseInput(RequestIdSchema, requestId);
    const answer = parseInput(PermissionAnswerRequestSchema, body);
    const queued = await auditPermissionAnswer(
      this.audit,
      {
        actor: userActor(user),
        target: { kind: 'session', id: sessionId },
        origin: this.audit.origin(request),
        metadata: { channel: 'web' },
      },
      permission,
      answer,
      () => this.sessions.answerPermission(user, sessionId, permission, answer),
    );
    return queued.accepted;
  }

  /**
   * Cancels the running turn.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @returns The command id (202).
   */
  @BodylessMutation()
  @Post(':id/cancel')
  @HttpCode(202)
  cancel(@CurrentUser() user: Me, @Param('id') id: string): Promise<CommandAccepted> {
    return this.sessions.cancel(user, parseInput(IdSchema, id));
  }

  /**
   * Stops the session (asynchronous: follow the status to `stopped`).
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @returns The session (202).
   */
  @BodylessMutation()
  @Post(':id/stop')
  @HttpCode(202)
  stop(@CurrentUser() user: Me, @Param('id') id: string): Promise<SessionDetail> {
    return this.sessions.stop(user, parseInput(IdSchema, id));
  }

  /**
   * Deletes a terminal session and its data.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   */
  @BodylessMutation()
  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentUser() user: Me, @Param('id') id: string): Promise<void> {
    await this.sessions.delete(user, parseInput(IdSchema, id));
  }

  /**
   * Shows whether the failed turn's selected account has reconnected.
   * @param user - Authenticated session member.
   * @param id - Session id.
   * @param turnId - Failed turn.
   * @returns Available recovery actions.
   */
  @Get(':id/agent-recovery/:turnId')
  @Header('Cache-Control', 'no-store')
  recovery(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('turnId') turnId: string,
  ): Promise<AgentRecovery> {
    return this.sessions.agentRecovery(
      user,
      parseInput(IdSchema, id),
      parseInput(LocalIdSchema, turnId),
    );
  }

  /**
   * Queues the failed turn's original prompt once.
   * @param user - Authenticated writer who requests the retry.
   * @param id - Session id.
   * @param turnId - Failed turn.
   * @returns The retry command receipt (202).
   */
  @BodylessMutation()
  @Post(':id/agent-recovery/:turnId')
  @HttpCode(202)
  retryAgentTurn(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('turnId') turnId: string,
  ): Promise<CommandAccepted> {
    return this.sessions.retryAgentTurn(
      user,
      parseInput(IdSchema, id),
      parseInput(LocalIdSchema, turnId),
    );
  }
}
