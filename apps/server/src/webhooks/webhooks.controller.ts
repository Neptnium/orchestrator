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
  Res,
} from '@nestjs/common';
import {
  CreateProjectWebhookSchema,
  IdSchema,
  type Me,
  UpdateProjectWebhookSchema,
} from '@app/protocol';
import type { Response } from 'express';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { LoginThrottledException } from '../auth/auth.service.js';
import { parseInput } from '../common/validation.js';
import { WebhooksService } from './webhooks.service.js';

/** Project-owned configuration and delivery history for outgoing webhooks. */
@Controller('api/projects/:id/webhooks')
export class WebhooksController {
  constructor(@Inject(WebhooksService) private readonly hooks: WebhooksService) {}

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
   * @returns Safe settings for the new webhook.
   */
  @Post()
  create(@CurrentUser() user: Me, @Param('id') id: string, @Body() body: unknown) {
    return this.hooks.create(
      user,
      parseInput(IdSchema, id),
      parseInput(CreateProjectWebhookSchema, body),
    );
  }

  /**
   * Updates a webhook.
   * @param user - Project owner.
   * @param id - Project id.
   * @param hookId - Webhook id.
   * @param body - Configuration fields to replace.
   * @returns Updated safe settings.
   */
  @Patch(':hookId')
  update(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('hookId') hookId: string,
    @Body() body: unknown,
  ) {
    return this.hooks.update(
      user,
      parseInput(IdSchema, id),
      parseInput(IdSchema, hookId),
      parseInput(UpdateProjectWebhookSchema, body),
    );
  }

  /**
   * Removes the webhook and cancels its pending deliveries.
   * @param user - Project owner.
   * @param id - Project id.
   * @param hookId - Webhook id.
   */
  @Delete(':hookId')
  @BodylessMutation()
  @HttpCode(204)
  async remove(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('hookId') hookId: string,
  ): Promise<void> {
    await this.hooks.remove(user, parseInput(IdSchema, id), parseInput(IdSchema, hookId));
  }

  /**
   * Enqueues a signed test delivery.
   * @param user - Project owner.
   * @param id - Project id.
   * @param hookId - Webhook id.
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
    @Res({ passthrough: true }) response: Response,
  ) {
    try {
      return await this.hooks.test(user, parseInput(IdSchema, id), parseInput(IdSchema, hookId));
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
