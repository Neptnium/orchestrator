import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import { CreatePersonalTokenSchema, IdSchema, type Me } from '@app/protocol';
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { PersonalTokensService } from './personal-tokens.service.js';

/** Cookie-authenticated token management for the signed-in user. */
@Controller('api/auth/tokens')
export class PersonalTokensController {
  constructor(
    @Inject(PersonalTokensService) private readonly tokens: PersonalTokensService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Lists the caller's tokens.
   * @param user - Token owner.
   * @returns Safe metadata.
   */
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() user: Me) {
    return this.tokens.list(user);
  }

  /**
   * Issues a token and shows its value once.
   * @param user - Token owner.
   * @param body - Token configuration.
   * @param request - HTTP request for audit attribution.
   * @returns Token metadata and plaintext.
   */
  @Post()
  @Header('Cache-Control', 'no-store')
  create(@CurrentUser() user: Me, @Body() body: unknown, @Req() request: Request) {
    const input = parseInput(CreatePersonalTokenSchema, body);
    return this.audit.audited(
      {
        action: 'personal_token.create',
        actor: userActor(user),
        target: { kind: 'user', id: user.id },
        origin: this.audit.origin(request),
        metadata: { name: input.name, scopes: input.scopes },
      },
      () => this.tokens.create(user, input),
      (created) => ({ metadata: { id: created.id } }),
    );
  }

  /**
   * Revokes one of the caller's tokens.
   * @param user - Token owner.
   * @param id - Token id.
   * @param request - HTTP request for audit attribution.
   */
  @Delete(':id')
  @BodylessMutation()
  @HttpCode(204)
  async revoke(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Req() request: Request,
  ): Promise<void> {
    const tokenId = parseInput(IdSchema, id);
    await this.audit.audited(
      {
        action: 'personal_token.revoke',
        actor: userActor(user),
        target: { kind: 'user', id: user.id },
        origin: this.audit.origin(request),
        metadata: { id: tokenId },
      },
      () => this.tokens.revoke(user, tokenId),
    );
  }
}
