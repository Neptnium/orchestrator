import { Controller, Get, Inject } from '@nestjs/common';
import type { DriverInfo, Me } from '@app/protocol';
import { CurrentUser } from '../auth/auth.guard.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { driverAvailability } from './drivers.js';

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
  async list(@CurrentUser() user: Me): Promise<DriverInfo[]> {
    const reports = await this.db
      .selectFrom('driver_model_catalogs')
      .select(['driver', 'models'])
      .where('user_id', '=', user.id)
      .execute();
    const catalogs = new Map(reports.map(({ driver, models }) => [driver, models]));
    return driverAvailability(this.config).map((driver) => {
      const models = catalogs.get(driver.id);
      return models === undefined ? driver : { ...driver, models, modelsSource: 'reported' };
    });
  }
}
