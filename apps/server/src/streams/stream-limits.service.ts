import { randomUUID } from 'node:crypto';
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { Response } from 'express';
import { sql } from 'kysely';
import type { AuthedRequest } from '../auth/auth.guard.js';
import { apiError } from '../common/api-error.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { ServerInstances } from '../instances/server-instances.service.js';

const LEASE_MS = 90_000;
const RENEW_MS = 30_000;
// Close locally before a peer can reuse an expired reservation.
const LOCAL_MS = 85_000;

/** HTTP response or upgraded socket managed by a stream lease. */
export interface StreamConnection {
  destroyed: boolean;
  once(event: 'close', listener: () => void): unknown;
  destroy(): unknown;
}

/** The stream cap reached by a new connection and the configured maximum. */
export interface StreamLimitRefusal {
  scope: 'user' | 'token';
  limit: number;
}

interface Lease {
  connection: StreamConnection;
  timeout: NodeJS.Timeout;
  renewAfter: number;
}

/** Shares stream admission in Postgres and keeps only local connection handles in memory. */
@Injectable()
export class StreamLimits implements OnModuleDestroy {
  private readonly connections = new Map<string, Lease>();
  private timer: NodeJS.Timeout | undefined;
  private renewing = false;
  private closed = false;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ServerInstances) private readonly servers: ServerInstances,
  ) {}

  /**
   * Reserves a stream before sending headers or upgrading the socket.
   * The close event releases it, and an expired reservation closes the connection.
   * @param userId - Authenticated account common to browser and API credentials.
   * @param tokenId - Personal access token ID, when the request uses one.
   * @param connection - Response or upgrade socket to track.
   * @returns The exhausted limit, or null when capacity is available.
   */
  async admit(
    userId: string,
    tokenId: string | null,
    connection: StreamConnection,
  ): Promise<StreamLimitRefusal | null> {
    const id = randomUUID();
    let deadline = 0;
    const refusal = await this.db.transaction().execute(async (tx) => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${`orch.streams:${userId}`}, 0))`.execute(
        tx,
      );
      const {
        rows: [counts],
      } = await sql<{ total: number; token: number }>`
        select count(*)::int as total, count(*) filter (where token_id = ${tokenId})::int as token
        from stream_leases where user_id = ${userId} and expires_at > statement_timestamp()
      `.execute(tx);
      if (counts === undefined) throw new Error('Missing stream counts');
      const { perUser, perToken } = this.config.streamLimits;
      if (counts.total >= perUser) return { scope: 'user', limit: perUser } as const;
      if (tokenId !== null && counts.token >= perToken)
        return { scope: 'token', limit: perToken } as const;
      if (connection.destroyed || this.closed) {
        connection.destroy();
        return null;
      }
      deadline = performance.now() + LOCAL_MS;
      await tx
        .insertInto('stream_leases')
        .values({
          id,
          user_id: userId,
          token_id: tokenId,
          server_id: this.servers.id,
          expires_at: sql<Date>`clock_timestamp() + ${LEASE_MS} * interval '1 millisecond'`,
        })
        .execute();
      return null;
    });
    if (refusal !== null || deadline === 0) return refusal;
    if (connection.destroyed || this.closed || performance.now() >= deadline) {
      connection.destroy();
      await this.release(id);
      return null;
    }
    const timer = this.expire(connection, deadline);
    this.connections.set(id, {
      connection,
      timeout: timer,
      renewAfter: performance.now() + RENEW_MS,
    });
    connection.once('close', () => void this.release(id));
    this.scheduleRenewal();
    return null;
  }

  /**
   * Wraps admission for an authenticated SSE response.
   * @param request - Request that passed the authentication guard.
   * @param response - Response for the stream.
   * @param userId - Authenticated account.
   * @throws HttpException with status 429 when the user or token is at capacity.
   */
  async admitSse(request: AuthedRequest, response: Response, userId: string): Promise<void> {
    const refusal = await this.admit(userId, request.bearerTokenId ?? null, response);
    if (refusal === null) return;
    if (!response.destroyed) response.setHeader('Retry-After', '5');
    throw apiError(429, `The ${refusal.scope} stream limit (${refusal.limit}) is full`, {
      code: 'stream_limit_reached',
      ...refusal,
    });
  }

  /** Ends local streams when the app shuts down. Its registry row owns their leases. */
  onModuleDestroy(): void {
    this.closed = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    for (const { connection, timeout } of this.connections.values()) {
      clearTimeout(timeout);
      connection.destroy();
    }
  }

  private expire(connection: StreamConnection, deadline: number): NodeJS.Timeout {
    return setTimeout(
      () => connection.destroy(),
      Math.max(0, deadline - performance.now()),
    ).unref();
  }

  private async release(id: string): Promise<void> {
    clearTimeout(this.connections.get(id)?.timeout);
    this.connections.delete(id);
    if (this.connections.size === 0 && this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.closed) return;
    // The reservation expires even if the close races a database outage.
    await this.db
      .deleteFrom('stream_leases')
      .where('id', '=', id)
      .execute()
      .catch(() => undefined);
  }

  private scheduleRenewal(): void {
    if (this.closed || this.connections.size === 0 || this.timer !== undefined || this.renewing)
      return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.renewing = true;
      void this.renew().finally(() => {
        this.renewing = false;
        this.scheduleRenewal();
      });
      // Allow for millisecond rounding when comparing to renewAfter.
    }, RENEW_MS + 1).unref();
  }

  private async renew(): Promise<void> {
    const now = performance.now();
    const ids = [...this.connections]
      .filter(([, lease]) => lease.renewAfter <= now)
      .map(([id]) => id);
    if (ids.length === 0) return;
    const deadline = now + LOCAL_MS;
    try {
      const updated = await this.db
        .updateTable('stream_leases')
        .set({ expires_at: sql<Date>`clock_timestamp() + ${LEASE_MS} * interval '1 millisecond'` })
        .where('server_id', '=', this.servers.id)
        .where(sql<boolean>`id = any(${ids}::uuid[])`)
        .where('expires_at', '>', sql<Date>`clock_timestamp()`)
        .returning('id')
        .execute();
      const renewed = new Set(updated.map(({ id }) => id));
      const renewAfter = performance.now() + RENEW_MS;
      for (const id of ids) {
        const lease = this.connections.get(id);
        if (lease === undefined || lease.connection.destroyed) continue;
        if (!renewed.has(id)) lease.connection.destroy();
        else {
          clearTimeout(lease.timeout);
          lease.timeout = this.expire(lease.connection, deadline);
          lease.renewAfter = renewAfter;
        }
      }
    } catch {
      // Keep the existing close deadlines when the database cannot renew.
    }
  }
}
