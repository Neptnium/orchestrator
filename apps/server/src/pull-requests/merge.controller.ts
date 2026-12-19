import { STATUS_CODES } from 'node:http';
import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpException,
  Inject,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import {
  CreateMergeRequestSchema,
  IdSchema,
  type Me,
  MERGE_ERROR_HTTP_STATUS,
  type MergeApiError,
  type MergeOptions,
  MergePullRequestRequestSchema,
  type MergeRequest,
  MergeRequestDecisionSchema,
  type MergeResult,
  RUNNER_AUTH_HTTP_STATUS,
  RunnerMergeInputSchema,
  type RunnerMergeOutcome,
} from '@app/protocol';
import type { Request } from 'express';
import { AuditService } from '../audit/audit.service.js';
import { CurrentUser, Public } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { MergeFailure, MergeService } from './merge.service.js';

/**
 * Runs a merge operation and answers a {@link MergeFailure} with a
 * `MergeApiError` body and the status of its code.
 *
 * @param run - The operation.
 * @returns What it returned.
 * @throws HttpException for a refusal; any other error as it is.
 */
async function answering<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof MergeFailure)) throw error;
    const statusCode = MERGE_ERROR_HTTP_STATUS[error.code];
    const body: MergeApiError = {
      statusCode,
      error: STATUS_CODES[statusCode] ?? 'Merge error',
      message: error.message,
      code: error.code,
    };
    throw new HttpException(body, statusCode);
  }
}

/** Merges session pull requests and decides merge requests, for signed-in people. */
@Controller('api/sessions/:id')
export class MergeController {
  constructor(
    @Inject(MergeService) private readonly merges: MergeService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Says what the merge control offers the caller.
   * @param user - Signed-in reader of the session.
   * @param id - Session id.
   * @returns `MergeOptions`.
   * @throws HttpException with a `MergeApiError` body.
   */
  @Get('pull-request/merge')
  @Header('Cache-Control', 'private, no-store')
  options(@CurrentUser() user: Me, @Param('id') id: string): Promise<MergeOptions> {
    return answering(() => this.merges.options(user, parseInput(IdSchema, id)));
  }

  /**
   * Merges the session's pull request at the head the person saw.
   * @param user - Signed-in person with write access.
   * @param request - HTTP request, for the audit log.
   * @param id - Session id.
   * @param body - `MergePullRequestRequest`.
   * @returns `MergeResult`.
   * @throws HttpException with a `MergeApiError` body.
   */
  @Post('pull-request/merge')
  @HttpCode(200)
  merge(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<MergeResult> {
    const sessionId = parseInput(IdSchema, id);
    const input = parseInput(MergePullRequestRequestSchema, body);
    return answering(() => this.merges.merge(user, sessionId, input, this.audit.origin(request)));
  }

  /**
   * Asks the people who can merge to merge the session's pull request.
   * @param user - Signed-in reader of the session.
   * @param request - HTTP request, for the audit log.
   * @param id - Session id.
   * @param body - `CreateMergeRequest`.
   * @returns The `MergeRequest` card.
   * @throws HttpException with a `MergeApiError` body.
   */
  @Post('merge-requests')
  @HttpCode(200)
  request(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<MergeRequest> {
    const sessionId = parseInput(IdSchema, id);
    const input = parseInput(CreateMergeRequestSchema, body);
    return answering(() => this.merges.request(user, sessionId, input, this.audit.origin(request)));
  }

  /**
   * Approves (merges) or declines a pending merge request.
   * @param user - Signed-in person with write access.
   * @param request - HTTP request, for the audit log.
   * @param id - Session id.
   * @param requestId - Merge request id.
   * @param body - `MergeRequestDecision`.
   * @returns The `MergeRequest` after the decision.
   * @throws HttpException with a `MergeApiError` body.
   */
  @Post('merge-requests/:requestId')
  @HttpCode(200)
  decide(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Param('id') id: string,
    @Param('requestId') requestId: string,
    @Body() body: unknown,
  ): Promise<MergeRequest> {
    const sessionId = parseInput(IdSchema, id);
    const decision = parseInput(MergeRequestDecisionSchema, body);
    return answering(() =>
      this.merges.decide(
        user,
        sessionId,
        parseInput(IdSchema, requestId),
        decision,
        this.audit.origin(request),
      ),
    );
  }
}

/** The runner-token endpoint of the agent's merge command (`orch-merge`). */
@Public()
@Controller('api/runner/sessions/:sessionId/merge')
export class RunnerMergeController {
  constructor(
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(MergeService) private readonly merges: MergeService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Answers the agent's merge command under the project's "Agent merges" setting.
   * @param request - HTTP request with the runner's bearer token.
   * @param sessionId - The agent's session.
   * @param body - `RunnerMergeInput`.
   * @returns `RunnerMergeOutcome`, refusals included.
   * @throws HttpException for invalid runner credentials.
   */
  @Post()
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  async merge(
    @Req() request: Request,
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
  ): Promise<RunnerMergeOutcome> {
    const auth = await this.sandboxes.authorizeRunner(request, 'events');
    if (!auth.ok) {
      throw new HttpException('Invalid runner credentials', RUNNER_AUTH_HTTP_STATUS[auth.code]);
    }
    return this.merges.runnerMerge(
      auth.grant,
      parseInput(IdSchema, sessionId),
      parseInput(RunnerMergeInputSchema, body),
      this.audit.origin(request),
    );
  }
}
