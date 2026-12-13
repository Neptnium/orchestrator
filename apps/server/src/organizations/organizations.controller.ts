import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import {
  CreateOrganizationRequestSchema,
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
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { OrganizationsService } from './organizations.service.js';

/** Organization and membership management. */
@Controller('api')
export class OrganizationsController {
  constructor(
    @Inject(OrganizationsService) private readonly organizations: OrganizationsService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Lists the caller's memberships.
   *
   * @param user - Authenticated caller.
   * @returns Organization summaries.
   */
  @Get('organizations')
  list(@CurrentUser() user: Me): Promise<OrganizationList> {
    return this.organizations.list(user, false);
  }

  /**
   * Lists all organizations for the instance administrator.
   *
   * @param user - Authenticated caller.
   * @returns Organization summaries.
   */
  @Get('instance/organizations')
  listAll(@CurrentUser() user: Me): Promise<OrganizationList> {
    return this.organizations.list(user, true);
  }

  /**
   * Creates an organization owned by the instance administrator who requests it.
   *
   * @param user - Authenticated caller.
   * @param body - Request body.
   * @param request - HTTP request for audit attribution.
   * @returns The created organization.
   */
  @Post('organizations')
  create(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<OrganizationSummary> {
    const input = parseInput(CreateOrganizationRequestSchema, body);
    return this.audit.audited(
      {
        action: 'organization.create',
        actor: userActor(user),
        target: { kind: 'organization', id: null },
        origin: this.audit.origin(request),
      },
      () => this.organizations.create(user, input),
      (org) => ({ target: { kind: 'organization', id: org.id }, organizationId: org.id }),
    );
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
   * Renames an organization or changes its slug.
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
        target: { kind: 'organization', id: id },
        origin: this.audit.origin(request),
        organizationId: IdSchema.safeParse(id).data ?? null,
        metadata: { fields: Object.keys(input) },
      },
      () => this.organizations.update(user, id, input),
    );
  }

  /**
   * Deletes an organization that has no projects.
   *
   * @param user - Authenticated caller.
   * @param id - Organization id.
   * @param request - HTTP request for audit attribution.
   * @returns A promise that resolves after deletion.
   */
  @Delete('organizations/:id')
  @BodylessMutation()
  @HttpCode(204)
  delete(@CurrentUser() user: Me, @Param('id') id: string, @Req() request: Request): Promise<void> {
    return this.audit.audited(
      {
        action: 'organization.delete',
        actor: userActor(user),
        target: { kind: 'organization', id: id },
        origin: this.audit.origin(request),
        organizationId: IdSchema.safeParse(id).data ?? null,
      },
      () => this.organizations.delete(user, id),
    );
  }

  /**
   * Lists the organization's members.
   *
   * @param id - Organization id.
   * @returns The organization’s members.
   */
  @Get('organizations/:id/members')
  members(@Param('id') id: string): Promise<OrganizationMemberList> {
    return this.organizations.members(id);
  }

  /**
   * Changes a member's role.
   *
   * @param user - Authenticated caller.
   * @param id - Organization id.
   * @param userId - Member account id.
   * @param body - Request body.
   * @param request - HTTP request for audit attribution.
   * @returns The updated membership.
   */
  @Patch('organizations/:id/members/:userId')
  changeRole(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('userId') userId: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<OrganizationMember> {
    const { role } = parseInput(UpdateMemberRequestSchema, body);
    return this.audit.audited(
      {
        action: 'organization.member_role_update',
        actor: userActor(user),
        target: { kind: 'user', id: IdSchema.safeParse(userId).data ?? null },
        origin: this.audit.origin(request),
        organizationId: IdSchema.safeParse(id).data ?? null,
        metadata: { role },
      },
      () => this.organizations.changeRole(user, id, userId, role),
    );
  }

  /**
   * Removes a member.
   *
   * @param user - Authenticated caller.
   * @param id - Organization id.
   * @param userId - Member account id.
   * @param request - HTTP request for audit attribution.
   * @returns A promise that resolves after removal.
   */
  @Delete('organizations/:id/members/:userId')
  @BodylessMutation()
  @HttpCode(204)
  remove(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('userId') userId: string,
    @Req() request: Request,
  ): Promise<void> {
    return this.audit.audited(
      {
        action: 'organization.member_remove',
        actor: userActor(user),
        target: { kind: 'user', id: IdSchema.safeParse(userId).data ?? null },
        origin: this.audit.origin(request),
        organizationId: IdSchema.safeParse(id).data ?? null,
      },
      () => this.organizations.remove(user, id, userId),
    );
  }

  /**
   * Removes the caller's own membership.
   *
   * @param user - Authenticated caller.
   * @param id - Organization id.
   * @param request - HTTP request for audit attribution.
   * @returns A promise that resolves after departure.
   */
  @Post('organizations/:id/leave')
  @BodylessMutation()
  @HttpCode(204)
  leave(@CurrentUser() user: Me, @Param('id') id: string, @Req() request: Request): Promise<void> {
    return this.audit.audited(
      {
        action: 'organization.member_remove',
        actor: userActor(user),
        target: { kind: 'user', id: user.id },
        origin: this.audit.origin(request),
        organizationId: IdSchema.safeParse(id).data ?? null,
      },
      () => this.organizations.remove(user, id, user.id, true),
    );
  }
}
