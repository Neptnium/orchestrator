import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  AddAgentAccountRequestSchema,
  AgentAccountPolicySchema,
  AgentAccountSharingSchema,
  type Me,
  RenameAgentAccountSchema,
  SetDefaultAgentAccountRequestSchema,
  StartAgentLoginRequestSchema,
} from '@app/protocol';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { DATABASE, type Db } from '../db/database.js';
import { apiError } from '../common/api-error.js';
import { parseInput } from '../common/validation.js';
import {
  organizationActor,
  requireAction,
  resourceId,
} from '../organizations/organization-access.js';
import type { AgentAccountScope } from './agent-account-access.js';
import { AgentAccountsService } from './agent-accounts.service.js';
import { AgentLoginsService } from './agent-logins.service.js';

/** Account selection, membership grants and organization-owned accounts. */
@Controller('api/organizations/:id/agent-accounts')
export class OrganizationAgentAccountsController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(AgentAccountsService) private readonly accounts: AgentAccountsService,
    @Inject(AgentLoginsService) private readonly logins: AgentLoginsService,
  ) {}

  /**
   * Lists the usable account choices of the signed-in member.
   * @param user - Authenticated caller.
   * @param id - Organization ID from the route.
   * @returns Allowed accounts, with their sources and default flags.
   */
  @Get('options')
  @Header('Cache-Control', 'no-store')
  options(@CurrentUser() user: Me, @Param('id') id: string) {
    return this.accounts.options(this.scope(user, id));
  }

  /**
   * Lists organization accounts for administrators.
   * @param user - Authenticated caller.
   * @param id - Organization ID from the route.
   * @returns Managed organization accounts and the caller’s active sign-ins.
   */
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() user: Me, @Param('id') id: string) {
    return this.accounts.list(user.id, this.scope(user, id), true);
  }

  /**
   * Stores an organization API key or subscription token.
   * @param user - Authenticated caller.
   * @param id - Organization ID from the route.
   * @param input - JSON request body.
   * @returns The new account, with a masked hint.
   * @throws HttpException when the body is invalid.
   */
  @Post()
  @Header('Cache-Control', 'no-store')
  add(@CurrentUser() user: Me, @Param('id') id: string, @Body() input: unknown) {
    const parsed = AddAgentAccountRequestSchema.safeParse(input);
    if (!parsed.success) throw apiError(400, 'Invalid request body');
    return this.accounts.add(user.id, parsed.data, this.scope(user, id), true);
  }

  /**
   * Starts sign-in on an organization account.
   * @param user - Authenticated caller.
   * @param id - Organization ID from the route.
   * @param input - JSON request body.
   * @returns The new sign-in.
   */
  @Post('logins')
  @Header('Cache-Control', 'no-store')
  login(@CurrentUser() user: Me, @Param('id') id: string, @Body() input: unknown) {
    const { agent, accountId, label } = parseInput(StartAgentLoginRequestSchema, input);
    return this.logins.begin(user.id, agent, {
      accountId,
      label,
      organizationOwned: true,
      scope: this.scope(user, id),
    });
  }

  /**
   * Sets the member's default account of an agent.
   * @param user - Authenticated caller.
   * @param id - Organization ID from the route.
   * @param input - JSON request body.
   * @returns The caller’s updated personal account list.
   */
  @Put('default')
  @Header('Cache-Control', 'no-store')
  setDefault(@CurrentUser() user: Me, @Param('id') id: string, @Body() input: unknown) {
    return this.accounts.setDefault(
      user.id,
      parseInput(SetDefaultAgentAccountRequestSchema, input),
      this.scope(user, id),
    );
  }

  /**
   * Reads the organization subscription sharing policy.
   * @param user - Authenticated caller.
   * @param id - Organization ID from the route.
   * @returns The current sharing policy.
   */
  @Get('policy')
  @Header('Cache-Control', 'no-store')
  policy(@CurrentUser() user: Me, @Param('id') id: string) {
    return this.accounts.policy(this.db, this.scope(user, id));
  }

  /**
   * Updates the organization subscription sharing policy.
   * @param user - Authenticated caller.
   * @param id - Organization ID from the route.
   * @param input - JSON request body.
   * @returns The updated sharing policy.
   */
  @Put('policy')
  @Header('Cache-Control', 'no-store')
  setPolicy(@CurrentUser() user: Me, @Param('id') id: string, @Body() input: unknown) {
    return this.accounts.setPolicy(
      this.scope(user, id),
      parseInput(AgentAccountPolicySchema, input),
    );
  }

  /**
   * Renames an owned account in this organization.
   * @param user - Authenticated caller.
   * @param id - Organization ID from the route.
   * @param accountId - Managed account ID from the route.
   * @param owner - Ownership query selector for organization-managed accounts.
   * @param input - JSON request body.
   */
  @Patch(':accountId')
  @Header('Cache-Control', 'no-store')
  @HttpCode(204)
  async rename(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('accountId') accountId: string,
    @Query('owner') owner: unknown,
    @Body() input: unknown,
  ): Promise<void> {
    const scope = this.scope(user, id);
    const organizationOwned = await this.checkOwner(user, scope.organizationId, owner);
    await this.accounts.rename(
      scope,
      resourceId(accountId),
      parseInput(RenameAgentAccountSchema, input).label,
      organizationOwned,
    );
  }

  /**
   * Removes an owned account in this organization.
   * @param user - Authenticated caller.
   * @param id - Organization ID from the route.
   * @param accountId - Managed account ID from the route.
   * @param owner - Ownership query selector for organization-managed accounts.
   */
  @Delete(':accountId')
  @Header('Cache-Control', 'no-store')
  @BodylessMutation()
  @HttpCode(204)
  async remove(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('accountId') accountId: string,
    @Query('owner') owner: unknown,
  ): Promise<void> {
    const scope = this.scope(user, id);
    const organizationOwned = await this.checkOwner(user, scope.organizationId, owner);
    await this.accounts.remove(user.id, resourceId(accountId), scope, organizationOwned);
  }

  /**
   * Lists grant recipients of an owned account.
   * @param user - Authenticated caller.
   * @param id - Organization ID from the route.
   * @param accountId - Managed account ID from the route.
   * @param owner - Ownership query selector for organization-managed accounts.
   * @returns Current member IDs and all-members access.
   */
  @Get(':accountId/sharing')
  @Header('Cache-Control', 'no-store')
  async sharing(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('accountId') accountId: string,
    @Query('owner') owner: unknown,
  ) {
    const scope = this.scope(user, id);
    const organizationOwned = await this.checkOwner(user, scope.organizationId, owner);
    return this.accounts.sharing(scope, resourceId(accountId), organizationOwned);
  }

  /**
   * Grants and revokes member access to an owned account.
   * @param user - Authenticated caller.
   * @param id - Organization ID from the route.
   * @param accountId - Managed account ID from the route.
   * @param owner - Ownership query selector for organization-managed accounts.
   * @param input - JSON request body.
   * @returns Updated member IDs and all-members access.
   */
  @Put(':accountId/sharing')
  @Header('Cache-Control', 'no-store')
  async setSharing(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('accountId') accountId: string,
    @Query('owner') owner: unknown,
    @Body() input: unknown,
  ) {
    const scope = this.scope(user, id);
    const organizationOwned = await this.checkOwner(user, scope.organizationId, owner);
    return this.accounts.setSharing(
      scope,
      resourceId(accountId),
      parseInput(AgentAccountSharingSchema, input),
      organizationOwned,
    );
  }

  /**
   * Totals usage per member for an owned account.
   * @param user - Authenticated caller.
   * @param id - Organization ID from the route.
   * @param accountId - Managed account ID from the route.
   * @param owner - Ownership query selector for organization-managed accounts.
   * @returns Usage totals by member.
   */
  @Get(':accountId/usage')
  @Header('Cache-Control', 'no-store')
  async usage(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('accountId') accountId: string,
    @Query('owner') owner: unknown,
  ) {
    const scope = this.scope(user, id);
    const organizationOwned = await this.checkOwner(user, scope.organizationId, owner);
    return this.accounts.usage(scope, resourceId(accountId), organizationOwned);
  }

  private scope(user: Me, id: string): AgentAccountScope & { organizationId: string } {
    return { userId: user.id, organizationId: resourceId(id) };
  }

  private async checkOwner(user: Me, id: string, owner: unknown): Promise<boolean> {
    if (owner !== 'organization') return false;
    requireAction(await organizationActor(this.db, id, user), 'agent_accounts.manage');
    return true;
  }
}
