import { STATUS_CODES } from 'node:http';
import { Controller, Get, Header, HttpException, Inject, Param, Query, Req } from '@nestjs/common';
import {
  IdSchema,
  isTerminalSessionStatus,
  WORKSPACE_ERROR_HTTP_STATUS,
  WorkspaceFileQuerySchema,
  WorkspaceTreeQuerySchema,
  type Me,
  type WorkspaceApiError,
  type WorkspaceError,
  type WorkspaceFile,
  type WorkspaceGitSummary,
  type WorkspaceListing,
  type WorkspaceRequest,
  type WorkspaceResponse,
} from '@app/protocol';
import type { Request } from 'express';
import { CurrentUser } from '../auth/auth.guard.js';
import { secrets } from '../common/secrets.js';
import { parseInput } from '../common/validation.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { RunnerForwarding } from '../instances/runner-forwarding.service.js';
import { RunnerGateway } from '../runner-gateway/runner-gateway.js';
import { SessionsService } from './sessions.service.js';

function workspaceError({ code, message }: WorkspaceError): HttpException {
  const statusCode = WORKSPACE_ERROR_HTTP_STATUS[code];
  const body: WorkspaceApiError = {
    statusCode,
    error: STATUS_CODES[statusCode] ?? 'Workspace error',
    message,
    code,
  };
  return new HttpException(body, statusCode);
}

/**
 * Owner-scoped previews of the live session workspace. A preview whose
 * runner is connected to another server is forwarded there.
 */
@Controller('api/sessions/:id/workspace')
export class WorkspaceController {
  constructor(
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(RunnerGateway) private readonly runners: RunnerGateway,
    @Inject(RunnerForwarding) private readonly forwarding: RunnerForwarding,
  ) {}

  /**
   * Lists the contents of a directory.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param query - Directory path, defaulting to the workspace root.
   * @param http - The request, forwarded as it is when needed.
   * @returns One directory of the workspace tree.
   */
  @Get('tree')
  @Header('Cache-Control', 'no-store')
  async tree(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Query() query: unknown,
    @Req() http: Request,
  ): Promise<WorkspaceListing> {
    const parsed = WorkspaceTreeQuerySchema.safeParse(query);
    if (!parsed.success)
      throw workspaceError({
        code: 'invalid_request',
        message: 'Invalid workspace directory path',
      });
    return this.request(user, id, { op: 'list', ...parsed.data }, http);
  }

  /**
   * Previews a file.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param query - File path and optional byte limit.
   * @param http - The request, forwarded as it is when needed.
   * @returns The file preview and its metadata.
   */
  @Get('file')
  @Header('Cache-Control', 'no-store')
  async file(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Query() query: unknown,
    @Req() http: Request,
  ): Promise<WorkspaceFile> {
    const parsed = WorkspaceFileQuerySchema.safeParse(query);
    if (!parsed.success)
      throw workspaceError({
        code: 'invalid_request',
        message: 'Invalid workspace file path or byte limit',
      });
    return this.request(user, id, { op: 'read', ...parsed.data }, http);
  }

  /**
   * Returns the repository state, branch and working tree change counts.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param http - The request, forwarded as it is when needed.
   * @returns The workspace's Git summary.
   */
  @Get('git')
  @Header('Cache-Control', 'no-store')
  async git(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Req() http: Request,
  ): Promise<WorkspaceGitSummary> {
    return this.request(user, id, { op: 'git_summary' }, http);
  }

  private async request<T extends WorkspaceRequest>(
    user: Me,
    id: string,
    request: T,
    http: Request,
  ): Promise<Omit<Extract<WorkspaceResponse, { op: T['op'] }>, 'op'>> {
    const session = await this.sessions.get(user, parseInput(IdSchema, id));
    // An ended session's sandbox may no longer be the one answering (SEC-15).
    if (isTerminalSessionStatus(session.status)) {
      throw workspaceError({ code: 'workspace_unavailable', message: 'The session has ended' });
    }
    if ('path' in request && secrets.redact(request.path) !== request.path) {
      throw workspaceError({ code: 'not_found', message: 'Workspace entry not found' });
    }
    // The top-bar Files badge also reads Git while the panel is closed.
    const state =
      request.op === 'git_summary'
        ? session.sandbox?.status
        : await this.sandboxes.touchForAccess(session.sandboxId, session.id, user.id);
    if (
      state === 'idle_stopping' ||
      state === 'sleeping' ||
      state === 'waking' ||
      state === 'starting' ||
      state === 'wake_failed'
    ) {
      throw workspaceError({
        code: 'runner_unavailable',
        message:
          state === 'wake_failed' ? 'Sandbox wake failed. Retrying.' : 'Sandbox is waking up',
      });
    }
    const forwarded = await this.forwarding.forward(http, session.sandboxId);
    if (forwarded !== null) {
      if (forwarded.status !== 200) throw new HttpException(forwarded.body ?? {}, forwarded.status);
      return forwarded.body as Omit<Extract<WorkspaceResponse, { op: T['op'] }>, 'op'>;
    }
    const result = await this.runners.requestWorkspace(session.sandboxId, session.id, request);
    if (result.status === 'error') throw workspaceError(result.error);
    const { op: _op, ...body } = result.response as Extract<WorkspaceResponse, { op: T['op'] }>;
    return body;
  }
}
