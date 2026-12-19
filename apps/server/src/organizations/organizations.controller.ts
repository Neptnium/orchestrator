import { Body, Controller, Delete, Get, Inject, Param, Patch, Put, Req } from '@nestjs/common';
import {
  IdSchema,
  OrganizationAgentInstructionsSchema,
  UpdateMemberRequestSchema,
  UpdateOrganizationRequestSchema,
  type DirectoryStatus,
  type Me,
  type MemberDetail,
  type OrganizationAgentInstructions,
  type OrganizationList,
  type OrganizationMember,
  type OrganizationMemberList,
  type OrganizationSummary,
  type RemoveMemberResult,
} from '@app/protocol';
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { OrganizationsService } from './organizations.service.js';

/** Organization and membership management. */
@Controller('api')
export class OrganizationsController {
  constructor(
    @Inject(OrganizationsService) private readonly organizations: OrganizationsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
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
   * Reads the organization Markdown for an administrative editor.
   * @param user - Authenticated caller.
   * @param id - Organization id.
   * @returns The saved instructions.
   */
  @Get('organizations/:id/agent-instructions')
  agentInstructions(
    @CurrentUser() user: Me,
    @Param('id') id: string,
  ): Promise<OrganizationAgentInstructions> {
    return this.organizations.agentInstructions(user, parseInput(IdSchema, id));
  }

  /**
   * Saves the organization Markdown to use when sessions first start.
   * @param user - Authenticated editor.
   * @param id - Organization id.
   * @param body - Replacement Markdown.
   * @param request - HTTP request for audit attribution.
   * @returns The saved instructions.
   */
  @Put('organizations/:id/agent-instructions')
  updateAgentInstructions(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<OrganizationAgentInstructions> {
    const organizationId = parseInput(IdSchema, id);
    const input = parseInput(OrganizationAgentInstructionsSchema, body);
    return this.audit.audited(
      {
        action: 'organization.update',
        actor: userActor(user),
        target: { kind: 'organization', id: organizationId },
        origin: this.audit.origin(request),
        organizationId,
        metadata: { fields: ['agentInstructions'] },
      },
      () => this.organizations.updateAgentInstructions(user, organizationId, input),
    );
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
   * Reads one member for administrators: projects, sessions, agent accounts
   * and recent activity.
   *
   * @param user - Authenticated caller.
   * @param id - Organization id.
   * @param userId - Member account id.
   * @returns The member detail.
   */
  @Get('organizations/:id/members/:userId')
  member(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('userId') userId: string,
  ): Promise<MemberDetail> {
    return this.organizations.member(user, id, userId);
  }

  /**
   * Removes a member from the organization (deactivates the account).
   *
   * @param user - Authenticated caller.
   * @param id - Organization id.
   * @param userId - Member account id.
   * @param request - HTTP request for audit attribution.
   * @returns What the removal did.
   */
  @Delete('organizations/:id/members/:userId')
  @BodylessMutation()
  removeMember(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('userId') userId: string,
    @Req() request: Request,
  ): Promise<RemoveMemberResult> {
    return this.audit.audited(
      {
        action: 'organization.member_remove',
        actor: userActor(user),
        target: { kind: 'user', id: IdSchema.safeParse(userId).data ?? null },
        origin: this.audit.origin(request),
        organizationId: IdSchema.safeParse(id).data ?? null,
      },
      () => this.organizations.removeMember(user, id, userId, this.sessions),
    );
  }

  /**
   * Reads whether single sign-on and SCIM are set up, and the last directory write.
   *
   * @param id - Organization id.
   * @returns The directory status.
   */
  @Get('organizations/:id/directory-status')
  directory(@Param('id') id: string): Promise<DirectoryStatus> {
    return this.organizations.directory(id);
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
}
