import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { PRODUCT_VERSION } from '@app/protocol';
import type pg from 'pg';
import { Public } from '../auth/auth.guard.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { migrationProvider } from '../db/migration-provider.js';
import { withShortLivedClient } from '../db/short-lived-client.js';

/** Longest the readiness check waits for Postgres before answering 503. */
export const READINESS_TIMEOUT_MS = 2_000;

/** Body of a successful probe. */
export interface HealthStatus {
  /** Always `ok`; a failed probe answers 503 instead. */
  status: 'ok';
}

/** Liveness probe with the semantic version of the process that answered. */
export interface LiveStatus extends HealthStatus {
  /** Product version embedded at build time. */
  version: string;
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
 *   applied. The compose healthcheck uses it. Probes share one database
 *   check at a time. The check opens a connection of its own, never one of
 *   the pool the application's requests use, and every step is bounded:
 *   connecting (the handshake included) and each query take at most
 *   {@link READINESS_TIMEOUT_MS} (Postgres cancels a query waiting on a lock
 *   by then), and the whole check twice that (`withShortLivedClient`). So
 *   probes never pile up, and a database that stalled and answers again is
 *   seen as ready at the next probe.
 * - `GET /api/health`: the readiness check, kept for existing clients.
 */
@Controller('api/health')
export class HealthController {
  /** The database check in progress, which every probe arriving meanwhile waits for. */
  private checking: Promise<string[]> | null = null;

  private readonly databaseUrl: string;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.databaseUrl = config.databaseUrl;
  }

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
   * @returns The successful probe and this server's version.
   */
  @Public()
  @Get('live')
  live(): LiveStatus {
    return { status: 'ok', version: PRODUCT_VERSION };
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
      this.checking ??= this.pendingMigrations().finally(() => {
        this.checking = null;
      });
      pending = await Promise.race([this.checking, timeout]);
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
  private pendingMigrations(): Promise<string[]> {
    return withShortLivedClient(this.databaseUrl, READINESS_TIMEOUT_MS, (client) =>
      this.readPending(client),
    );
  }

  /**
   * Compares the applied migrations with this build's.
   *
   * @param client - A connected client.
   * @returns The names of the migrations not applied.
   */
  private async readPending(client: pg.ClientBase): Promise<string[]> {
    const migrations = Object.keys(await migrationProvider.getMigrations());
    const table = await client.query<{ name: string | null }>(
      "select to_regclass('kysely_migration')::text as name",
    );
    if (table.rows[0]?.name === null || table.rows[0]?.name === undefined) return migrations;
    const applied = await client.query<{ name: string }>('select name from kysely_migration');
    const names = new Set(applied.rows.map(({ name }) => name));
    return migrations.filter((name) => !names.has(name));
  }
}
