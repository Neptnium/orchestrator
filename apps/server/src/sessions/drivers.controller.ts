import { Controller, Get, Inject } from '@nestjs/common';
import type { DriverInfo, Me } from '@app/protocol';
import { CurrentUser } from '../auth/auth.guard.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { readDriverCatalog } from './drivers.js';

/** Lists the agent drivers sessions can use. */
@Controller('api/drivers')
export class DriversController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly db: Db,
  ) {}

  /**
   * Lists drivers with their availability and the authenticated user's model catalogs.
   *
   * @param user - Authenticated user.
   * @returns One entry per driver.
   */
  @Get()
  list(@CurrentUser() user: Me): Promise<DriverInfo[]> {
    return readDriverCatalog(this.db, this.config, user.id);
  }
}
