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
  GIT_CREDENTIAL_ERROR_HTTP_STATUS,
  type GitCredentialError,
  type GitCredentialErrorCode,
  GitCredentialRequestSchema,
  type GitCredentialResponse,
  IdSchema,
} from '@app/protocol';
import type { Response } from 'express';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Public } from '../auth/auth.guard.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { GitCredentialRefusal, GitCredentialsService } from './git-credentials.service.js';

/**
 * The request as the route reads it: `repoUrl` is any bounded text.
 *
 * @remarks
 * A URL the protocol's `RepoUrlSchema` refuses (another scheme, an address,
 * credentials) cannot be the session's repository, so it is answered like
 * any other repository, `repository_mismatch`, and not as a malformed
 * request: git asks its helper about every remote it meets.
 */
const RequestSchema = GitCredentialRequestSchema.extend({ repoUrl: z.string().max(2000) });

/**
 * The route runners call when git needs a credential.
 *
 * @remarks
 * `POST /api/runner/sessions/:sessionId/git-credential`, see
 * docs/protocol.md, "Git credentials". It requires a runner token with the
 * `git` scope, of its sandbox's current generation, and its sandbox address. The route ignores login cookies, and
 * every answer says `Cache-Control: no-store`. It is the only route whose
 * answer carries a secret; nothing here logs or stores the answer.
 */
@Public()
@Controller('api/runner/sessions')
export class RunnerGitController {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(GitCredentialsService) private readonly credentials: GitCredentialsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('runner-git');
  }

  /**
   * Issues a git credential for a session of the calling runner's sandbox.
   *
   * @param sessionId - Session git works for.
   * @param body - `GitCredentialRequest`.
   * @param incoming - HTTP request carrying `Bearer <runner token>` and the direct socket peer.
   * @param response - Receives `Cache-Control: no-store`, whatever the answer.
   * @returns The credential (200).
   * @throws HttpException with a `GitCredentialError` body and the status of
   *   its code; a body that is not a request at all answers a plain 400,
   *   which a runner reads as "no credential".
   */
  @Post(':sessionId/git-credential')
  @HttpCode(200)
  async credential(
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
    @Req() incoming: IncomingMessage,
    @Res({ passthrough: true }) response: Response,
  ): Promise<GitCredentialResponse> {
    response.setHeader('Cache-Control', 'no-store');
    // Echoed in errors when it can be read, even before the request is checked.
    const requestId = IdSchema.safeParse((body as { requestId?: unknown } | null)?.requestId);
    const fail = (
      code: GitCredentialErrorCode,
      retryAt: Date | null = null,
      message?: string,
      reason?: GitCredentialError['reason'],
    ): HttpException =>
      gitCredentialError(code, requestId.success ? requestId.data : null, retryAt, message, reason);

    const auth = await this.sandboxes.authorizeRunner(incoming, 'git').catch(() => null);
    if (auth === null) throw fail('internal');
    if (!auth.ok) throw fail(auth.code);
    const { sandbox } = auth;

    const session = IdSchema.safeParse(sessionId);
    const request = RequestSchema.safeParse(body);
    return this.audit.audited(
      {
        action: 'git_credential.issue',
        actor: { kind: 'runner', sandboxId: sandbox.id, sessionId: session.data ?? null },
        target: { kind: 'session', id: session.data ?? null },
        organizationId: sandbox.organization_id,
        origin: this.audit.origin(incoming),
        metadata: { requestId: requestId.data, operation: request.data?.operation },
      },
      async () => {
        if (!session.success) throw fail('not_found');
        if (!request.success) {
          throw new HttpException(
            {
              statusCode: 400,
              error: STATUS_CODES[400],
              message: 'Invalid git credential request',
            },
            400,
          );
        }
        try {
          return await this.credentials.issue(auth.grant, session.data, request.data);
        } catch (error) {
          if (error instanceof GitCredentialRefusal)
            throw fail(error.code, error.retryAt, error.message, error.reason);
          this.logger.error('git credential request failed', {
            requestId: request.data.requestId,
            sandboxId: sandbox.id,
            error: error instanceof Error ? error.message : 'unknown error',
          });
          throw fail('internal');
        }
      },
      ({ expiresAt }) => ({ metadata: { expiresAt } }),
    );
  }
}

/**
 * Builds the error answer of the git credential route.
 *
 * @param code - Error code.
 * @param requestId - The request's correlation id, or null when unreadable.
 * @param retryAt - Earliest time to ask again, for `rate_limited`.
 * @param message - Safe detail to return for policy refusals.
 * @param reason - Optional reason for an unavailable credential.
 * @returns The exception carrying a `GitCredentialError` body.
 */
function gitCredentialError(
  code: GitCredentialErrorCode,
  requestId: string | null,
  retryAt: Date | null,
  message?: string,
  reason?: GitCredentialError['reason'],
): HttpException {
  const statusCode = GIT_CREDENTIAL_ERROR_HTTP_STATUS[code];
  const body: GitCredentialError = {
    statusCode,
    error: STATUS_CODES[statusCode] ?? 'Git credential error',
    message: message ?? new GitCredentialRefusal(code).message,
    code,
    requestId,
    retryAt: retryAt === null ? null : retryAt.toISOString(),
    ...(reason === undefined ? {} : { reason }),
  };
  return new HttpException(body, statusCode);
}
