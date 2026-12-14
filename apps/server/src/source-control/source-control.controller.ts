import { Controller, Delete, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import {
  IdSchema,
  type Me,
  type SourceControlConnection,
  type SourceControlOptions,
  type SourceControlRepositoryInventory,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, browserOrigin, CurrentUser } from '../auth/auth.guard.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { sourceControlError, SourceControlService } from './source-control.service.js';

/**
 * Throws unless the account is an admin.
 *
 * @param user - The logged-in account.
 * @throws HttpException 403 `admin_required`.
 */
export function requireAdmin(user: Me): void {
  if (user.admin !== true) {
    throw sourceControlError('admin_required', 'Only an admin manages source control connections');
  }
}

/**
 * Reads a connection id from a path.
 *
 * @param id - Path parameter.
 * @returns The id.
 * @throws HttpException 404 `not_found` when it is not a connection id.
 */
export function connectionIdOf(id: string): string {
  const parsed = IdSchema.safeParse(id);
  if (!parsed.success) throw sourceControlError('not_found', 'No such connection');
  return parsed.data;
}

/**
 * The generic routes of source control connections (docs/protocol.md,
 * "Source control", "Routes"): options, list, read, check and remove.
 *
 * @remarks
 * Admin only: any other account gets 403 `admin_required`. Errors are
 * `SourceControlApiError` bodies. Answers carry `Cache-Control: no-store`.
 * A provider's own flows live under `/api/source-control/<provider>/`.
 */
@Controller('api/source-control')
export class SourceControlController {
  constructor(
    @Inject(SourceControlService) private readonly sourceControl: SourceControlService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * What the settings page needs before it starts a connection.
   *
   * @param user - Authenticated user.
   * @param request - The request, for the server's origin.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns `SourceControlOptions`.
   * @throws HttpException 403 `admin_required`, or 500 `internal` when the
   *   request has no usable origin.
   */
  @Get('options')
  options(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): SourceControlOptions {
    requireAdmin(user);
    response.setHeader('Cache-Control', 'no-store');
    const origin = browserOrigin(request, this.config.publicOrigin);
    if (origin === null) throw sourceControlError('internal', 'The request has no usable origin');
    return this.sourceControl.options(origin);
  }

  /**
   * Lists the connections, the environment's App included, oldest first.
   *
   * @param user - Authenticated user.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns `SourceControlConnection[]`.
   */
  @Get('connections')
  async list(
    @CurrentUser() user: Me,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SourceControlConnection[]> {
    requireAdmin(user);
    response.setHeader('Cache-Control', 'no-store');
    return this.sourceControl.list();
  }

  /**
   * Reads one connection.
   *
   * @param user - Authenticated user.
   * @param id - Connection id.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns `SourceControlConnection`.
   */
  @Get('connections/:id')
  async get(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SourceControlConnection> {
    requireAdmin(user);
    response.setHeader('Cache-Control', 'no-store');
    return this.sourceControl.get(connectionIdOf(id));
  }

  /**
   * Lists repositories on one connection for the instance-admin grant controls.
   * @param user - Authenticated user.
   * @param id - Connection id.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns The provider's repository inventory.
   */
  @Get('connections/:id/repositories')
  repositories(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SourceControlRepositoryInventory> {
    requireAdmin(user);
    response.setHeader('Cache-Control', 'no-store');
    return this.sourceControl.repositories(connectionIdOf(id));
  }

  /**
   * Asks the provider about a connection now: reach, capabilities, status.
   *
   * @param user - Authenticated user.
   * @param id - Connection id.
   * @param request - HTTP request for audit attribution.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns The connection after the check.
   */
  @BodylessMutation()
  @Post('connections/:id/check')
  @HttpCode(200)
  async check(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SourceControlConnection> {
    requireAdmin(user);
    response.setHeader('Cache-Control', 'no-store');
    const connectionId = connectionIdOf(id);
    return this.audit.audited(
      {
        action: 'source_control.connection_check',
        actor: userActor(user),
        target: { kind: 'source_control_connection', id: connectionId },
        origin: this.audit.origin(request),
      },
      () => this.sourceControl.check(connectionId),
    );
  }

  /**
   * Removes a connection: out of use at once; its secrets go once its
   * sandbox tokens are settled. Recorded in the audit log, refusals included.
   *
   * @param user - Authenticated user.
   * @param id - Connection id.
   * @param request - The request, for the audit log.
   */
  @BodylessMutation()
  @Delete('connections/:id')
  @HttpCode(204)
  async remove(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Req() request: Request,
  ): Promise<void> {
    await this.audit.audited(
      {
        action: 'source_control.connection_remove',
        actor: userActor(user),
        target: { kind: 'source_control_connection', id: IdSchema.safeParse(id).data ?? null },
        origin: this.audit.origin(request),
      },
      async () => {
        requireAdmin(user);
        await this.sourceControl.remove(connectionIdOf(id));
      },
    );
  }
}
