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
} from '@nestjs/common';
import { CreatePersonalTokenSchema, IdSchema, type Me } from '@app/protocol';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { PersonalTokensService } from './personal-tokens.service.js';

/** Cookie-authenticated token management for the signed-in user. */
@Controller('api/auth/tokens')
export class PersonalTokensController {
  constructor(@Inject(PersonalTokensService) private readonly tokens: PersonalTokensService) {}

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
   * @returns Token metadata and plaintext.
   */
  @Post()
  @Header('Cache-Control', 'no-store')
  create(@CurrentUser() user: Me, @Body() body: unknown) {
    return this.tokens.create(user, parseInput(CreatePersonalTokenSchema, body));
  }

  /**
   * Revokes one of the caller's tokens.
   * @param user - Token owner.
   * @param id - Token id.
   */
  @Delete(':id')
  @BodylessMutation()
  @HttpCode(204)
  async revoke(@CurrentUser() user: Me, @Param('id') id: string): Promise<void> {
    await this.tokens.revoke(user, parseInput(IdSchema, id));
  }
}
