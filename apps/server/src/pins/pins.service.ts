import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { PinKind, ReorderPins, SidebarPins } from '@app/protocol';
import { sql } from 'kysely';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import { projectMembership, sessionMembership } from '../organizations/resource-membership.js';
import { toSessionSummary } from '../sessions/mappers.js';
import { selectSessions } from '../sessions/session-query.js';

/** Database access for the sidebar's personal pins. */
@Injectable()
export class PinsService {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  /**
   * Lists the caller's active, visible pins from one database snapshot.
   *
   * @param userId - Caller.
   * @param organizationId - Selected organization.
   * @returns Pin metadata and enough session summaries to render every visible pin.
   */
  list(userId: string, organizationId: string): Promise<SidebarPins> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (tx) => {
        const rows = await this.visible(tx, userId, organizationId).execute();
        const ids = rows.filter((row) => row.kind === 'session').map((row) => row.resource_id);
        const sessions =
          ids.length === 0
            ? []
            : await selectSessions(tx, userId).where('sessions.id', 'in', ids).execute();
        return {
          pins: rows.map((row) => ({
            kind: row.kind,
            id: row.resource_id,
            pinnedAt: row.pinned_at.toISOString(),
            position: row.position,
          })),
          sessions: sessions.map(toSessionSummary),
        };
      });
  }

  /**
   * Runs a write under a transaction-scoped lock shared by all of the caller's pin mutations.
   *
   * @param userId - Caller.
   * @param write - Work to run after taking the lock.
   * @returns Result of the committed write.
   */
  write<T>(userId: string, write: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction().execute(async (tx) => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${'user_pins:' + userId}, 0))`.execute(
        tx,
      );
      return write(tx);
    });
  }

  /**
   * Pins or unpins one readable resource, idempotently.
   *
   * @param tx - Transaction holding the caller's pin lock.
   * @param userId - Caller.
   * @param organizationId - Selected organization.
   * @param kind - Resource kind.
   * @param id - Resource id.
   * @param pinned - Desired pin state.
   * @throws NotFoundException when the resource is missing or inaccessible.
   */
  async setIn(
    tx: Tx,
    userId: string,
    organizationId: string,
    kind: PinKind,
    id: string,
    pinned: boolean,
  ): Promise<void> {
    const resource =
      kind === 'project'
        ? await tx
            .selectFrom('projects')
            .select('id')
            .where('id', '=', id)
            .where('organization_id', '=', organizationId)
            .where(projectMembership(userId))
            .forKeyShare()
            .executeTakeFirst()
        : await tx
            .selectFrom('sessions')
            .select('id')
            .where('id', '=', id)
            .where(sessionMembership(userId, organizationId))
            .where((eb) => eb.or([eb('role', '<>', 'orchestrator'), eb('project_id', 'is', null)]))
            .forKeyShare()
            .executeTakeFirst();
    if (resource === undefined) throw new NotFoundException('Resource not found');

    if (pinned) {
      await tx
        .insertInto('user_pins')
        .values({
          user_id: userId,
          organization_id: organizationId,
          project_id: kind === 'project' ? id : null,
          session_id: kind === 'session' ? id : null,
        })
        .onConflict((conflict) => conflict.columns(['user_id', 'kind', 'resource_id']).doNothing())
        .execute();
    } else {
      await tx
        .deleteFrom('user_pins')
        .where('user_id', '=', userId)
        .where('organization_id', '=', organizationId)
        .where('kind', '=', kind)
        .where('resource_id', '=', id)
        .execute();
    }
  }

  /**
   * Persists the order of the caller's current pins in one group.
   *
   * @param userId - Caller.
   * @param organizationId - Selected organization.
   * @param order - Every visible pin in the group, in the desired order.
   * @returns When the order has been saved.
   * @throws ConflictException when the group has changed.
   */
  reorder(userId: string, organizationId: string, order: ReorderPins): Promise<void> {
    return this.write(userId, async (tx) => {
      let group = this.visible(tx, userId, organizationId).where('user_pins.kind', '=', order.kind);
      if (order.kind === 'session') {
        group = group.where(
          'sessions.project_id',
          order.projectId === null ? 'is' : '=',
          order.projectId,
        );
      }
      const current = new Set((await group.execute()).map((row) => row.resource_id));
      const ids = order.ids.map((id) => id.toLowerCase());
      if (current.size !== ids.length || ids.some((id) => !current.has(id))) {
        throw new ConflictException('Pinned items changed. Try again.');
      }
      await sql`
        update user_pins
        set position = ranked.ordinality - 1
        from unnest(${ids}::uuid[]) with ordinality as ranked(id, ordinality)
        where user_pins.user_id = ${userId}
          and user_pins.organization_id = ${organizationId}
          and user_pins.kind = ${order.kind}
          and user_pins.resource_id = ranked.id
      `.execute(tx);
    });
  }

  private visible(db: DbOrTx, userId: string, organizationId: string) {
    return db
      .selectFrom('user_pins')
      .leftJoin('sessions', 'sessions.id', 'user_pins.session_id')
      .leftJoin('projects', (join) =>
        join.on((eb) =>
          eb('projects.id', '=', eb.fn.coalesce('user_pins.project_id', 'sessions.project_id')),
        ),
      )
      .where('user_pins.user_id', '=', userId)
      .where('user_pins.organization_id', '=', organizationId)
      .where('projects.archived_at', 'is', null)
      .where('sessions.archived_at', 'is', null)
      .where((eb) =>
        eb.or([
          eb.and([
            eb('user_pins.kind', '=', 'project'),
            eb('projects.organization_id', '=', organizationId),
            projectMembership(userId),
          ]),
          eb.and([
            eb('user_pins.kind', '=', 'session'),
            eb.or([
              eb('sessions.role', '<>', 'orchestrator'),
              eb('sessions.project_id', 'is', null),
            ]),
            sessionMembership(userId, organizationId),
          ]),
        ]),
      )
      .select([
        'user_pins.kind',
        'user_pins.resource_id',
        'user_pins.pinned_at',
        'user_pins.position',
      ])
      .orderBy('user_pins.pinned_at', 'desc')
      .orderBy('user_pins.resource_id');
  }
}
