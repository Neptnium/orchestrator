import { STATUS_CODES } from 'node:http';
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
  IdSchema,
  RUNNER_ENVIRONMENT_HTTP_STATUS,
  type RunnerEnvironmentError,
  type RunnerEnvironmentErrorCode,
  RunnerEnvironmentRequestSchema,
  type RunnerEnvironmentResponse,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { Public } from '../auth/auth.guard.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { EnvironmentService, RunnerEnvironmentRefusal } from './environment.service.js';

/**
 * The route runners call for their session's environment.
 *
 * @remarks
 * `POST /api/runner/sessions/:sessionId/environment` (`runnerEnvironmentPath`),
 * see docs/protocol.md, "Environment". Only a runner token opens it: the
 * route ignores login cookies, so its answer cannot reach a browser, and
 * every answer says `Cache-Control: no-store`. The only route whose answer
 * carries environment values; nothing here logs or stores the answer, only
 * the request's correlation id.
 */
@Public()
@Controller('api/runner/sessions')
export class RunnerEnvironmentController {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(EnvironmentService) private readonly environment: EnvironmentService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('runner-environment');
  }

  /**
   * Answers the set variables of a session of the calling runner's sandbox.
   *
   * @param sessionId - Session the runner starts.
   * @param authorization - `Bearer <runner token>`.
   * @param body - `RunnerEnvironmentRequest`.
   * @param incoming - HTTP request carrying the runner's socket address.
   * @param response - Receives `Cache-Control: no-store`, whatever the answer.
   * @returns The variables with their values (200).
   * @throws HttpException with a `RunnerEnvironmentError` body and the status
   *   of its code; a body that is not a request at all answers a plain 400.
   */
  @Post(':sessionId/environment')
  @HttpCode(200)
  async environmentOf(
    @Param('sessionId') sessionId: string,
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
    @Req() incoming: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<RunnerEnvironmentResponse> {
    response.setHeader('Cache-Control', 'no-store');
    // Echoed in errors when it can be read, even before the request is checked.
    const requestId = IdSchema.safeParse((body as { requestId?: unknown } | null)?.requestId);
    const fail = (code: RunnerEnvironmentErrorCode): HttpException =>
      runnerEnvironmentError(code, requestId.success ? requestId.data : null);

    const header = authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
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
    const request = RunnerEnvironmentRequestSchema.safeParse(body);
    if (!request.success) {
      throw new HttpException(
        { statusCode: 400, error: STATUS_CODES[400], message: 'Invalid environment request' },
        400,
      );
    }
    try {
      const variables = await this.environment.runnerEnvironment(sandbox.id, session.data);
      this.logger.debug('environment served', {
        requestId: request.data.requestId,
        sessionId: session.data,
        count: variables.length,
      });
      return { requestId: request.data.requestId, variables };
    } catch (error) {
      if (error instanceof RunnerEnvironmentRefusal) throw fail(error.code);
      this.logger.error('environment request failed', {
        requestId: request.data.requestId,
        sandboxId: sandbox.id,
        error: error instanceof Error ? error.message : 'unknown error',
      });
      throw fail('internal');
    }
  }
}

/**
 * Builds the error answer of the runner's environment route.
 *
 * @param code - Error code.
 * @param requestId - The request's correlation id, or null when unreadable.
 * @returns The exception carrying a `RunnerEnvironmentError` body.
 */
function runnerEnvironmentError(
  code: RunnerEnvironmentErrorCode,
  requestId: string | null,
): HttpException {
  const statusCode = RUNNER_ENVIRONMENT_HTTP_STATUS[code];
  const body: RunnerEnvironmentError = {
    statusCode,
    error: STATUS_CODES[statusCode] ?? 'Environment error',
    message: new RunnerEnvironmentRefusal(code).message,
    code,
    requestId,
  };
  return new HttpException(body, statusCode);
}
