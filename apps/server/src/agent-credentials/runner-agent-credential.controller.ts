import { type IncomingMessage, STATUS_CODES } from 'node:http';
import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import {
  AGENT_CREDENTIAL_HTTP_STATUS,
  type AgentCredentialError,
  type AgentCredentialErrorCode,
  AgentCredentialRequestSchema,
  type AgentCredentialResponse,
  IdSchema,
} from '@app/protocol';
import type { Response } from 'express';
import { Public } from '../auth/auth.guard.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { AgentCredentialRefusal, AgentCredentialsService } from './agent-credentials.service.js';

/**
 * The route runners call when they start a session's agent.
 *
 * @remarks
 * `POST /api/runner/sessions/:sessionId/agent-credential`
 * (`runnerAgentCredentialPath`), see docs/protocol.md, "Agent credential".
 * Only a runner token, presented from its sandbox's address, opens it: the
 * route ignores login cookies, so its answer cannot reach a browser, and
 * every answer says `Cache-Control: no-store`. The answer is sealed to the
 * sandbox's key, so the plain `http://` runner channel never carries the
 * credential in clear. Nothing here logs or stores the answer, only the
 * request's correlation id.
 */
@Public()
@Controller('api/runner/sessions')
export class RunnerAgentCredentialController {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(AgentCredentialsService) private readonly credentials: AgentCredentialsService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('runner-agent-credential');
  }

  /**
   * Answers the agent credential of a session of the calling runner's sandbox.
   *
   * @param sessionId - Session whose agent the runner starts.
   * @param authorization - `Bearer <runner token>`.
   * @param body - `AgentCredentialRequest`.
   * @param incoming - HTTP request carrying the runner's socket address.
   * @param response - Receives `Cache-Control: no-store`, whatever the answer.
   * @returns The credential sealed to the sandbox's key (200), or null when
   *   the driver needs none.
   * @throws HttpException with an `AgentCredentialError` body and the status
   *   of its code; a body that is not a request at all answers a plain 400.
   */
  @Post(':sessionId/agent-credential')
  @HttpCode(200)
  async credential(
    @Param('sessionId') sessionId: string,
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
    @Req() incoming: IncomingMessage,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AgentCredentialResponse> {
    response.setHeader('Cache-Control', 'no-store');
    // Echoed in errors when it can be read, even before the request is checked.
    const requestId = IdSchema.safeParse((body as { requestId?: unknown } | null)?.requestId);
    const fail = (code: AgentCredentialErrorCode, message?: string): HttpException =>
      agentCredentialError(
        new AgentCredentialRefusal(code, message),
        requestId.success ? requestId.data : null,
      );

    const header = authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
    // The runner token authenticates the sandbox, as on the other runner
    // routes. Once runner tokens carry scopes, this route requires
    // `agent_credential`.
    const sandbox =
      token === ''
        ? undefined
        : await this.sandboxes
            .authenticateRunner(token, incoming.socket.remoteAddress)
            .catch(() => null);
    if (sandbox === null) throw fail('internal');
    if (sandbox === undefined) throw fail('unauthorized');

    const session = IdSchema.safeParse(sessionId);
    if (!session.success) throw fail('not_found');
    const request = AgentCredentialRequestSchema.safeParse(body);
    if (!request.success) {
      throw new HttpException(
        { statusCode: 400, error: STATUS_CODES[400], message: 'Invalid agent credential request' },
        400,
      );
    }
    try {
      const sealed = await this.credentials.forRunner(
        sandbox,
        session.data,
        request.data.requestId,
      );
      return { requestId: request.data.requestId, sealed };
    } catch (error) {
      if (error instanceof AgentCredentialRefusal) {
        throw agentCredentialError(error, request.data.requestId);
      }
      this.logger.error('agent credential request failed', {
        requestId: request.data.requestId,
        sandboxId: sandbox.id,
        error: error instanceof Error ? error.message : 'unknown error',
      });
      throw fail('internal');
    }
  }
}

/**
 * Builds the error answer of the agent credential route.
 *
 * @param refusal - The refusal, with its code and reason.
 * @param requestId - The request's correlation id, or null when unreadable.
 * @returns The exception carrying an `AgentCredentialError` body.
 */
function agentCredentialError(
  refusal: AgentCredentialRefusal,
  requestId: string | null,
): HttpException {
  const statusCode = AGENT_CREDENTIAL_HTTP_STATUS[refusal.code];
  const body: AgentCredentialError = {
    statusCode,
    error: STATUS_CODES[statusCode] ?? 'Agent credential error',
    message: refusal.message,
    code: refusal.code,
    requestId,
  };
  return new HttpException(body, statusCode);
}
