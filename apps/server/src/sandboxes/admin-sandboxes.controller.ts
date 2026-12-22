import {
  Body,
  Controller,
  Get,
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
  type AdminSandboxAction,
  type AdminSandboxList,
  AdminSandboxListQuerySchema,
  IdSchema,
  type Me,
  type PolicySettings,
  type SandboxSettingsView,
  SandboxSettingsUpdateSchema,
  SandboxSizeUpdateSchema,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentUser } from '../auth/auth.guard.js';
import { apiError } from '../common/api-error.js';
import { parseInput } from '../common/validation.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { SANDBOX_PROVIDER, type SandboxProvider } from '../sandbox/sandbox-provider.js';
import { selectedOrganization } from '../organizations/organization-access.js';
import { AdminSandboxesService } from './admin-sandboxes.service.js';
import { sandboxSettingsView, saveSandboxSettings, withSandboxSize } from './sandbox-settings.js';

/**
 * Admin sandboxes API (docs/protocol.md, "Admin sandboxes"): the list for
 * organization administrators and the instance admin, the suspend, wake
 * and stop actions, and the sandbox settings (Settings › Sandboxes). The
 * route access rules (`sandboxes.read`, `sandboxes.manage`,
 * `instance.policies.manage`) authorize the caller before these handlers run.
 */
