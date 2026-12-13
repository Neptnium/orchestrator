import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Inject,
  Put,
  Req,
} from '@nestjs/common';
import {
  type Me,
  MODEL_ROUTING_SETTINGS_PATH,
  type ModelRoutingSettings,
  ModelRoutingSettingsSchema,
} from '@app/protocol';
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { DATABASE, type Db } from '../db/database.js';
import { readModelRouting, writeModelRouting } from './model-routing-settings.js';

function requireAdmin(user: Me): void {
  if (user.admin !== true) throw new ForbiddenException('Only an admin can manage model routing');
}

/** Instance model routing and residency settings, available to authenticated admins. */
@Controller(MODEL_ROUTING_SETTINGS_PATH)
export class ModelRoutingController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Reads the current instance settings.
   * @param user - Authenticated user.
   * @returns Current instance settings.
   */
  @Get()
  @Header('Cache-Control', 'no-store')
  async get(@CurrentUser() user: Me): Promise<ModelRoutingSettings> {
    requireAdmin(user);
    return (await readModelRouting(this.db, null)).instance;
  }

  /**
   * Replaces the instance's settings atomically.
   * @param user - Authenticated user.
   * @param body - Complete settings document.
   * @param request - HTTP request for audit attribution.
   * @returns Persisted instance settings.
   */
  @Put()
  @Header('Cache-Control', 'no-store')
  put(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<ModelRoutingSettings> {
    requireAdmin(user);
    const settings = parseInput(ModelRoutingSettingsSchema, body);
    return this.audit.audited(
      {
        action: 'model_routing.update',
        actor: userActor(user),
        target: { kind: 'instance', id: null },
        origin: this.audit.origin(request),
        metadata: { fields: Object.keys(settings) },
      },
      () => writeModelRouting(this.db, null, settings),
    );
  }
}
