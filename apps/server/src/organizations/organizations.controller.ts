import { Body, Controller, Get, Inject, Param, Patch, Req } from '@nestjs/common';
import {
  IdSchema,
  UpdateMemberRequestSchema,
  UpdateOrganizationRequestSchema,
  type Me,
  type OrganizationList,
  type OrganizationMember,
  type OrganizationMemberList,
  type OrganizationSummary,
} from '@app/protocol';
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { DataDeletion } from '../data-lifecycle/data-deletion.js';
import { resourceId } from './organization-access.js';
import { OrganizationsService } from './organizations.service.js';

/** Organization and membership management. */
@Controller('api')
export class OrganizationsController {
  constructor(
    @Inject(OrganizationsService) private readonly organizations: OrganizationsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(DataDeletion) private readonly deletion: DataDeletion,
  ) {}

  /**
   * Discovers the deployment organization.
   *
   * @param user - Authenticated caller.
   * @returns A list containing the deployment organization.
   */
  @Get('organizations')
  list(@CurrentUser() user: Me): Promise<OrganizationList> {
    return this.organizations.list(user);
  }

  /**
   * Reads the organization and the caller's role.
   *
   * @param user - Authenticated caller.
   * @param id - Organization id.
   * @returns The organization summary.
   */
  @Get('organizations/:id')
  get(@CurrentUser() user: Me, @Param('id') id: string): Promise<OrganizationSummary> {
    return this.organizations.get(user, id);
  }

  /**
   * Renames the organization.
   *
   * @param user - Authenticated caller.
   * @param id - Organization id.
   * @param body - Request body.
   * @param request - HTTP request for audit attribution.
   * @returns The updated organization summary.
   */
  @Patch('organizations/:id')
  update(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<OrganizationSummary> {
    const input = parseInput(UpdateOrganizationRequestSchema, body);
    return this.audit.audited(
      {
        action: 'organization.update',
        actor: userActor(user),
        target: { kind: 'organization', id },
        origin: this.audit.origin(request),
        organizationId: IdSchema.safeParse(id).data ?? null,
        metadata: { fields: Object.keys(input) },
      },
      () => this.organizations.update(user, id, input),
    );
  }

  /**
