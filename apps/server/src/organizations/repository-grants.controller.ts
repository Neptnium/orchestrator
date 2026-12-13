import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';
import {
  CreateRepositoryGrantRequestSchema,
  type Me,
  type RepositoryGrant,
  type RepositoryGrantList,
} from '@app/protocol';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { RepositoryGrantsService } from './repository-grants.service.js';

/** Lists organization grants and exposes their instance-admin management routes. */
@Controller('api')
export class RepositoryGrantsController {
  constructor(@Inject(RepositoryGrantsService) private readonly grants: RepositoryGrantsService) {}

  /**
   * Lists grants visible to an organization administrator.
   *
   * @param id - Organization id.
   * @returns The organization’s grants.
   */
  @Get('organizations/:id/repository-grants')
  list(@Param('id') id: string): Promise<RepositoryGrantList> {
    return this.grants.list(id);
  }

  /**
   * Grants use of a connection for a repository pattern.
   *
   * @param user - Authenticated caller.
   * @param body - Request body.
   * @returns The newly issued grant.
   */
  @Post('instance/repository-grants')
  create(@CurrentUser() user: Me, @Body() body: unknown): Promise<RepositoryGrant> {
    return this.grants.create(user, parseInput(CreateRepositoryGrantRequestSchema, body));
  }

  /**
   * Revokes a grant and queues cleanup of its uncovered credentials.
   *
   * @param id - Grant id.
   * @returns A promise that resolves after revocation.
   */
  @Delete('instance/repository-grants/:id')
  @BodylessMutation()
  @HttpCode(204)
  delete(@Param('id') id: string): Promise<void> {
    return this.grants.delete(id);
  }
}