@Controller()
export class AdminSandboxesController {
  constructor(
    @Inject(AdminSandboxesService) private readonly sandboxes: AdminSandboxesService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SANDBOX_PROVIDER) private readonly provider: SandboxProvider,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
  ) {}

  /**
   * Reads the sandbox settings: size, running at once, idle stop, isolation
   * and project images, with where each value comes from.
   *
   * @param user - Organization administrator or instance admin.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns `SandboxSettingsView`; `canManage` only for the instance admin.
   */
  @Get('api/settings/sandboxes')
  readSettings(
    @CurrentUser() user: Me,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SandboxSettingsView> {
    response.setHeader('Cache-Control', 'no-store');
    return sandboxSettingsView(this.db, this.config, this.provider.name, user.admin === true);
  }

  /**
   * Saves sandbox settings and audits the change (`settings.update`).
   *
   * @param user - Instance administrator.
   * @param body - `SandboxSettingsUpdate`.
   * @param request - For the audit origin.
   * @returns `SandboxSettingsView` after the change.
   * @throws HttpException 400 for an invalid body, `sandbox_settings_invalid`
   *   when the largest sandbox would be below the starting size, or
   *   `sandbox_isolation_unsupported` when the provider cannot run hardened sandboxes.
   */
  @Put('api/settings/sandboxes')
  saveSettings(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<SandboxSettingsView> {
    return saveSandboxSettings(
      this.db,
      this.config,
      user,
      parseInput(SandboxSettingsUpdateSchema, body),
      this.audit.origin(request),
      this.provider,
    );
  }

  /**
   * Saves the size tiers of an organization's policy from Settings ›
   * Sandboxes. Only the tiers change, on the policy as stored when the save
   * runs: another field changed meanwhile is kept. Audited as a policy update.
   *
   * @param id - Organization.
   * @param user - Organization administrator (`organization.policies.manage`).
   * @param body - `SandboxSizeUpdate`.
   * @param request - For the audit origin.
   * @returns The policy settings after the change.
   * @throws HttpException 400 `invalid_sandbox_size` for tiers out of order, or a
   *   tier above the server limit.
   */
  @Put('api/organizations/:id/policies/sandbox-size')
  saveSize(
    @Param('id') id: string,
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<PolicySettings> {
    const organizationId = parseInput(IdSchema, id);
    const size = parseInput(SandboxSizeUpdateSchema, body);
    return this.audit.audited(
      {
        action: 'organization.policy_update',
        actor: userActor(user),
        target: { kind: 'organization', id: organizationId },
        organizationId,
        origin: this.audit.origin(request),
        metadata: { policyFields: ['sandboxResources'] },
      },
      () => this.policies.replace(user, organizationId, (stored) => withSandboxSize(stored, size)),
    );
  }

  /**
   * Lists live sandboxes: of `organizationId` or the current organization,
   * or of every organization for the instance admin without a filter.
   *
   * @param user - Authenticated administrator.
   * @param query - `AdminSandboxListQuery`.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns `AdminSandboxList`.
   * @throws HttpException 403 `admin_required` without an organization; 400 for an invalid query.
   */
  @Get('api/admin/sandboxes')
  async list(
    @CurrentUser() user: Me,
    @Query() query: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AdminSandboxList> {
    response.setHeader('Cache-Control', 'no-store');
    const filter = parseInput(AdminSandboxListQuerySchema, query);
    let organizationId: string | null = filter.organizationId ?? null;
    if (!user.admin) {
      organizationId = selectedOrganization(user, filter.organizationId);
      if (organizationId === null)
        throw apiError(403, 'An organization administrator must list sandboxes', {
          code: 'admin_required',
        });
    }
    return this.sandboxes.list(user.id, organizationId, filter);
  }

  /**
   * Suspends a running sandbox (`sandbox.sleep` barrier, then its compute stops).
   *
   * @param user - Authenticated administrator.
   * @param id - Organization.
   * @param sandboxId - Sandbox.
   * @param request - For the audit origin.
   * @returns Nothing (204) once requested and audited.
   * @throws HttpException 404, 409 `not_running`, `busy` or `unsupported`.
   */
  @Post('api/organizations/:id/sandboxes/:sandboxId/sleep')
  @HttpCode(204)
  sleep(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('sandboxId') sandboxId: string,
    @Req() request: Request,
  ): Promise<void> {
    return this.act(user, id, sandboxId, 'sleep', request);
  }

  /**
   * Wakes a suspended sandbox (or retries a failed wake) on the monitor's next pass.
   *
   * @param user - Authenticated administrator.
   * @param id - Organization.
   * @param sandboxId - Sandbox.
   * @param request - For the audit origin.
   * @returns Nothing (204) once requested and audited.
   * @throws HttpException 404, 409 `not_sleeping`.
   */
  @Post('api/organizations/:id/sandboxes/:sandboxId/wake')
  @HttpCode(204)
  wake(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('sandboxId') sandboxId: string,
    @Req() request: Request,
  ): Promise<void> {
    return this.act(user, id, sandboxId, 'wake', request);
  }

  /**
   * Stops every live session of a sandbox; the sandbox then ends.
   *
   * @param user - Authenticated administrator.
   * @param id - Organization.
   * @param sandboxId - Sandbox.
   * @param request - For the audit origin.
   * @returns Nothing (204) once requested and audited.
   * @throws HttpException 404, 409 `not_running` when it is already stopping.
   */
  @Post('api/organizations/:id/sandboxes/:sandboxId/stop')
  @HttpCode(204)
  stop(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('sandboxId') sandboxId: string,
    @Req() request: Request,
  ): Promise<void> {
    return this.act(user, id, sandboxId, 'stop', request);
  }

  /**
   * Resets a sandbox to a clean image: its container and workspace are
   * replaced by a fresh sandbox from its image for the same sessions, which
   * clone their repository again. Uncommitted and unpushed work is lost.
   *
   * @param user - Authenticated administrator.
   * @param id - Organization.
   * @param sandboxId - Sandbox.
   * @param request - For the audit origin.
   * @returns Nothing (204) once requested and audited.
   * @throws HttpException 404, 409 `busy` or `not_running`, 503 `provider_unavailable`.
   */
  @Post('api/organizations/:id/sandboxes/:sandboxId/reset')
  @HttpCode(204)
  reset(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('sandboxId') sandboxId: string,
    @Req() request: Request,
  ): Promise<void> {
    return this.act(user, id, sandboxId, 'reset', request);
  }

  private act(
    user: Me,
    id: string,
    sandboxId: string,
    action: AdminSandboxAction,
    request: Request,
  ): Promise<void> {
    return this.sandboxes.act(
      user,
      parseInput(IdSchema, id),
      parseInput(IdSchema, sandboxId),
      action,
      this.audit.origin(request),
    );
  }
}
