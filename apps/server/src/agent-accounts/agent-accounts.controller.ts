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
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  AddAgentAccountRequestSchema,
  type AgentAccount,
  type AgentAccountsList,
  type AgentCatalogRefresh,
  type AgentLogin,
  IdSchema,
  type Me,
  SetDefaultAgentAccountRequestSchema,
  StartAgentLoginRequestSchema,
  SubmitAgentLoginCodeRequestSchema,
} from '@app/protocol';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { apiError } from '../common/api-error.js';
import { agentAccountError, AgentAccountsService } from './agent-accounts.service.js';
import { ModelCatalogRefreshService } from './model-catalog-refresh.service.js';
import { AgentLoginsService } from './agent-logins.service.js';

/**
 * Parses a request body.
 *
 * @remarks
 * The error never quotes the body: it may hold a pasted key or token.
 *
 * @param schema - The body's schema.
 * @param body - The raw body.
 * @returns The parsed body.
 * @throws HttpException 400 when the body does not match.
 */
function parseBody<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw apiError(400, 'Invalid request body');
  return parsed.data;
}

/**
 * Reads an id from a path.
 *
 * @param id - Path parameter.
 * @param what - What it names, for the message.
 * @returns The id.
 * @throws HttpException 404 `not_found` when it is not a UUID.
 */
function idOf(id: string, what: string): string {
  const parsed = IdSchema.safeParse(id);
  if (!parsed.success) throw agentAccountError('not_found', `No such ${what}`);
  return parsed.data;
}

/**
 * The agent accounts of the logged-in user (docs/protocol.md, "Agent
 * accounts"): list (masked), add a pasted key or token (write-only), remove,
 * set the default per agent, and the CLI sign-ins.
 *
 * @remarks
 * Every route acts on the caller's own accounts; another user's id answers
 * `not_found`. Answers carry `Cache-Control: no-store`. No answer, error or
 * log line quotes a pasted secret or a sign-in code.
 */
