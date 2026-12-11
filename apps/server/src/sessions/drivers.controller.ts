import { Controller, Get, Inject } from '@nestjs/common';
import type { DriverInfo } from '@app/protocol';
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
   * Lists drivers with their availability on this server.
   *
   * @returns One entry per driver.
   */
  @Get()
  async list(): Promise<DriverInfo[]> {
    const reports = await this.db.selectFrom('driver_model_catalogs').selectAll().execute();
    const catalogs = new Map(reports.map(({ driver, models }) => [driver, models]));
    return driverAvailability(this.config).map((driver) => {
      const models = catalogs.get(driver.id);
      return models === undefined ? driver : { ...driver, models, modelsSource: 'reported' };
    });
  }
}
