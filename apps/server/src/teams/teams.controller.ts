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
  Put,
  Query,
  Req,
} from '@nestjs/common';
import {
  type Me,
  ShareWithTeamSchema,
  TeamNameInputSchema,
  TeamRemovalSchema,
  type TeamResource,
} from '@app/protocol';
import type { Request } from 'express';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { resourceId } from '../organizations/organization-access.js';
import { TeamsService } from './teams.service.js';

function resource(request: Request, id: string): TeamResource {
  return {
    kind: request.path.startsWith('/api/projects/') ? 'project' : 'session',
    resourceId: resourceId(id),
  };
}

/** Team directory and resource sharing routes. */
@Controller('api')
export class TeamsController {
  constructor(
    @Inject(TeamsService) private readonly teams: TeamsService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Lists the teams visible to an organization member.
   * @param user - Authenticated account.
   * @param id - Organization id.
   * @returns The organization team directory visible to this account.
   */
  @Get('organizations/:id/teams')
  list(@CurrentUser() user: Me, @Param('id') id: string) {
    return this.teams.list(user, resourceId(id));
  }

  /**
   * Creates a named team.
   * @param user - Authenticated account.
   * @param id - Organization id.
   * @param body - Team name.
   * @param request - HTTP request for audit attribution.
   * @returns The new team identity.
   */
  @Post('organizations/:id/teams')
  create(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ) {
    const { name } = parseInput(TeamNameInputSchema, body);
    return this.teams.change(
      user,
      resourceId(id),
      null,
      { kind: 'create', name },
      this.audit.origin(request),
    );
  }

  /**
   * Renames a team.
   * @param user - Authenticated account.
   * @param id - Organization id.
   * @param teamId - Team id.
   * @param body - Team name.
   * @param request - HTTP request for audit attribution.
   * @returns The updated team identity.
   */
  @Patch('organizations/:id/teams/:teamId')
  rename(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('teamId') teamId: string,
    @Body() body: unknown,
    @Req() request: Request,
  ) {
    const { name } = parseInput(TeamNameInputSchema, body);
    return this.teams.change(
      user,
      resourceId(id),
      resourceId(teamId),
      { kind: 'rename', name },
      this.audit.origin(request),
    );
  }

  /**
   * Deletes a team and its memberships and grants.
   * @param user - Authenticated account.
   * @param id - Organization id.
   * @param teamId - Team id.
   * @param request - HTTP request for audit attribution.
   */
  @Delete('organizations/:id/teams/:teamId')
  @BodylessMutation()
  @HttpCode(204)
  async delete(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('teamId') teamId: string,
    @Req() request: Request,
  ) {
    await this.teams.change(
      user,
      resourceId(id),
      resourceId(teamId),
      { kind: 'remove', change: { change: 'team' } },
      this.audit.origin(request),
    );
  }

  /**
   * Adds an organization member to a team.
   * @param user - Authenticated account.
   * @param id - Organization id.
   * @param teamId - Team id.
   * @param userId - Account to add.
   * @param request - HTTP request for audit attribution.
   */
  @Put('organizations/:id/teams/:teamId/members/:userId')
  @BodylessMutation()
  @HttpCode(204)
  async addMember(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('teamId') teamId: string,
    @Param('userId') userId: string,
    @Req() request: Request,
  ) {
    await this.teams.change(
      user,
      resourceId(id),
      resourceId(teamId),
      { kind: 'addMember', userId: resourceId(userId) },
      this.audit.origin(request),
    );
  }

  /**
   * Removes an organization member from a team.
   * @param user - Authenticated account.
   * @param id - Organization id.
   * @param teamId - Team id.
   * @param userId - Account to remove.
   * @param request - HTTP request for audit attribution.
   */
  @Delete('organizations/:id/teams/:teamId/members/:userId')
  @BodylessMutation()
  @HttpCode(204)
  async removeMember(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('teamId') teamId: string,
    @Param('userId') userId: string,
    @Req() request: Request,
  ) {
    await this.teams.change(
      user,
      resourceId(id),
      resourceId(teamId),
      { kind: 'remove', change: { change: 'member', userId: resourceId(userId) } },
      this.audit.origin(request),
    );
  }

  /**
   * Previews a team, member or grant removal for an organization administrator.
   * @param user - Authenticated account.
   * @param id - Organization id.
   * @param teamId - Team id.
   * @param query - Proposed removal.
   * @returns Effective access changes.
   */
  @Get('organizations/:id/teams/:teamId/impact')
  impact(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('teamId') teamId: string,
    @Query() query: unknown,
  ) {
    return this.teams.preview(
      user,
      resourceId(id),
      resourceId(teamId),
      parseInput(TeamRemovalSchema, query),
    );
  }

  /**
   * Lists team grants and eligible teams for this resource.
   * @param user - Authenticated account.
   * @param id - Resource id.
   * @param request - Request identifying the resource kind.
   * @returns The sharing snapshot.
   */
  @Get(['projects/:id/teams', 'sessions/:id/teams'])
  sharing(@CurrentUser() user: Me, @Param('id') id: string, @Req() request: Request) {
    return this.teams.sharing(user, resource(request, id));
  }

  /**
   * Shares the resource with a team.
   * @param user - Authenticated account.
   * @param id - Resource id.
   * @param body - Team and session permission, when applicable.
   * @param request - Request identifying the resource kind and audit origin.
   */
  @Put(['projects/:id/teams', 'sessions/:id/teams'])
  @HttpCode(204)
  async share(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ) {
    const { teamId, access } = parseInput(ShareWithTeamSchema, body);
    await this.teams.share(user, resource(request, id), teamId, access, this.audit.origin(request));
  }

  /**
   * Previews the impact of removing one grant.
   * @param user - Authenticated account.
   * @param id - Resource id.
   * @param teamId - Team id.
   * @param request - Request identifying the resource kind.
   * @returns Effective access changes.
   */
  @Get(['projects/:id/teams/:teamId/impact', 'sessions/:id/teams/:teamId/impact'])
  grantImpact(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('teamId') teamId: string,
    @Req() request: Request,
  ) {
    const scope = resource(request, id);
    return this.teams.preview(user, scope, resourceId(teamId), { ...scope, change: 'grant' });
  }

  /**
   * Removes this resource's grant to a team.
   * @param user - Authenticated account.
   * @param id - Resource id.
   * @param teamId - Team id.
   * @param request - Request identifying the resource kind and audit origin.
   */
  @Delete(['projects/:id/teams/:teamId', 'sessions/:id/teams/:teamId'])
  @BodylessMutation()
  @HttpCode(204)
  async removeGrant(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('teamId') teamId: string,
    @Req() request: Request,
  ) {
    const scope = resource(request, id);
    await this.teams.change(
      user,
      scope,
      resourceId(teamId),
      { kind: 'remove', change: { ...scope, change: 'grant' } },
      this.audit.origin(request),
    );
  }
}
