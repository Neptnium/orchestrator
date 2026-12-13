import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
} from '@nestjs/common';
import {
  type ChatNotificationSettings,
  ChatProviderSchema,
  IdSchema,
  type Me,
  SetChatDestinationSchema,
} from '@app/protocol';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { ChatDeliveryService } from './chat-delivery.service.js';
import { ChatDestinationsService } from './chat-destinations.service.js';

function scope(projectId: string | undefined): string | null {
  if (projectId === undefined) return null;
  const parsed = IdSchema.safeParse(projectId);
  if (!parsed.success) throw new BadRequestException('Invalid project ID');
  return parsed.data;
}

function provider(value: string) {
  const parsed = ChatProviderSchema.safeParse(value);
  if (!parsed.success) throw new BadRequestException('Unknown chat provider');
  return parsed.data;
}

/** Owner-scoped APIs for Slack and Teams notification settings. */
@Controller(['api/notifications/chat', 'api/projects/:projectId/notifications/chat'])
export class ChatNotificationsController {
  constructor(
    @Inject(ChatDestinationsService) private readonly destinations: ChatDestinationsService,
    @Inject(ChatDeliveryService) private readonly delivery: ChatDeliveryService,
  ) {}

  /**
   * Returns settings status for the current account or owned project.
   * @param user - Authenticated user.
   * @param projectId - Optional project scope.
   * @returns Safe settings status.
   */
  @Get()
  @HttpCode(200)
  status(
    @CurrentUser() user: Me,
    @Param('projectId') projectId: string | undefined,
  ): Promise<ChatNotificationSettings> {
    return this.destinations.status(user.id, scope(projectId));
  }

  /**
   * Replaces a destination or disables project delivery.
   * @param user - Authenticated user.
   * @param projectId - Optional project scope.
   * @param name - Provider.
   * @param body - Write-only credentials or project opt-out.
   */
  @Put(':provider')
  @HttpCode(204)
  async set(
    @CurrentUser() user: Me,
    @Param('projectId') projectId: string | undefined,
    @Param('provider') name: string,
    @Body() body: unknown,
  ): Promise<void> {
    const parsed = SetChatDestinationSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid chat destination settings');
    await this.destinations.set(user.id, scope(projectId), provider(name), parsed.data);
  }

  /**
   * Disconnects a destination or resets a project to its account default.
   * @param user - Authenticated user.
   * @param projectId - Optional project scope.
   * @param name - Provider.
   */
  @Delete(':provider')
  @HttpCode(204)
  @BodylessMutation()
  async remove(
    @CurrentUser() user: Me,
    @Param('projectId') projectId: string | undefined,
    @Param('provider') name: string,
  ): Promise<void> {
    await this.destinations.remove(user.id, scope(projectId), provider(name));
  }

  /**
   * Sends a sample through the current effective destination.
   * @param user - Authenticated user.
   * @param projectId - Optional project scope.
   * @param name - Provider.
   */
  @Post(':provider/test')
  @HttpCode(204)
  @BodylessMutation()
  async test(
    @CurrentUser() user: Me,
    @Param('projectId') projectId: string | undefined,
    @Param('provider') name: string,
  ): Promise<void> {
    const target = scope(projectId);
    await this.destinations.status(user.id, target);
    await this.delivery.test(user.id, target, provider(name));
  }
}
