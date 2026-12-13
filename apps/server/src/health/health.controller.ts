import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { sql } from 'kysely';
import { Public } from '../auth/auth.guard.js';
import { DATABASE, type Db, MIGRATIONS } from '../db/database.js';

/** Longest the readiness check waits for Postgres before answering 503. */
export const READINESS_TIMEOUT_MS = 2_000;

/** Body of a successful probe. */
export interface HealthStatus {
  /** Always `ok`; a failed probe answers 503 instead. */
  status: 'ok';
}

/**
 * Liveness and readiness probes, public (a probe has no login).
 *
 * @remarks
 * - `GET /api/health/live`: the process answers HTTP. Never touches the
 *   database, so a Postgres outage does not make an orchestrator restart a
 *   server that would recover on its own.
 * - `GET /api/health/ready`: the server can serve: Postgres answers within
 *   {@link READINESS_TIMEOUT_MS} and every migration this build knows is
 *   applied. The compose healthcheck uses it.
 * - `GET /api/health`: the readiness check, kept for existing clients.
 */
@Controller('api/health')
export class HealthController {
  private readonly migrations = Object.keys(MIGRATIONS);

  constructor(@Inject(DATABASE) private readonly db: Db) {}

  /**
   * Readiness, under its former path.
   *
   * @returns `{ status: 'ok' }`.
   * @throws ServiceUnavailableException when the server is not ready.
   */
  @Public()
  @Get()
  async check(): Promise<HealthStatus> {
    return this.ready();
  }

  /**
   * Liveness: answers as long as the process serves HTTP.
   *
   * @returns `{ status: 'ok' }`.
   */
  @Public()
  @Get('live')
  live(): HealthStatus {
    return { status: 'ok' };
  }

  /**
   * Readiness: Postgres answers and the schema is migrated.
   *
   * @returns `{ status: 'ok' }`.
   * @throws ServiceUnavailableException when Postgres is unreachable, slow,
   *   or a migration of this build is not applied.
   */
  @Public()
  @Get('ready')
  async ready(): Promise<HealthStatus> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        resolve('timeout');
      }, READINESS_TIMEOUT_MS);
    });
    let pending: string[] | 'timeout';
    try {
      pending = await Promise.race([this.pendingMigrations(), timeout]);
    } catch {
      throw new ServiceUnavailableException('Database unavailable');
    } finally {
      clearTimeout(timer);
    }
    if (pending === 'timeout') throw new ServiceUnavailableException('Database unavailable');
    if (pending.length > 0) throw new ServiceUnavailableException('Database migrations pending');
    return { status: 'ok' };
  }

  /**
   * Lists the migrations of this build that the database does not have.
   *
   * @returns Their names; empty when the schema is up to date.
   * @throws Error when the database cannot be queried.
   */
  private async pendingMigrations(): Promise<string[]> {
    const { rows } = await sql<{ name: string | null }>`
      select to_regclass('kysely_migration')::text as name
    `.execute(this.db);
    if (rows[0]?.name === null || rows[0]?.name === undefined) return this.migrations;
    const applied = await sql<{ name: string }>`select name from kysely_migration`.execute(this.db);
    const names = new Set(applied.rows.map(({ name }) => name));
    return this.migrations.filter((name) => !names.has(name));
  }
}
