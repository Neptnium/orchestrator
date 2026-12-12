import { Body, Controller, Get, Inject, Param, Post, Res } from '@nestjs/common';
import {
  EnsureOrchestratorRequestSchema,
  IdSchema,
  type Me,
  type OrchestratorHome,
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
   * Returns the project's orchestrator session, creating it when there is
   * none: 201 when created, 200 when it existed.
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
    const choseApprovalMode =
      body !== null && typeof body === 'object' && Object.hasOwn(body, 'approvalMode');
    const { home, created } = await this.orchestrator.ensure(
      user,
      parseInput(IdSchema, id),
      request,
      choseApprovalMode,
    );
    response.status(created ? 201 : 200).json(home);
  }
}
