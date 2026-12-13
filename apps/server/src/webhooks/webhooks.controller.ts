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
  Req,
  Res,
} from '@nestjs/common';
import {
  CreateProjectWebhookSchema,
  IdSchema,
  type Me,
  UpdateProjectWebhookSchema,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { LoginThrottledException } from '../auth/auth.service.js';
import { parseInput } from '../common/validation.js';
import { WebhooksService } from './webhooks.service.js';

/** Project-owned configuration and delivery history for outgoing webhooks. */
@Controller('api/projects/:id/webhooks')
export class WebhooksController {
  constructor(
    @Inject(WebhooksService) private readonly hooks: WebhooksService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Lists webhook settings.
   * @param user - Project owner.
   * @param id - Project id.
   * @returns The project's hooks without credentials.
   */
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() user: Me, @Param('id') id: string) {
    return this.hooks.list(user, parseInput(IdSchema, id));
  }

  /**
   * Creates a webhook.
   * @param user - Project owner.
   * @param id - Project id.
   * @param body - Subscription and write-only credentials.
   * @param request - HTTP request for audit attribution.
   * @returns Safe settings for the new webhook.
   */
  @Post()
  create(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ) {
    const projectId = parseInput(IdSchema, id);
    const input = parseInput(CreateProjectWebhookSchema, body);
    return this.audit.audited(
      {
        action: 'webhook.create',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin: this.audit.origin(request),
        metadata: { fields: Object.keys(input) },
      },
      () => this.hooks.create(user, projectId, input),
      (hook) => ({ metadata: { hookId: hook.id } }),
    );
  }

  /**
   * Updates a webhook.
   * @param user - Project owner.
   * @param id - Project id.
   * @param hookId - Webhook id.
   * @param body - Configuration fields to replace.
   * @param request - HTTP request for audit attribution.
   * @returns Updated safe settings.
   */
  @Patch(':hookId')
  update(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('hookId') hookId: string,
    @Body() body: unknown,
    @Req() request: Request,
  ) {
    const projectId = parseInput(IdSchema, id);
    const hook = parseInput(IdSchema, hookId);
    const input = parseInput(UpdateProjectWebhookSchema, body);
    return this.audit.audited(
      {
        action: 'webhook.update',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin: this.audit.origin(request),
        metadata: { hookId: hook, fields: Object.keys(input) },
      },
      () => this.hooks.update(user, projectId, hook, input),
    );
  }

  /**
   * Removes the webhook and cancels its pending deliveries.
   * @param user - Project owner.
   * @param id - Project id.
   * @param hookId - Webhook id.
   * @param request - HTTP request for audit attribution.
   */
  @Delete(':hookId')
  @BodylessMutation()
  @HttpCode(204)
  async remove(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('hookId') hookId: string,
    @Req() request: Request,
  ): Promise<void> {
    const projectId = parseInput(IdSchema, id);
    const hook = parseInput(IdSchema, hookId);
    await this.audit.audited(
      {
        action: 'webhook.remove',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin: this.audit.origin(request),
        metadata: { hookId: hook },
      },
      () => this.hooks.remove(user, projectId, hook),
    );
  }

  /**
   * Enqueues a signed test delivery.
   * @param user - Project owner.
   * @param id - Project id.
   * @param hookId - Webhook id.
   * @param request - HTTP request for audit attribution.
   * @param response - Response for setting the throttle header.
   * @returns An id for the queued delivery.
   */
  @Post(':hookId/test')
  @BodylessMutation()
  @HttpCode(202)
  async test(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('hookId') hookId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const projectId = parseInput(IdSchema, id);
    const hook = parseInput(IdSchema, hookId);
    try {
      return await this.audit.audited(
        {
          action: 'webhook.test',
          actor: userActor(user),
          target: { kind: 'project', id: projectId },
          origin: this.audit.origin(request),
          metadata: { hookId: hook },
        },
        () => this.hooks.test(user, projectId, hook),
      );
    } catch (error) {
      if (error instanceof LoginThrottledException)
        response.setHeader('Retry-After', error.retryAfterSeconds);
      throw error;
    }
  }

  /**
   * Reads the webhook's redacted attempt log.
   * @param user - Project owner.
   * @param id - Project id.
   * @param hookId - Webhook id.
   * @returns Latest delivery attempts.
   */
  @Get(':hookId/deliveries')
  @Header('Cache-Control', 'no-store')
  attempts(@CurrentUser() user: Me, @Param('id') id: string, @Param('hookId') hookId: string) {
    return this.hooks.attempts(user, parseInput(IdSchema, id), parseInput(IdSchema, hookId));
  }
}
