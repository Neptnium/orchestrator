import { Controller, Get, Inject } from '@nestjs/common';
import type { DriverInfo } from '@app/protocol';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { driverAvailability } from './drivers.js';

/** Lists the agent drivers sessions can use. */
@Controller('api/drivers')
export class DriversController {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /**
   * Lists drivers with their availability on this server.
   *
   * @returns One entry per driver.
   */
  @Get()
  list(): DriverInfo[] {
    return driverAvailability(this.config);
  }
}
