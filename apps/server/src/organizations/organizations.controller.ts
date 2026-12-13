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
} from '@nestjs/common';
import {
  CreateOrganizationRequestSchema,
  UpdateMemberRequestSchema,
  UpdateOrganizationRequestSchema,
  type Me,
  type OrganizationList,
  type OrganizationMember,
  type OrganizationMemberList,
  type OrganizationSummary,
} from '@app/protocol';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { OrganizationsService } from './organizations.service.js';

/** Organization and membership management. */
@Controller('api')
export class OrganizationsController {
  constructor(@Inject(OrganizationsService) private readonly organizations: OrganizationsService) {}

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
   * @returns The created organization.
   */
  @Post('organizations')
  create(@CurrentUser() user: Me, @Body() body: unknown): Promise<OrganizationSummary> {
    return this.organizations.create(user, parseInput(CreateOrganizationRequestSchema, body));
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
   * @returns The updated organization summary.
   */
  @Patch('organizations/:id')
  update(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<OrganizationSummary> {
    return this.organizations.update(user, id, parseInput(UpdateOrganizationRequestSchema, body));
  }

  /**
   * Deletes an organization that has no projects.
   *
   * @param user - Authenticated caller.
   * @param id - Organization id.
   * @returns A promise that resolves after deletion.
   */
  @Delete('organizations/:id')
  @BodylessMutation()
  @HttpCode(204)
  delete(@CurrentUser() user: Me, @Param('id') id: string): Promise<void> {
    return this.organizations.delete(user, id);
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
   * @returns The updated membership.
   */
  @Patch('organizations/:id/members/:userId')
  changeRole(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('userId') userId: string,
    @Body() body: unknown,
  ): Promise<OrganizationMember> {
    return this.organizations.changeRole(
      user,
      id,
      userId,
      parseInput(UpdateMemberRequestSchema, body).role,
    );
  }

  /**
   * Removes a member.
   *
   * @param user - Authenticated caller.
   * @param id - Organization id.
   * @param userId - Member account id.
   * @returns A promise that resolves after removal.
   */
  @Delete('organizations/:id/members/:userId')
  @BodylessMutation()
  @HttpCode(204)
  remove(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('userId') userId: string,
  ): Promise<void> {
    return this.organizations.remove(user, id, userId);
  }

  /**
   * Removes the caller's own membership.
   *
   * @param user - Authenticated caller.
   * @param id - Organization id.
   * @returns A promise that resolves after departure.
   */
  @Post('organizations/:id/leave')
  @BodylessMutation()
  @HttpCode(204)
  leave(@CurrentUser() user: Me, @Param('id') id: string): Promise<void> {
    return this.organizations.remove(user, id, user.id, true);
  }
}
