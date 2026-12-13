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
  AGENT_CREDENTIAL_HTTP_STATUS,
  type AgentCredentialError,
  type AgentCredentialErrorCode,
  AgentCredentialRequestSchema,
  type AgentCredentialResponse,
  IdSchema,
} from '@app/protocol';
import type { Response } from 'express';
import { AuditService } from '../audit/audit.service.js';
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
 * Only a runner token of the sandbox's current generation, with the
 * `agent_credential` scope, presented from its sandbox's address, opens it
 * (`SandboxesService.authorizeRunner`): the route ignores login cookies, so its answer cannot reach a browser, and
 * every answer says `Cache-Control: no-store`. The answer is sealed to the
 * sandbox's key, so the plain `http://` runner channel never carries the
 * credential in clear. Nothing here logs or stores the answer, only the
 * request's correlation id. Each request a runner token opens is recorded
 * in the audit log (`agent_credential.issue`, with its outcome and code);
 * a refused token is recorded by `authorizeRunner`.
 */
@Public()
@Controller('api/runner/sessions')
export class RunnerAgentCredentialController {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(AgentCredentialsService) private readonly credentials: AgentCredentialsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('runner-agent-credential');
  }

  /**
   * Answers the agent credential of a session of the calling runner's sandbox.
   *
   * @param sessionId - Session whose agent the runner starts.
   * @param body - `AgentCredentialRequest`.
   * @param incoming - HTTP request carrying `Bearer <runner token>` and the runner's socket address.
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

    // The runner token must be of the sandbox's current generation, come
    // from its address and carry the `agent_credential` scope.
    const auth = await this.sandboxes
      .authorizeRunner(incoming, 'agent_credential')
      .catch(() => null);
    if (auth === null) throw fail('internal');
    if (!auth.ok) throw fail(auth.code);
    const { sandbox } = auth;

    const session = IdSchema.safeParse(sessionId);
    const issue = (
      outcome: 'success' | 'denied' | 'failure',
      metadata: Record<string, unknown>,
    ): Promise<boolean> =>
      this.audit.record({
        action: 'agent_credential.issue',
        actor: { kind: 'runner', sandboxId: sandbox.id, sessionId: session.data ?? null },
        target: { kind: 'session', id: session.data ?? null },
        outcome,
        origin: this.audit.origin(incoming),
        metadata,
      });
    if (!session.success) {
      await issue('failure', { code: 'not_found' });
      throw fail('not_found');
    }
    const request = AgentCredentialRequestSchema.safeParse(body);
    if (!request.success) {
      await issue('failure', { status: 400 });
      throw new HttpException(
        { statusCode: 400, error: STATUS_CODES[400], message: 'Invalid agent credential request' },
        400,
      );
    }
    const correlation = request.data.requestId;
    try {
      const sealed = await this.credentials.forRunner(
        sandbox,
        // authorizeRunner refused a request without a peer address.
        { generation: auth.grant.generation, peerAddress: incoming.socket.remoteAddress ?? '' },
        session.data,
        correlation,
      );
      // The driver may need no credential: then nothing was handed out.
      await issue('success', { requestId: correlation, issued: sealed !== null });
      return { requestId: correlation, sealed };
    } catch (error) {
      if (error instanceof AgentCredentialRefusal) {
        // A session the runner may not have is denied; a server without a credential failed.
        const denied = error.code === 'not_found' || error.code === 'session_closed';
        await issue(denied ? 'denied' : 'failure', { requestId: correlation, code: error.code });
        throw agentCredentialError(error, correlation);
      }
      this.logger.error('agent credential request failed', {
        requestId: correlation,
        sandboxId: sandbox.id,
        error: error instanceof Error ? error.message : 'unknown error',
      });
      await issue('failure', { requestId: correlation, code: 'internal' });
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