@Controller('api/agent-accounts')
export class AgentAccountsController {
  constructor(
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AgentAccountsService) private readonly accounts: AgentAccountsService,
    @Inject(AgentLoginsService) private readonly logins: AgentLoginsService,
    @Inject(ModelCatalogRefreshService) private readonly catalogs: ModelCatalogRefreshService,
  ) {}

  /**
   * Lists the user's accounts, each agent's credential source and running sign-ins.
   *
   * @param user - Authenticated user.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns `AgentAccountsList`.
   */
  @Get()
  list(
    @CurrentUser() user: Me,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AgentAccountsList> {
    response.setHeader('Cache-Control', 'no-store');
    return this.accounts.list(user.id);
  }

  /**
   * Reads refresh progress for an account available to the caller.
   * @param user - Authenticated user.
   * @param id - Account ID.
   * @param organizationId - Tenant for a shared account.
   * @returns Current catalog refresh status.
   */
  @Get(':id/models')
  @Header('Cache-Control', 'no-store')
  modelStatus(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Query('organizationId') organizationId?: string,
  ): Promise<AgentCatalogRefresh> {
    return this.catalogs.status(
      user.id,
      idOf(id, 'agent account'),
      organizationId === undefined ? undefined : idOf(organizationId, 'organization'),
    );
  }

  /**
   * Requests a catalog refresh for an account available to the caller.
   * @param user - Authenticated user.
   * @param id - Account ID.
   * @param organizationId - Tenant for a shared account.
   * @returns Catalog refresh status after admission.
   */
  @Post(':id/models')
  @BodylessMutation()
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  refreshModels(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Query('organizationId') organizationId?: string,
  ): Promise<AgentCatalogRefresh> {
    return this.catalogs.request(
      user.id,
      idOf(id, 'agent account'),
      organizationId === undefined ? undefined : idOf(organizationId, 'organization'),
    );
  }

  /**
   * Stores a pasted key or token.
   *
   * @param user - Authenticated user.
   * @param body - `AddAgentAccountRequest`.
   * @param request - HTTP request for audit attribution.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns The account, masked (201).
   */
  @Post()
  @HttpCode(201)
  add(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AgentAccount> {
    response.setHeader('Cache-Control', 'no-store');
    const input = parseBody(AddAgentAccountRequestSchema, body);
    return this.audit.audited(
      {
        action: 'agent_account.create',
        actor: userActor(user),
        organizationId: user.currentOrganization?.id ?? null,
        target: { kind: 'agent_account', id: null },
        origin: this.audit.origin(request),
        metadata: { agent: input.agent },
      },
      () => this.accounts.add(user.id, input),
      (account) => ({ target: { kind: 'agent_account', id: account.id } }),
    );
  }

  /**
   * Sets an agent's default account, or none.
   *
   * @param user - Authenticated user.
   * @param body - `SetDefaultAgentAccountRequest`.
   * @param request - HTTP request for audit attribution.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns The list after the change.
   */
  @Put('default')
  setDefault(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AgentAccountsList> {
    response.setHeader('Cache-Control', 'no-store');
    const input = parseBody(SetDefaultAgentAccountRequestSchema, body);
    return this.audit.audited(
      {
        action: 'agent_account.default_update',
        actor: userActor(user),
        organizationId: user.currentOrganization?.id ?? null,
        target: { kind: 'agent_account', id: input.accountId },
        origin: this.audit.origin(request),
        metadata: { agent: input.agent },
      },
      () => this.accounts.setDefault(user.id, input),
    );
  }

  /**
   * Starts a CLI sign-in.
   *
   * @param user - Authenticated user.
   * @param body - `StartAgentLoginRequest`.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns The sign-in (201).
   */
  @Post('logins')
  @HttpCode(201)
  startLogin(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AgentLogin> {
    response.setHeader('Cache-Control', 'no-store');
    const { agent, accountId, label } = parseBody(StartAgentLoginRequestSchema, body);
    return this.logins.begin(user.id, agent, { accountId, label });
  }

  /**
   * Reads a sign-in.
   *
   * @param user - Authenticated user.
   * @param id - Sign-in id.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns `AgentLogin`.
   */
  @Get('logins/:id')
  getLogin(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AgentLogin> {
    response.setHeader('Cache-Control', 'no-store');
    return this.logins.get(user.id, idOf(id, 'sign-in'));
  }

  /**
   * Sends the code from Claude's page to the CLI.
   *
   * @param user - Authenticated user.
   * @param id - Sign-in id.
   * @param body - `SubmitAgentLoginCodeRequest`.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns The sign-in, `verifying`.
   */
  @Post('logins/:id/code')
  @HttpCode(200)
  submitCode(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AgentLogin> {
    response.setHeader('Cache-Control', 'no-store');
    const { code } = parseBody(SubmitAgentLoginCodeRequestSchema, body);
    return this.logins.submitCode(user.id, idOf(id, 'sign-in'), code);
  }

  /**
   * Cancels a sign-in.
   *
   * @param user - Authenticated user.
   * @param id - Sign-in id.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns The sign-in.
   */
  @Post('logins/:id/cancel')
  @HttpCode(200)
  @BodylessMutation()
  cancelLogin(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AgentLogin> {
    response.setHeader('Cache-Control', 'no-store');
    return this.logins.cancel(user.id, idOf(id, 'sign-in'));
  }

  /**
   * Removes an account.
   *
   * @param user - Authenticated user.
   * @param id - Account id.
   * @param request - HTTP request for audit attribution.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns Nothing (204).
   */
  @Delete(':id')
  @HttpCode(204)
  @BodylessMutation()
  async remove(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    const accountId = idOf(id, 'agent account');
    await this.audit.audited(
      {
        action: 'agent_account.remove',
        actor: userActor(user),
        organizationId: user.currentOrganization?.id ?? null,
        target: { kind: 'agent_account', id: accountId },
        origin: this.audit.origin(request),
      },
      () => this.accounts.remove(user.id, accountId),
    );
  }
}
