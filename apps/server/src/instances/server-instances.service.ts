import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { Inject, Injectable } from '@nestjs/common';
import { type RawBuilder, sql } from 'kysely';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';

/** How often a server refreshes its heartbeat. */
export const SERVER_HEARTBEAT_MS = 5_000;
/** A server whose heartbeat is older than this is gone: its runners are released. */
export const SERVER_GONE_AFTER_SECONDS = 30;
/** Rows of servers gone for this long are deleted. */
const FORGET_AFTER_SECONDS = 3600;

/**
 * The running servers of the installation (`server_instances`): this
 * server's identity, its heartbeat, and where the server holding a
 * sandbox's runner can be reached.
 *
 * @remarks
 * Each process start is a new server with a random id. It registers before
 * it listens, refreshes its heartbeat every {@link SERVER_HEARTBEAT_MS}, and
 * deletes its row when it stops; a server that stopped without doing so is
 * gone once its heartbeat is {@link SERVER_GONE_AFTER_SECONDS} old.
 * `ORCH_INSTANCE_ID` names the installation, shared by all its servers;
 * this id names one server.
 */
@Injectable()
export class ServerInstances {
  /** This server's id. */
  readonly id = randomUUID();
  private url: string | null;
  private previewUrl: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private beating: Promise<void> | null = null;
  private readonly rejoined: (() => void)[] = [];
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('servers');
    this.url = config.internalUrl;
  }

  /**
   * Registers this server and starts its heartbeat. Warns when other servers
   * of the installation are running while this one is configured for a
   * single server (in-memory bus, local blob store).
   *
   * @returns When the row is written.
   */
  async register(): Promise<void> {
    await this.write();
    const others = await this.liveServers();
    if (others.length > 0) {
      const single = [
        ...(this.config.eventBus.kind === 'memory'
          ? ['in-memory event bus: set ORCH_REDIS_URL']
          : []),
        ...(this.config.blob.store === 'local' ? ['local blob store: set ORCH_S3_BUCKET'] : []),
      ];
      if (single.length > 0) {
        this.logger.error(
          'other servers of this installation are running, but this one is set up for a single server',
          {
            servers: others.length + 1,
            settings: single,
          },
        );
      }
    }
    this.timer = setInterval(() => {
      this.beating ??= this.heartbeat().finally(() => {
        this.beating = null;
      });
    }, SERVER_HEARTBEAT_MS);
    this.timer.unref();
  }

  /**
   * Records the URL the other servers reach this one at, once it listens:
   * `ORCH_INTERNAL_URL`; else the listening address and port, or the host
   * name for a server listening on every address.
   *
   * @param port - The port the HTTP server listens on.
   * @param previewPort - The port its preview listener uses.
   * @returns When the row is updated.
   */
  async listening(port: number, previewPort?: number): Promise<void> {
    const host = this.config.listenHost;
    const reachable =
      host === '0.0.0.0' || host === '::' || host === ''
        ? hostname()
        : host.includes(':')
          ? `[${host}]`
          : host;
    this.url ??= `http://${reachable}:${port.toString()}`;
    if (previewPort !== undefined) {
      const url = new URL(this.url);
      this.previewUrl = `http://${url.hostname}:${previewPort}`;
    }
    await this.db
      .updateTable('server_instances')
      .set({ url: this.url, preview_url: this.previewUrl })
      .where('id', '=', this.id)
      .execute();
  }

  /**
   * Calls a function each time this server finds it was taken for gone (its
   * row deleted, or its previous heartbeat already stale), so its runners
   * may have been released: what it still holds is recorded again.
   *
   * @param handler - The function.
   */
  onRejoin(handler: () => void): void {
    this.rejoined.push(handler);
  }

  /**
   * Finds the server holding a sandbox's runner, when it is another live one.
   *
   * @param sandboxId - The sandbox, or null.
   * @param preview - Resolve the dedicated preview listener.
   * @returns Its base URL, or null: no runner, this server, a server gone, or
   *   one that does not listen yet.
   */
  async runnerServer(sandboxId: string | null, preview = false): Promise<string | null> {
    if (sandboxId === null) return null;
    const address = preview ? 'i.preview_url' : 'i.url';
    const row = await this.db
      .selectFrom('sandboxes as s')
      .innerJoin('server_instances as i', 'i.id', 's.runner_server_id')
      .select(`${address} as url`)
      .where('s.id', '=', sandboxId)
      .where('s.runner_connected', '=', true)
      .where('i.id', '<>', this.id)
      .where(address, 'is not', null)
      .where('i.heartbeat_at', '>', goneBefore())
      .executeTakeFirst();
    return row?.url ?? null;
  }

  /**
   * Stops the heartbeat and deletes this server's row: the other servers
   * release its runners at their next pass.
   *
   * @returns When the row is deleted (a failure is logged).
   */
  async stop(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    await this.beating;
    try {
      await this.db.deleteFrom('server_instances').where('id', '=', this.id).execute();
    } catch (error) {
      this.logger.warn('could not remove this server from the registry', { error: String(error) });
    }
  }

  /**
   * Refreshes the heartbeat, forgets old rows, and records this server's
   * runners again when it was taken for gone: its row was deleted, or its
   * previous heartbeat was already old enough for the other servers to
   * release its runners (a pause, a database outage).
   */
  private async heartbeat(): Promise<void> {
    try {
      // The previous heartbeat, read in the same statement as the update.
      const { rows } = await sql<{ stale: boolean }>`
        with previous as (select heartbeat_at from server_instances where id = ${this.id})
        update server_instances set heartbeat_at = now() where id = ${this.id}
        returning (select heartbeat_at from previous) <= ${goneBefore()} as stale
      `.execute(this.db);
      const row = rows[0];
      if (row === undefined) await this.write();
      if (row === undefined || row.stale) {
        this.logger.warn('this server was taken for gone; recording its runners again');
        for (const handler of this.rejoined) handler();
      }
      await this.db
        .deleteFrom('server_instances')
        .where(
          'heartbeat_at',
          '<',
          sql<Date>`now() - make_interval(secs => ${FORGET_AFTER_SECONDS})`,
        )
        .execute();
    } catch (error) {
      this.logger.warn('server heartbeat failed', { error: String(error) });
    }
  }

  /** Inserts (or refreshes) this server's row. */
  private async write(): Promise<void> {
    await this.db
      .insertInto('server_instances')
      .values({ id: this.id, url: this.url, preview_url: this.previewUrl })
      .onConflict((conflict) =>
        conflict.column('id').doUpdateSet({
          url: this.url,
          preview_url: this.previewUrl,
          heartbeat_at: sql<Date>`now()`,
        }),
      )
      .execute();
  }

  /**
   * Lists the other live servers.
   *
   * @returns Their ids.
   */
  private async liveServers(): Promise<string[]> {
    const rows = await this.db
      .selectFrom('server_instances')
      .select('id')
      .where('id', '<>', this.id)
      .where('heartbeat_at', '>', goneBefore())
      .execute();
    return rows.map((row) => row.id);
  }
}

/**
 * The heartbeat time before which a server is gone.
 *
 * @returns The SQL time.
 */
export function goneBefore(): RawBuilder<Date> {
  return sql<Date>`now() - make_interval(secs => ${SERVER_GONE_AFTER_SECONDS})`;
}
