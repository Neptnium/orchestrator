import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Inject,
  Patch,
  Req,
} from '@nestjs/common';
import {
  AGENTS_SETTINGS_PATH,
  type AgentsSettings,
  AgentsSettingsUpdateSchema,
  type Me,
} from '@app/protocol';
import type { Request } from 'express';
import { AuditService } from '../audit/audit.service.js';
import { CurrentUser } from '../auth/auth.guard.js';
import {
  type InstallationSettingChange,
  readInstallationSettingFields,
  saveInstallationSettings,
  settingsUpdateAudit,
} from '../auth/installation-setting-page.js';
import { parseInput } from '../common/validation.js';
import { DATABASE, type Db } from '../db/database.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { agentsArea } from '../settings/areas/agents.js';

function requireAdmin(user: Me): void {
  if (user.admin !== true) {
    throw new ForbiddenException('Only an admin can manage agents and models');
  }
}

/**
 * Settings, Agents and models: whether real agents must go through the
 * model gateway, and the address of each direct provider. Admins only.
 *
 * @remarks
 * The values live in the installation settings store (area `agents`); the
 * session, credential and gateway code reads them from there at each use.
 */
@Controller(AGENTS_SETTINGS_PATH.slice(1))
export class AgentsSettingsController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Reads the settings.
   * @param user - Authenticated user.
   * @returns Each setting with its default and where its value comes from.
   * @throws ForbiddenException when the user is not an admin.
   */
  @Get()
  @Header('Cache-Control', 'no-store')
  async get(@CurrentUser() user: Me): Promise<AgentsSettings> {
    requireAdmin(user);
    return this.read();
  }

  /**
   * Changes some of the settings; `null` puts one back to its default.
   * @param user - Authenticated user.
   * @param body - `AgentsSettingsUpdate`.
   * @param request - HTTP request, for the audit event's origin.
   * @returns The settings after the change.
   * @throws ForbiddenException when the user is not an admin.
   * @throws BadRequestException when the body is invalid.
   */
  @Patch()
  @Header('Cache-Control', 'no-store')
  async update(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<AgentsSettings> {
    requireAdmin(user);
    const update = parseInput(AgentsSettingsUpdateSchema, body);
    const changes: InstallationSettingChange[] = [];
    if (update.gatewayOnly !== undefined)
      changes.push({ key: 'agents.gatewayOnly', value: update.gatewayOnly });
    if (update.anthropicBaseUrl !== undefined)
      changes.push({ key: 'agents.anthropicBaseUrl', value: update.anthropicBaseUrl });
    if (update.openaiBaseUrl !== undefined)
      changes.push({ key: 'agents.openaiBaseUrl', value: update.openaiBaseUrl });
    const audit = settingsUpdateAudit(user, this.audit.origin(request), changes);
    await this.db.transaction().execute(async (tx) => {
      await saveInstallationSettings(tx, user.id, changes);
      await this.audit.recordIn(tx, audit);
    });
    return this.read();
  }

  private async read(): Promise<AgentsSettings> {
    const fields = await readInstallationSettingFields(this.db, agentsArea.fromConfig(this.config));
    return {
      gatewayOnly: fields['agents.gatewayOnly'],
      anthropicBaseUrl: fields['agents.anthropicBaseUrl'],
      openaiBaseUrl: fields['agents.openaiBaseUrl'],
    };
  }
}
