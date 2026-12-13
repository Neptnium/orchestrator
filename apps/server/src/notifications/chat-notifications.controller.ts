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
  Req,
} from '@nestjs/common';
import {
  type ChatNotificationSettings,
  ChatProviderSchema,
  IdSchema,
  type Me,
  SetChatDestinationSchema,
} from '@app/protocol';
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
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
@Controller(['api/notifications/chat', 'api/projects/:id/notifications/chat'])
export class ChatNotificationsController {
  constructor(
    @Inject(ChatDestinationsService) private readonly destinations: ChatDestinationsService,
    @Inject(ChatDeliveryService) private readonly delivery: ChatDeliveryService,
    @Inject(AuditService) private readonly audit: AuditService,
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
    @Param('id') projectId: string | undefined,
  ): Promise<ChatNotificationSettings> {
    return this.destinations.status(user.id, scope(projectId));
  }

  /**
   * Replaces a destination or disables project delivery.
   * @param user - Authenticated user.
   * @param projectId - Optional project scope.
   * @param name - Provider.
   * @param body - Write-only credentials or project opt-out.
   * @param request - HTTP request for audit attribution.
   */
  @Put(':provider')
  @HttpCode(204)
  async set(
    @CurrentUser() user: Me,
    @Param('id') projectId: string | undefined,
    @Param('provider') name: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<void> {
    const parsed = SetChatDestinationSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid chat destination settings');
    const project = scope(projectId);
    const chatProvider = provider(name);
    await this.audit.audited(
      {
        action: 'chat_destination.set',
        actor: userActor(user),
        target: { kind: project === null ? 'user' : 'project', id: project ?? user.id },
        origin: this.audit.origin(request),
        metadata: { provider: chatProvider },
      },
      () => this.destinations.set(user.id, project, chatProvider, parsed.data),
    );
  }

  /**
   * Disconnects a destination or resets a project to its account default.
   * @param user - Authenticated user.
   * @param projectId - Optional project scope.
   * @param name - Provider.
   * @param request - HTTP request for audit attribution.
   */
  @Delete(':provider')
  @HttpCode(204)
  @BodylessMutation()
  async remove(
    @CurrentUser() user: Me,
    @Param('id') projectId: string | undefined,
    @Param('provider') name: string,
    @Req() request: Request,
  ): Promise<void> {
    const project = scope(projectId);
    const chatProvider = provider(name);
    await this.audit.audited(
      {
        action: 'chat_destination.remove',
        actor: userActor(user),
        target: { kind: project === null ? 'user' : 'project', id: project ?? user.id },
        origin: this.audit.origin(request),
        metadata: { provider: chatProvider },
      },
      () => this.destinations.remove(user.id, project, chatProvider),
    );
  }

  /**
   * Sends a sample through the current effective destination.
   * @param user - Authenticated user.
   * @param projectId - Optional project scope.
   * @param name - Provider.
   * @param request - HTTP request for audit attribution.
   */
  @Post(':provider/test')
  @HttpCode(204)
  @BodylessMutation()
  async test(
    @CurrentUser() user: Me,
    @Param('id') projectId: string | undefined,
    @Param('provider') name: string,
    @Req() request: Request,
  ): Promise<void> {
    const project = scope(projectId);
    const chatProvider = provider(name);
    await this.audit.audited(
      {
        action: 'chat_destination.test',
        actor: userActor(user),
        target: { kind: project === null ? 'user' : 'project', id: project ?? user.id },
        origin: this.audit.origin(request),
        metadata: { provider: chatProvider },
      },
      async () => {
        await this.destinations.status(user.id, project);
        await this.delivery.test(user.id, project, chatProvider);
      },
    );
  }
}
