import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { sql } from 'kysely';
import { Public } from '../auth/auth.guard.js';
import { DATABASE, type Db } from '../db/database.js';

/** Liveness and readiness probe. */
@Controller('api/health')
export class HealthController {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  /**
   * Reports whether the server can reach Postgres.
   *
   * @returns `{ status: 'ok' }`.
   * @throws ServiceUnavailableException when the database is unreachable.
   */
  @Public()
  @Get()
  async check(): Promise<{ status: 'ok' }> {
    try {
      await sql`select 1`.execute(this.db);
    } catch {
      throw new ServiceUnavailableException('Database unavailable');
    }
    return { status: 'ok' };
  }
}
