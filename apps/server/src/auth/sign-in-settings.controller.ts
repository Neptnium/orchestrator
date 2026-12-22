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
  type Me,
  SIGN_IN_SETTINGS_PATH,
  type SignInSettings,
  SignInSettingsUpdateSchema,
} from '@app/protocol';
import type { Request } from 'express';
import { AuditService } from '../audit/audit.service.js';
import { parseInput } from '../common/validation.js';
import { DATABASE, type Db } from '../db/database.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { signInArea } from '../settings/areas/sign-in.js';
import { CurrentUser } from './auth.guard.js';
import {
  readInstallationSettingFields,
  saveInstallationSettings,
  settingsUpdateAudit,
} from './installation-setting-page.js';

function requireAdmin(user: Me): void {
  if (user.admin !== true) throw new ForbiddenException('Only an admin can manage sign-in');
}

/**
 * Settings, Sign-in: how long a login lasts ("Stay signed in for"), next to
 * single sign-on. Admins only.
 *
 * @remarks
 * The value lives in the installation settings store (area `signIn`); each
 * login reads it (`openLoginSession`).
 */
@Controller(SIGN_IN_SETTINGS_PATH.slice(1))
export class SignInSettingsController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Reads the settings.
   * @param user - Authenticated user.
   * @returns The login lifetime with its default and where it comes from.
   * @throws ForbiddenException when the user is not an admin.
   */
  @Get()
  @Header('Cache-Control', 'no-store')
  async get(@CurrentUser() user: Me): Promise<SignInSettings> {
    requireAdmin(user);
    return this.read();
  }

  /**
   * Changes the login lifetime; `null` puts it back to its default. Logins
   * already open keep their expiry.
   * @param user - Authenticated user.
   * @param body - `SignInSettingsUpdate`.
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
  ): Promise<SignInSettings> {
    requireAdmin(user);
    const { sessionHours } = parseInput(SignInSettingsUpdateSchema, body);
    const changes = [{ key: 'signIn.sessionHours', value: sessionHours }] as const;
    const audit = settingsUpdateAudit(user, this.audit.origin(request), changes);
    await this.db.transaction().execute(async (tx) => {
      await saveInstallationSettings(tx, user.id, changes);
      await this.audit.recordIn(tx, audit);
    });
    return this.read();
  }

  private async read(): Promise<SignInSettings> {
    const fields = await readInstallationSettingFields(this.db, signInArea.fromConfig(this.config));
    return { sessionHours: fields['signIn.sessionHours'] };
  }
}
