import { Body, Controller, ForbiddenException, Get, Header, Inject, Put } from '@nestjs/common';
import {
  type Me,
  MODEL_ROUTING_SETTINGS_PATH,
  type ModelRoutingSettings,
  ModelRoutingSettingsSchema,
} from '@app/protocol';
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
  constructor(@Inject(DATABASE) private readonly db: Db) {}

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
   * @returns Persisted instance settings.
   */
  @Put()
  @Header('Cache-Control', 'no-store')
  put(@CurrentUser() user: Me, @Body() body: unknown): Promise<ModelRoutingSettings> {
    requireAdmin(user);
    return writeModelRouting(this.db, null, parseInput(ModelRoutingSettingsSchema, body));
  }
}
