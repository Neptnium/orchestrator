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
  Req,
  Res,
} from '@nestjs/common';
import {
  CreateInvitationRequestSchema,
  InvitationTokenRequestSchema,
  type CreatedInvitation,
  type InvitationList,
  type InvitationPreview,
  type Me,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { setSessionCookie } from '../auth/auth.controller.js';
import { BodylessMutation, browserOrigin, CurrentUser, Public } from '../auth/auth.guard.js';
import { AuthService, LoginThrottledException } from '../auth/auth.service.js';
import { clientAddress } from '../common/client-address.js';
import { parseInput } from '../common/validation.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { InvitationsService } from './invitations.service.js';

/** Organization invitation management and token exchange. */
@Controller('api')
export class InvitationsController {
  constructor(
    @Inject(InvitationsService) private readonly invitations: InvitationsService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Lists the organization's recent invitations.
   *
   * @param id - Organization id.
   * @returns Recent invitation summaries.
   */
  @Get('organizations/:id/invitations')
  list(@Param('id') id: string): Promise<InvitationList> {
    return this.invitations.list(id);
  }

  /**
   * Creates an invitation and returns its token once.
   *
   * @param user - Authenticated caller.
   * @param id - Organization id.
   * @param body - Request body.
   * @param request - Express request for the client address or browser origin.
   * @param response - Express response for cookie and cache headers.
   * @returns The new invitation and share link.
   * @throws BadRequestException if the browser origin cannot be determined.
   */
  @Post('organizations/:id/invitations')
  create(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<CreatedInvitation> {
    const origin = browserOrigin(request, this.config.publicOrigin);
    if (origin === null) throw new BadRequestException('Unknown browser origin');
    response.setHeader('Cache-Control', 'no-store');
    return this.invitations.create(
      user,
      id,
      parseInput(CreateInvitationRequestSchema, body),
      origin,
    );
  }

  /**
   * Revokes a pending invitation.
   *
   * @param user - Authenticated caller.
   * @param id - Organization id.
   * @param invitationId - Invitation id.
   * @returns A promise that resolves after revocation.
   */
  @Delete('organizations/:id/invitations/:invitationId')
  @BodylessMutation()
  @HttpCode(204)
  revoke(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('invitationId') invitationId: string,
  ): Promise<void> {
    return this.invitations.revoke(user, id, invitationId);
  }

  /**
   * Previews the invitation carried by the request.
   *
   * @param body - Request body.
   * @param request - Express request for the client address or browser origin.
   * @param response - Express response for cookie and cache headers.
   * @returns The pending invitation preview.
   */
  @Public()
  @Post('invitations/preview')
  @HttpCode(200)
  async preview(
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<InvitationPreview> {
    await this.charge(request, response);
    const { token } = parseInput(InvitationTokenRequestSchema, body);
    return this.invitations.preview(token);
  }

  /**
   * Accepts the invitation as the authenticated account.
   *
   * @param user - Authenticated caller.
   * @param body - Request body.
   * @param request - Express request for the client address or browser origin.
   * @param response - Express response for cookie and cache headers.
   * @returns The account with its new membership.
   */
  @Post('invitations/accept')
  @HttpCode(200)
  async accept(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Me> {
    await this.charge(request, response);
    const { token } = parseInput(InvitationTokenRequestSchema, body);
    return this.invitations.accept(user, token);
  }

  /**
   * Registers and logs in the invited account.
   *
   * @param body - Request body.
   * @param request - Express request for the client address or browser origin.
   * @param response - Express response for cookie and cache headers.
   * @returns The newly registered account.
   */
  @Public()
  @Post('invitations/register')
  @HttpCode(200)
  async register(
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Me> {
    await this.charge(request, response);
    const { token } = parseInput(InvitationTokenRequestSchema, body);
    const result = await this.invitations.register(token, body);
    setSessionCookie(response, result, this.config.cookieSecure);
    return result.user;
  }

  private async charge(request: Request, response: Response): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    try {
      await this.auth.consumeAddressAttempt(clientAddress(request, this.config.trustedProxies));
    } catch (error) {
      if (error instanceof LoginThrottledException)
        response.setHeader('Retry-After', error.retryAfterSeconds);
      throw error;
    }
  }
}
