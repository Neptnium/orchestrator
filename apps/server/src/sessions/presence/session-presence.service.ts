import {
  COMPOSER_LEASE_TTL_MS,
  SESSION_VIEWER_TTL_MS,
  isTerminalSessionStatus,
  type SessionPresence,
} from '@app/protocol';
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'kysely';
import { EVENT_BUS, type EventBus } from '../../bus/event-bus.js';
import { apiError } from '../../common/api-error.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../../db/database.js';
import {
  sessionVisibility,
  sessionWriteForbidden,
} from '../../organizations/resource-membership.js';
import { effectiveAccess } from '../../teams/effective-access.js';

const resource = { kind: 'session', alias: 'sessions' } as const;
const personName = sql<string>`coalesce(users.display_name, split_part(users.email, '@', 1))`.as(
  'name',
);
const databaseTime = sql<Date>`clock_timestamp()`;

function expiresAfter(ms: number) {
  return sql<Date>`clock_timestamp() + ${ms} * interval '1 millisecond'`;
}

function leased(name: string) {
  return apiError(409, `${name} is writing…`, { code: 'composer_leased', holderName: name });
}

/** Stores session presence and serializes composer lease changes in Postgres. */
@Injectable()
export class SessionPresenceService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
  ) {}

  /**
   * Checks current session read access for a stream refresh.
   * @param sessionId - Session id.
   * @param userId - Authenticated user.
   * @returns Whether the session still exists and is visible.
   */
  async canRead(sessionId: string, userId: string): Promise<boolean> {
    return (
      (await this.db
        .selectFrom('sessions')
        .select('id')
        .where('id', '=', sessionId)
        .where(sessionVisibility(userId))
        .executeTakeFirst()) !== undefined
    );
  }

  /**
   * Reads viewers and lease from one authorized snapshot.
   * @param sessionId - Session id.
   * @param userId - Authenticated user.
   * @returns The viewers, lease and takeover eligibility.
   * @throws NotFoundException when the reader cannot see the session.
   */
  async snapshot(sessionId: string, userId: string): Promise<SessionPresence> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (tx) => {
        const session = await this.scope(tx, sessionId, userId, 'visibility');
        const viewers = await tx
          .selectFrom('session_viewers')
          .innerJoin('sessions', 'sessions.id', 'session_viewers.session_id')
          .innerJoin('users', 'users.id', 'session_viewers.user_id')
          .select(['users.id as userId', personName])
          .where('sessions.id', '=', sessionId)
          .where('session_viewers.expires_at', '>', session.asOf)
          .where(effectiveAccess(sql.ref<string>('users.id'), resource).read)
          .distinct()
          .orderBy('name')
          .orderBy('userId')
          .execute();
        const lease = session.sharedComposer ? await this.lease(tx, sessionId) : undefined;
        const active = lease !== undefined && lease.expiresAt > session.asOf;
        return {
          viewers,
          sharedComposer: session.sharedComposer,
          lease:
            lease === undefined
              ? null
              : {
                  userId: lease.userId,
                  name: lease.name,
                  expiresAt: lease.expiresAt.toISOString(),
                  active,
                },
          canTakeOver:
            session.canWrite &&
            lease !== undefined &&
            lease.userId !== userId &&
            (!active || session.canOverride),
          asOf: session.asOf.toISOString(),
        };
      });
  }

  /**
   * Adds or refreshes an authorized viewer's page and removes expired rows for the session.
   * @param sessionId - Session id.
   * @param userId - Authenticated viewer.
   * @param pageId - Browser page id.
   */
  async heartbeat(sessionId: string, userId: string, pageId: string): Promise<void> {
    const changed = await this.db.transaction().execute(async (tx) => {
      const session = await tx
        .selectFrom('sessions')
        .select('id')
        .where('id', '=', sessionId)
        .where(effectiveAccess(userId, resource).read)
        .forKeyShare()
        .executeTakeFirst();
      if (session === undefined) throw new NotFoundException('Session not found');
      const expired = await tx
        .deleteFrom('session_viewers')
        .where('session_id', '=', sessionId)
        .where('expires_at', '<=', databaseTime)
        .executeTakeFirstOrThrow();
      const present = await tx
        .selectFrom('session_viewers')
        .select('user_id')
        .where('session_id', '=', sessionId)
        .where('user_id', '=', userId)
        .where('expires_at', '>', databaseTime)
        .executeTakeFirst();
      await tx
        .insertInto('session_viewers')
        .values({
          session_id: sessionId,
          user_id: userId,
          page_id: pageId,
          expires_at: expiresAfter(SESSION_VIEWER_TTL_MS),
        })
        .onConflict((conflict) =>
          conflict
            .columns(['session_id', 'user_id', 'page_id'])
            .doUpdateSet({ expires_at: expiresAfter(SESSION_VIEWER_TTL_MS) }),
        )
        .execute();
      return present === undefined || expired.numDeletedRows > 0n;
    });
    if (changed) this.changed(sessionId);
  }

  /**
   * Acquires or renews a lease for an eligible writer, optionally auditing an explicit takeover.
   * @param sessionId - Session id.
   * @param userId - Authenticated writer.
   * @param pageId - Browser page id.
   * @param takeover - Audit write when replacing another writer’s live lease.
   * @returns The requesting account's updated snapshot.
   */
  async claim(
    sessionId: string,
    userId: string,
    pageId: string,
    takeover?: (tx: Tx, previousUserId: string) => Promise<unknown>,
  ): Promise<SessionPresence> {
    await this.db.transaction().execute(async (tx) => {
      await this.lockSession(tx, sessionId);
      const session = await this.scope(tx, sessionId, userId);
      if (!session.canWrite) throw sessionWriteForbidden();
      if (!session.sharedComposer) return;
      const current = await this.lease(tx, sessionId, true);
      const other = current?.userId === userId ? undefined : current;
      if (other !== undefined && (takeover === undefined || !session.canOverride)) {
        throw leased(other.name);
      }
      await tx
        .insertInto('session_composer_leases')
        .values({
          session_id: sessionId,
          user_id: userId,
          page_id: pageId,
          expires_at: expiresAfter(COMPOSER_LEASE_TTL_MS),
        })
        .onConflict((conflict) =>
          conflict.column('session_id').doUpdateSet({
            user_id: userId,
            page_id: pageId,
            expires_at: expiresAfter(COMPOSER_LEASE_TTL_MS),
          }),
        )
        .execute();
      if (other !== undefined) await takeover?.(tx, other.userId);
    });
    this.changed(sessionId);
    return this.snapshot(sessionId, userId);
  }

  /**
   * Releases the lease of this page, optionally removing its presence on navigation.
   * @param sessionId - Session id.
   * @param userId - Authenticated user.
   * @param pageId - Browser page id.
   * @param leaving - Remove the page's presence as well.
   */
  async release(sessionId: string, userId: string, pageId: string, leaving = false): Promise<void> {
    const changed = await this.db.transaction().execute(async (tx) => {
      await this.lockSession(tx, sessionId);
      await this.scope(tx, sessionId, userId);
      const lease = await tx
        .deleteFrom('session_composer_leases')
        .where('session_id', '=', sessionId)
        .where('user_id', '=', userId)
        .where('page_id', '=', pageId)
        .executeTakeFirstOrThrow();
      if (!leaving) return lease.numDeletedRows > 0n;
      const viewer = await tx
        .deleteFrom('session_viewers')
        .where('session_id', '=', sessionId)
        .where('user_id', '=', userId)
        .where('page_id', '=', pageId)
        .executeTakeFirstOrThrow();
      return lease.numDeletedRows > 0n || viewer.numDeletedRows > 0n;
    });
    if (changed) this.changed(sessionId);
  }

  /**
   * Refuses interactive prompts and live settings changes held by another writer.
   * @param tx - Command enqueue transaction already holding the session row lock.
   * @param sessionId - Session id.
   * @param userId - Authorized writer sending the command.
   */
  async requireComposer(tx: Tx, sessionId: string, userId: string): Promise<void> {
    const lease = await this.lease(tx, sessionId, true);
    if (lease !== undefined && lease.userId !== userId) throw leased(lease.name);
  }

  private async scope(
    db: DbOrTx,
    sessionId: string,
    userId: string,
    readAccess: 'read' | 'visibility' = 'read',
  ) {
    const access = effectiveAccess(userId, resource);
    const candidate = effectiveAccess(sql.ref<string>('candidate.id'), resource);
    const row = await db
      .selectFrom('sessions')
      .select([
        'status',
        access.write.as('canWrite'),
        sql<boolean>`(${access.owner} or ${access.organizationManager})`.as('canOverride'),
        sql<boolean>`exists (select 1 from users as candidate where ${candidate.write} offset 1)`.as(
          'multipleWriters',
        ),
        databaseTime.as('asOf'),
      ])
      .where('id', '=', sessionId)
      .where(access[readAccess])
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException('Session not found');
    return {
      ...row,
      sharedComposer:
        row.multipleWriters && row.status !== 'stopping' && !isTerminalSessionStatus(row.status),
    };
  }

  private lease(db: DbOrTx, sessionId: string, activeOnly = false) {
    let query = db
      .selectFrom('session_composer_leases')
      .innerJoin('sessions', 'sessions.id', 'session_composer_leases.session_id')
      .innerJoin('users', 'users.id', 'session_composer_leases.user_id')
      .select(['users.id as userId', personName, 'session_composer_leases.expires_at as expiresAt'])
      .where('sessions.id', '=', sessionId)
      .where(effectiveAccess(sql.ref<string>('users.id'), resource).write);
    if (activeOnly) query = query.where('session_composer_leases.expires_at', '>', databaseTime);
    return query.executeTakeFirst();
  }

  private async lockSession(tx: Tx, sessionId: string): Promise<void> {
    const session = await tx
      .selectFrom('sessions')
      .select('id')
      .where('id', '=', sessionId)
      .forUpdate()
      .executeTakeFirst();
    if (session === undefined) throw new NotFoundException('Session not found');
  }

  private changed(sessionId: string): void {
    this.bus.publish('session.presence', { sessionId });
  }
}
