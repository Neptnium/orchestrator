import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Res,
} from '@nestjs/common';
import {
  AddAgentAccountRequestSchema,
  type AgentAccount,
  type AgentAccountsList,
  type AgentLogin,
  IdSchema,
  type Me,
  SetDefaultAgentAccountRequestSchema,
  StartAgentLoginRequestSchema,
  SubmitAgentLoginCodeRequestSchema,
} from '@app/protocol';
import type { Response } from 'express';
import type { z } from 'zod';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { apiError } from '../common/api-error.js';
import { agentAccountError, AgentAccountsService } from './agent-accounts.service.js';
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
    @Inject(AgentAccountsService) private readonly accounts: AgentAccountsService,
    @Inject(AgentLoginsService) private readonly logins: AgentLoginsService,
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
   * Stores a pasted key or token.
   *
   * @param user - Authenticated user.
   * @param body - `AddAgentAccountRequest`.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns The account, masked (201).
   */
  @Post()
  @HttpCode(201)
  add(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AgentAccount> {
    response.setHeader('Cache-Control', 'no-store');
    return this.accounts.add(user.id, parseBody(AddAgentAccountRequestSchema, body));
  }

  /**
   * Sets an agent's default account, or none.
   *
   * @param user - Authenticated user.
   * @param body - `SetDefaultAgentAccountRequest`.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns The list after the change.
   */
  @Put('default')
  setDefault(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AgentAccountsList> {
    response.setHeader('Cache-Control', 'no-store');
    return this.accounts.setDefault(user.id, parseBody(SetDefaultAgentAccountRequestSchema, body));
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
    return this.logins.begin(user.id, parseBody(StartAgentLoginRequestSchema, body).agent);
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
   * @param response - Receives `Cache-Control: no-store`.
   * @returns Nothing (204).
   */
  @Delete(':id')
  @HttpCode(204)
  @BodylessMutation()
  async remove(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    await this.accounts.remove(user.id, idOf(id, 'agent account'));
  }
}
