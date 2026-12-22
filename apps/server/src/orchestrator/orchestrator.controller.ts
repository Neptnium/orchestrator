import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import {
  chosenAgentFields,
  ClearOrchestratorRequestSchema,
  EnsureOrchestratorRequestSchema,
  IdSchema,
  type Me,
  type OrchestratorHome,
  type OrchestratorArchive,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { OrchestratorService } from './orchestrator.service.js';

/**
 * The orchestrator home of a project (`/api/projects/:id/orchestrator`).
 * Every route requires a login session; another user's project is "not
 * found".
 */
@Controller('api/projects')
export class OrchestratorController {
  constructor(
    @Inject(OrchestratorService) private readonly orchestrator: OrchestratorService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Reads the project's orchestrator session and the suggestions. Starts no
   * sandbox.
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @returns The `OrchestratorHome`; `session` is null when there is none.
   */
  @Get(':id/orchestrator')
  home(@CurrentUser() user: Me, @Param('id') id: string): Promise<OrchestratorHome> {
    return this.orchestrator.home(user, parseInput(IdSchema, id));
  }

  /**
   * Starts the project's current orchestrator conversation, creating it if needed.
   * Returns 201 for a new conversation and 200 otherwise.
   *
   * @remarks
   * Writes the response itself: the status depends on the outcome, and Nest
   * applies a route's fixed status after the handler returns.
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param body - `EnsureOrchestratorRequest`: driver, model, effort, approvalMode, agentOptions.
   * @param request - HTTP request for audit attribution.
   * @param response - Express response.
   */
  @Post(':id/orchestrator')
  async ensure(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    const input = parseInput(EnsureOrchestratorRequestSchema, body);
    const projectId = parseInput(IdSchema, id);
    const { home, created } = await this.audit.audited(
      {
        action: 'orchestrator.ensure',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin: this.audit.origin(request),
      },
      () =>
        this.orchestrator.ensure(
          user,
          projectId,
          chosenAgentFields(body, input),
          input.sessionId,
          input.agentOptions,
        ),
      (result) => ({ metadata: { created: result.created, sessionId: result.home.session?.id } }),
    );
    response.status(created ? 201 : 200).json(home);
  }
  /**
   * Reserves the current conversation on first open, with no sandbox.
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param request - HTTP request for audit attribution.
   * @returns The current conversation and suggestions.
   */
  @Post(':id/orchestrator/open')
  @HttpCode(200)
  open(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Req() request: Request,
  ): Promise<OrchestratorHome> {
    const projectId = parseInput(IdSchema, id);
    return this.audit.audited(
      {
        action: 'orchestrator.open',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin: this.audit.origin(request),
      },
      () => this.orchestrator.open(user, projectId),
      (home) => ({ metadata: { sessionId: home.session?.id } }),
    );
  }

  /**
   * Archives the confirmed conversation and returns a fresh one.
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param body - The conversation to clear.
   * @param request - HTTP request for audit attribution.
   * @returns The current conversation and suggestions.
   */
  @Post(':id/orchestrator/clear')
  @HttpCode(200)
  clear(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<OrchestratorHome> {
    const { sessionId } = parseInput(ClearOrchestratorRequestSchema, body);
    const projectId = parseInput(IdSchema, id);
    return this.audit.audited(
      {
        action: 'orchestrator.clear',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin: this.audit.origin(request),
        metadata: { sessionId },
      },
      () => this.orchestrator.clear(user, projectId, sessionId),
      (home) => ({ metadata: { nextSessionId: home.session?.id } }),
    );
  }
  /**
   * Lists the owner's archived conversations for this project.
   * @param user - Authenticated user.
   * @param id - Project id.
   * @returns Archived conversation links.
   */
  @Get(':id/orchestrator/archive')
  archive(@CurrentUser() user: Me, @Param('id') id: string): Promise<OrchestratorArchive> {
    return this.orchestrator.archive(user, parseInput(IdSchema, id));
  }
}
