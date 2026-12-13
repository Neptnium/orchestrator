import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DATA_DELETION_GRACE_DAYS, type Me } from '@app/protocol';
import { sql } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { type AuditOrigin, userActor } from '../audit/audit-record.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import { authorizeData, type DataScope, lockLifecycle } from './data-scope.js';

/** Requests and cancels grace-period deletion for an account or organization. */
@Injectable()
export class DataDeletion {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Sets a deletion deadline once, or cancels that deadline before erasure starts.
   * @param user - Authenticated account.
   * @param scope - Organization id or null to delete the caller's account.
   * @param scheduled - True to schedule, false to cancel.
   * @param origin - Source of the request when available.
   */
  async set(
    user: Me,
    scope: DataScope,
    scheduled: boolean,
    origin: AuditOrigin | null = null,
  ): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await lockLifecycle(tx);
      await authorizeData(tx, user, scope, 'organization.delete');
      if (scope === null && scheduled) await lockAccountOrganizations(tx, user.id);
      const table = scope === null ? 'users' : 'organizations';
      const id = scope ?? user.id;
      const row = await tx
        .selectFrom(table)
        .select('delete_at')
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (row === undefined) throw new NotFoundException();
      if ((row.delete_at !== null) === scheduled) return;
      if (scheduled && scope === null) await checkAccountDeletion(tx, user.id);
      await tx
        .updateTable(table)
        .set({
          delete_at: scheduled
            ? sql<Date>`now() + make_interval(days => ${DATA_DELETION_GRACE_DAYS})`
            : null,
        })
        .where('id', '=', id)
        .execute();
      await this.audit.recordIn(tx, {
        action: scheduled ? 'data.deletion.schedule' : 'data.deletion.cancel',
        actor: userActor(user),
        target: { kind: scope === null ? 'user' : 'organization', id },
        organizationId: scope,
        origin,
        outcome: 'success',
      });
    });
  }
}

/**
 * Locks organizations whose ownership or project creator is affected, before locking the account.
 * @param tx - Lifecycle transaction.
 * @param userId - Account to delete.
 */
export async function lockAccountOrganizations(tx: Tx, userId: string): Promise<void> {
  await sql`
    select org.id from organizations org
    where exists (
      select 1 from organization_members member where member.organization_id = org.id
        and member.user_id = ${userId}
    ) or exists (
      select 1 from projects p where p.organization_id = org.id and p.owner_id = ${userId}
    )
    order by org.id for no key update of org
  `.execute(tx);
}

/**
 * Protects the organization owner and instance administrator invariants.
 * @param tx - Lifecycle transaction holding the organization and account locks.
 * @param userId - Account to delete.
 * @throws ConflictException while the account is needed for organization or instance governance.
 */
export async function checkAccountDeletion(tx: Tx, userId: string): Promise<void> {
  const { rows } = await sql<{ owner_required: boolean; admin_required: boolean }>`
    select exists (
      select 1 from organization_members member
      where member.user_id = ${userId} and member.role = 'owner'
        and not exists (
          select 1 from organization_members other join users on users.id = other.user_id
          where other.organization_id = member.organization_id and other.role = 'owner'
            and other.user_id <> ${userId} and users.delete_at is null
        )
    ) as owner_required, exists (
      select 1 from users where id = ${userId} and instance_admin
        and not exists (select 1 from users where id <> ${userId}
          and instance_admin and delete_at is null)
        and exists (select 1 from users where id <> ${userId})
    ) as admin_required
  `.execute(tx);
  if (rows[0]?.owner_required)
    throw new ConflictException(
      'Assign another owner to each organization before deleting your account',
    );
  if (rows[0]?.admin_required)
    throw new ConflictException(
      'The instance needs another administrator before you can delete your account',
    );
}
