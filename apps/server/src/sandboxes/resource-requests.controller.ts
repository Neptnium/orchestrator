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
  Query,
  Req,
} from '@nestjs/common';
import {
  IdSchema,
  ResourceDecisionSchema,
  ResourceRequestInputSchema,
  RUNNER_AUTH_HTTP_STATUS,
  type Me,
  type ResourceRequest,
  type RunnerResourceStatus,
} from '@app/protocol';
import type { Request } from 'express';
import { AuditService } from '../audit/audit.service.js';
import { CurrentUser, Public } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { ResourceRequestsService } from './resource-requests.service.js';
import { SandboxesService } from './sandboxes.service.js';

/** The runner-token endpoints used by the local resource command. */
@Public()
@Controller('api/runner/sessions/:sessionId/resources')
export class RunnerResourceRequestsController {
  constructor(
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(ResourceRequestsService) private readonly resources: ResourceRequestsService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Reports the limits of an attached session and optionally polls its request.
   * @param request - HTTP request with the runner's bearer token.
   * @param sessionId - Session attached to the sandbox.
   * @param requestId - Request to poll, if any.
   * @returns The limits and selected request.
   */
  @Get()
  @Header('Cache-Control', 'no-store')
  async status(
    @Req() request: Request,
    @Param('sessionId') sessionId: string,
    @Query('requestId') requestId: unknown,
  ): Promise<RunnerResourceStatus> {
    const grant = await this.runner(request);
    return this.resources.status(
      grant,
      parseInput(IdSchema, sessionId),
      requestId === undefined ? undefined : parseInput(IdSchema, requestId),
    );
  }

  /**
   * Submits the runner's desired resource limits.
   * @param request - HTTP request with the runner's bearer token.
   * @param sessionId - Session that requested the change.
   * @param body - Desired limits and request ID.
   * @returns The request receipt and current limits.
   */
  @Post()
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  async submit(
    @Req() request: Request,
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
  ): Promise<RunnerResourceStatus> {
    const grant = await this.runner(request);
    return this.resources.submit(
      grant,
      parseInput(IdSchema, sessionId),
      parseInput(ResourceRequestInputSchema, body),
      this.audit.origin(request),
    );
  }

  private async runner(request: Request) {
    const auth = await this.sandboxes.authorizeRunner(request, 'events');
    if (!auth.ok)
      throw new HttpException('Invalid runner credentials', RUNNER_AUTH_HTTP_STATUS[auth.code]);
    return auth.grant;
  }
}

/** Receives the session owner's decision on a resize request. */
@Controller('api/sessions/:id/resource-requests')
export class ResourceRequestsController {
  constructor(
    @Inject(ResourceRequestsService) private readonly resources: ResourceRequestsService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Decides a pending request.
   * @param user - Signed-in session owner.
   * @param request - HTTP request used for audit context.
   * @param sessionId - Session that requested the change.
   * @param requestId - Request to decide.
   * @param body - Approval or denial.
   * @returns The resulting request state.
   */
  @Post(':requestId')
  @HttpCode(200)
  decide(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Param('id') sessionId: string,
    @Param('requestId') requestId: string,
    @Body() body: unknown,
  ): Promise<ResourceRequest> {
    return this.resources.decide(
      user,
      parseInput(IdSchema, sessionId),
      parseInput(IdSchema, requestId),
      parseInput(ResourceDecisionSchema, body),
      this.audit.origin(request),
    );
  }
}
