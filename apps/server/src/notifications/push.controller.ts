import { Body, Controller, Get, Header, HttpCode, Inject, Post, Req } from '@nestjs/common';
import {
  type Me,
  type PushSubscriptionInfo,
  PushSubscriptionRequestSchema,
  PushUnsubscribeRequestSchema,
  type WebPushPublicKey,
} from '@app/protocol';
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { SESSION_COOKIE } from '../auth/auth.service.js';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { PushService } from './push.service.js';

/** Web Push setup for signed-in browsers. */
@Controller('api/push')
export class PushController {
  constructor(
    @Inject(PushService) private readonly push: PushService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Returns the installation's public key, or null when push is disabled.
   * @returns Public key response.
   */
  @Get('public-key')
  @Header('Cache-Control', 'no-store')
  publicKey(): Promise<WebPushPublicKey> {
    return this.push.publicKey();
  }

  /**
   * Registers or refreshes a subscription belonging to the caller.
   * @param user - Authenticated user.
   * @param body - Raw browser subscription.
   * @param request - HTTP request carrying the login cookie.
   * @returns Public subscription metadata.
   */
  @Post('subscriptions')
  subscribe(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<PushSubscriptionInfo> {
    const token = (request.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    const input = parseInput(PushSubscriptionRequestSchema, body);
    return this.audit.audited(
      {
        action: 'push.subscription_set',
        actor: userActor(user),
        target: { kind: 'user', id: user.id },
        origin: this.audit.origin(request),
      },
      () => this.push.subscribe(user.id, token, input),
      (subscription) => ({ metadata: { id: subscription.id } }),
    );
  }

  /**
   * Unsubscribes the caller's browser.
   * @param user - Authenticated user.
   * @param body - Raw unsubscribe request.
   * @param request - HTTP request for audit attribution.
   */
  @Post('unsubscribe')
  @HttpCode(204)
  async unsubscribe(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<void> {
    const { endpoint } = parseInput(PushUnsubscribeRequestSchema, body);
    await this.audit.audited(
      {
        action: 'push.subscription_remove',
        actor: userActor(user),
        target: { kind: 'user', id: user.id },
        origin: this.audit.origin(request),
      },
      () => this.push.unsubscribe(user.id, endpoint),
    );
  }
}
