import { Body, Controller, Get, HttpCode, Inject, Param, Post, Res } from '@nestjs/common';
import {
  chosenAgentFields,
  ClearOrchestratorRequestSchema,
  EnsureOrchestratorRequestSchema,
  IdSchema,
  type Me,
  type OrchestratorHome,
  type OrchestratorArchive,
} from '@app/protocol';
import type { Response } from 'express';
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
  constructor(@Inject(OrchestratorService) private readonly orchestrator: OrchestratorService) {}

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
   * @param body - `EnsureOrchestratorRequest`: driver, model, effort, approvalMode.
   * @param response - Express response.
   */
  @Post(':id/orchestrator')
  async ensure(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Res() response: Response,
  ): Promise<void> {
    const request = parseInput(EnsureOrchestratorRequestSchema, body);
    const { home, created } = await this.orchestrator.ensure(
      user,
      parseInput(IdSchema, id),
      chosenAgentFields(body, request),
      request.sessionId,
    );
    response.status(created ? 201 : 200).json(home);
  }
  /**
   * Reserves the current conversation on first open, with no sandbox.
   * @param user - Authenticated user.
   * @param id - Project id.
   * @returns The current conversation and suggestions.
   */
  @Post(':id/orchestrator/open')
  @HttpCode(200)
  open(@CurrentUser() user: Me, @Param('id') id: string): Promise<OrchestratorHome> {
    return this.orchestrator.open(user, parseInput(IdSchema, id));
  }

  /**
   * Archives the confirmed conversation and returns a fresh one.
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param body - The conversation to clear.
   * @returns The current conversation and suggestions.
   */
  @Post(':id/orchestrator/clear')
  @HttpCode(200)
  clear(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<OrchestratorHome> {
    const { sessionId } = parseInput(ClearOrchestratorRequestSchema, body);
    return this.orchestrator.clear(user, parseInput(IdSchema, id), sessionId);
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
