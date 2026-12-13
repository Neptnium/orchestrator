import { type IncomingMessage, STATUS_CODES } from 'node:http';
import {
  Body,
  Controller,
  HttpCode,
  HttpException,
  Inject,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import {
  IdSchema,
  RUNNER_AGENT_LOGIN_HTTP_STATUS,
  type RunnerAgentLoginCodeResponse,
  type RunnerAgentLoginError,
  type RunnerAgentLoginErrorCode,
  RunnerAgentLoginPromptSchema,
  RunnerAgentLoginResultSchema,
} from '@app/protocol';
import type { Response } from 'express';
import { AuditService } from '../audit/audit.service.js';
import { Public } from '../auth/auth.guard.js';
import { apiError } from '../common/api-error.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import type { AgentLoginRow } from '../db/schema.js';
import { AgentLoginReportRefused, AgentLoginsService } from './agent-logins.service.js';

/** Message of each refusal. */
const MESSAGES: Readonly<Record<RunnerAgentLoginErrorCode, string>> = {
  unauthorized: 'Missing or invalid sign-in token',
  login_closed: 'The sign-in ended',
  internal: 'The sign-in cannot be read now; ask again',
};

/**
 * Builds a sign-in runner route's error.
 *
 * @param code - The error code.
 * @returns The exception, with a `RunnerAgentLoginError` body.
 */
function loginError(code: RunnerAgentLoginErrorCode): HttpException {
  const statusCode = RUNNER_AGENT_LOGIN_HTTP_STATUS[code];
  const body: RunnerAgentLoginError = {
    statusCode,
    error: STATUS_CODES[statusCode] ?? 'Error',
    message: MESSAGES[code],
    code,
  };
  return new HttpException(body, statusCode);
}

/**
 * The routes the runner of a sign-in sandbox calls (docs/protocol.md, "Agent
 * accounts", "Signing in with the CLI"): report the address the CLI printed,
 * take the user's code, report how the CLI ended.
 *
 * @remarks
 * Only the token provisioned for the sign-in, from its container's address,
 * while the sign-in runs, opens them; the routes ignore login cookies, so no
 * answer can reach a browser, and every answer says
 * `Cache-Control: no-store`. Nothing here logs what the runner sends or the code it gets.
 */
@Public()
@Controller('api/runner/agent-logins')
export class RunnerAgentLoginController {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(AgentLoginsService) private readonly logins: AgentLoginsService,
    @Inject(LOGGER) logger: JsonLogger,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {
    this.logger = logger.child('runner-agent-login');
  }

  /**
   * Records the sign-in address the CLI printed.
   *
   * @param id - Sign-in id.
   * @param body - `RunnerAgentLoginPrompt`.
   * @param incoming - Carries `Bearer <token>` and the runner's socket address.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns Nothing (204).
   */
  @Post(':id/prompt')
  @HttpCode(204)
  async prompt(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() incoming: IncomingMessage,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    const login = await this.authorize(id, incoming, response);
    const prompt = RunnerAgentLoginPromptSchema.safeParse(body);
    if (!prompt.success) throw apiError(400, 'Invalid sign-in prompt');
    try {
      if (!(await this.logins.runnerPrompt(login, prompt.data))) throw loginError('login_closed');
    } catch (error) {
      if (error instanceof AgentLoginReportRefused) throw apiError(400, error.message);
      throw this.internal(error, login.id);
    }
  }

  /**
   * Hands out the user's code once there is one.
   *
   * @param id - Sign-in id.
   * @param incoming - Carries `Bearer <token>` and the runner's socket address.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns `RunnerAgentLoginCodeResponse`.
   */
  @Post(':id/code')
  @HttpCode(200)
  async code(
    @Param('id') id: string,
    @Req() incoming: IncomingMessage,
    @Res({ passthrough: true }) response: Response,
  ): Promise<RunnerAgentLoginCodeResponse> {
    const login = await this.authorize(id, incoming, response, true);
    if (login === null) return { state: 'closed' };
    try {
      return await this.logins.runnerCode(login);
    } catch (error) {
      throw this.internal(error, login.id);
    }
  }

  /**
   * Records how the CLI ended.
   *
   * @param id - Sign-in id.
   * @param body - `RunnerAgentLoginResult`.
   * @param incoming - Carries `Bearer <token>` and the runner's socket address.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns Nothing (204).
   */
  @Post(':id/result')
  @HttpCode(204)
  async result(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() incoming: IncomingMessage,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    const login = await this.authorize(id, incoming, response);
    const result = RunnerAgentLoginResultSchema.safeParse(body);
    if (!result.success) throw apiError(400, 'Invalid sign-in result');
    let recorded: boolean;
    try {
      recorded = await this.logins.runnerResult(login, result.data);
    } catch (error) {
      throw this.internal(error, login.id);
    }
    if (!recorded) throw loginError('login_closed');
    await this.audit.record({
      action: 'agent_account.login_result',
      actor: { kind: 'runner', sandboxId: login.id },
      target: { kind: 'agent_account', id: login.account_id },
      origin: this.audit.origin(incoming),
      outcome: result.data.outcome === 'succeeded' ? 'success' : 'failure',
      metadata: {
        userId: login.user_id,
        agent: login.agent,
        ...(result.data.outcome === 'failed' ? { code: result.data.failure } : {}),
      },
    });
  }

  /**
   * Checks the runner's token for the sign-in.
   *
   * @param id - Sign-in id from the path.
   * @param incoming - The request.
   * @param response - Receives `Cache-Control: no-store`.
   * @param closedIsNull - Answer null instead of throwing for a sign-in that ended.
   * @returns The sign-in.
   * @throws HttpException `unauthorized`, `login_closed` or `internal`.
   */
  private async authorize(
    id: string,
    incoming: IncomingMessage,
    response: Response,
  ): Promise<AgentLoginRow>;
  private async authorize(
    id: string,
    incoming: IncomingMessage,
    response: Response,
    closedIsNull: true,
  ): Promise<AgentLoginRow | null>;
  private async authorize(
    id: string,
    incoming: IncomingMessage,
    response: Response,
    closedIsNull = false,
  ): Promise<AgentLoginRow | null> {
    response.setHeader('Cache-Control', 'no-store');
    const loginId = IdSchema.safeParse(id);
    if (!loginId.success) throw loginError('unauthorized');
    const auth = await this.logins
      .authorizeRunner(incoming, loginId.data)
      .catch((error: unknown) => {
        throw this.internal(error, loginId.data);
      });
    if (auth.ok) return auth.login;
    if (auth.code === 'login_closed' && closedIsNull) return null;
    throw loginError(auth.code);
  }

  /**
   * Logs an unexpected failure (never a body) and builds the `internal` answer.
   *
   * @param error - What was thrown.
   * @param loginId - The sign-in.
   * @returns The answer: an HTTP error as it is, `internal` otherwise.
   */
  private internal(error: unknown, loginId: string): HttpException {
    if (error instanceof HttpException) return error;
    this.logger.error('agent sign-in runner request failed', {
      loginId,
      error: error instanceof Error ? error.message : 'unknown error',
    });
    return loginError('internal');
  }
}
