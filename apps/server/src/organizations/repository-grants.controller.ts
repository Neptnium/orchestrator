import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import {
  CreateRepositoryGrantRequestSchema,
  IdSchema,
  type Me,
  type RepositoryGrant,
  type RepositoryGrantList,
} from '@app/protocol';
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { RepositoryGrantsService } from './repository-grants.service.js';

/** Lists organization grants and exposes their instance-admin management routes. */
@Controller('api')
export class RepositoryGrantsController {
  constructor(
    @Inject(RepositoryGrantsService) private readonly grants: RepositoryGrantsService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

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
   * @param request - HTTP request for audit attribution.
   * @returns The newly issued grant.
   */
  @Post('instance/repository-grants')
  create(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<RepositoryGrant> {
    const input = parseInput(CreateRepositoryGrantRequestSchema, body);
    return this.audit.audited(
      {
        action: 'repository_grant.create',
        actor: userActor(user),
        target: { kind: 'repository_grant', id: null },
        origin: this.audit.origin(request),
        organizationId: input.organizationId,
        metadata: { connectionId: input.connectionId },
      },
      () => this.grants.create(user, input),
      (grant) => ({ target: { kind: 'repository_grant', id: grant.id } }),
    );
  }

  /**
   * Revokes a grant and queues cleanup of its uncovered credentials.
   *
   * @param user - Authenticated caller.
   * @param id - Grant id.
   * @param request - HTTP request for audit attribution.
   * @returns A promise that resolves after revocation.
   */
  @Delete('instance/repository-grants/:id')
  @BodylessMutation()
  @HttpCode(204)
  async delete(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Req() request: Request,
  ): Promise<void> {
    await this.audit.audited(
      {
        action: 'repository_grant.revoke',
        actor: userActor(user),
        target: { kind: 'repository_grant', id: IdSchema.safeParse(id).data ?? null },
        origin: this.audit.origin(request),
      },
      () => this.grants.delete(id),
      (organizationId) => ({ organizationId }),
    );
  }
}
