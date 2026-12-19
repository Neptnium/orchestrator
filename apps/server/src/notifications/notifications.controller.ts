import { StreamLimits } from '../streams/stream-limits.service.js';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Post,
  Param,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  IdSchema,
  MarkNotificationsReadRequestSchema,
  type Me,
  type NotificationCounts,
  type NotificationList,
  NotificationListQuerySchema,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { NotificationStream } from './notification-stream.js';
import { NotificationsService } from './notifications.service.js';

/** Owner-scoped REST and SSE endpoints for the notification centre. */
@Controller('api/notifications')
export class NotificationsController {
  constructor(
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(NotificationStream) private readonly stream: NotificationStream,
    @Inject(StreamLimits) private readonly limits: StreamLimits,
  ) {}

  /**
   * Returns a page of the caller's notifications and both counts.
   * @param user - Authenticated user.
   * @param query - Raw pagination query.
   * @returns Notification page and counts.
   */
  @Get()
  list(@CurrentUser() user: Me, @Query() query: unknown): Promise<NotificationList> {
    const { limit, before, groupCounts } = parseInput(NotificationListQuerySchema, query);
    return this.notifications.list(user.id, limit, before, groupCounts !== undefined);
  }

  /**
   * Updates read state for notifications the caller owns.
   * @param user - Authenticated user.
   * @param body - Raw read request.
   * @returns Updated counts.
   */
  @Post('read')
  @HttpCode(200)
  read(@CurrentUser() user: Me, @Body() body: unknown): Promise<NotificationCounts> {
    return this.notifications.markRead(
      user.id,
      parseInput(MarkNotificationsReadRequestSchema, body),
    );
  }

  /**
   * Deletes the caller's notification history.
   * @param user - Authenticated user.
   */
  @Delete()
  @BodylessMutation()
  @HttpCode(204)
  async clear(@CurrentUser() user: Me): Promise<void> {
    await this.notifications.clear(user.id);
  }

  /**
   * Clears one session group from the caller's inbox.
   * @param user - Authenticated user.
   * @param sessionId - Session whose notices to clear.
   */
  @Delete('groups/:sessionId')
  @BodylessMutation()
  @HttpCode(204)
  async clearGroup(@CurrentUser() user: Me, @Param('sessionId') sessionId: string): Promise<void> {
    await this.notifications.clear(user.id, parseInput(IdSchema, sessionId));
  }

  /**
   * Opens a live stream for the caller's notification history.
   * @param user - Authenticated user.
   * @param request - HTTP request.
   * @param response - Response carrying the stream.
   * @returns Once the first snapshot is written.
   */
  @Get('stream')
  async serve(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    await this.limits.admitSse(request, response, user.id);
    return this.stream.serve(request, response, user.id);
  }
}
