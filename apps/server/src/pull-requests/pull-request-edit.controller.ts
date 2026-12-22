import {
  Body,
  Controller,
  Header,
  HttpCode,
  HttpException,
  Inject,
  Param,
  Patch,
  Req,
} from '@nestjs/common';
import {
  IdSchema,
  RUNNER_AUTH_HTTP_STATUS,
  RunnerPullRequestEditSchema,
  type RunnerPullRequestEditOutcome,
} from '@app/protocol';
import type { Request } from 'express';
import { AuditService } from '../audit/audit.service.js';
import { Public } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { PullRequestEditService } from './pull-request-edit.service.js';

/**
 * The runner-token endpoint of the agent's edit of its own pull request
 * (`gh pr edit`, `gh pr ready`, `glab mr update` in the sandbox).
 */
@Public()
@Controller('api/runner/sessions/:sessionId/pull-request')
export class RunnerPullRequestEditController {
  constructor(
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(PullRequestEditService) private readonly edits: PullRequestEditService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Changes the session's own pull request: its title, description or
   * draft state.
   * @param request - HTTP request with the runner's bearer token.
   * @param sessionId - The agent's session.
   * @param body - `RunnerPullRequestEdit`.
   * @returns `RunnerPullRequestEditOutcome`, refusals included.
   * @throws HttpException for invalid runner credentials or body.
   */
  @Patch()
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  async edit(
    @Req() request: Request,
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
  ): Promise<RunnerPullRequestEditOutcome> {
    const auth = await this.sandboxes.authorizeRunner(request, 'events');
    if (!auth.ok) {
      throw new HttpException('Invalid runner credentials', RUNNER_AUTH_HTTP_STATUS[auth.code]);
    }
    return this.edits.runnerEdit(
      auth.grant,
      parseInput(IdSchema, sessionId),
      parseInput(RunnerPullRequestEditSchema, body),
      this.audit.origin(request),
    );
  }
}
