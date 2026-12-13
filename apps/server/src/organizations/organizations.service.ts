import { randomUUID } from 'node:crypto';
import { ConflictException, Inject, Injectable } from '@nestjs/common';
import {
  MAX_ORGANIZATION_SLUG_LENGTH,
  mayChangeRole,
  organizationSlug,
  type CreateOrganizationRequest,
  type Me,
  type OrganizationMember,
  type OrganizationRole,
  type OrganizationSummary,
  type UpdateOrganizationRequest,
} from '@app/protocol';
import { sql } from 'kysely';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import {
  organizationActor,
  organizationError,
  requireAction,
  resourceId,
} from './organization-access.js';
import { addOwner, readMe } from './organization-store.js';

/**
 * Locks an organization through a governance change.
 *
 * @param tx - Governance transaction.
 * @param organizationId - Organization to lock.
 * @throws HttpException if the organization does not exist.
 */
export async function lockOrganization(tx: Tx, organizationId: string): Promise<void> {
  const row = await tx
    .selectFrom('organizations')
    .select('id')
    .where('id', '=', resourceId(organizationId))
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (row === undefined) throw organizationError('not_found');
}

/** Organization and membership persistence. */
@Injectable()
export class OrganizationsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
  ) {}

  /**
   * Lists the caller's memberships or all organizations for the instance administrator.
   *
   * @param user - Authenticated caller.
   * @param all - Whether the instance-wide list was authorized.
   * @returns Organization summaries ordered by name.
   */
  async list(user: Me, all: boolean): Promise<OrganizationSummary[]> {
    const query = summaries(this.db, user.id)
      .orderBy('organizations.name')
      .orderBy('organizations.id');
    return (await (all ? query : query.where('membership.role', 'is not', null)).execute()).map(
      toSummary,
    );
  }

  /**
   * Reads a single organization and the caller's role, when present.
   *
   * @param user - Authenticated caller.
   * @param id - Organization id.
   * @param db - Database or active transaction.
   * @returns The organization summary.
   * @throws HttpException if the organization does not exist.
   */
  async get(user: Me, id: string, db: DbOrTx = this.db): Promise<OrganizationSummary> {
    const row = await summaries(db, user.id)
      .where('organizations.id', '=', resourceId(id))
      .executeTakeFirst();
    if (row === undefined) throw organizationError('not_found');
    return toSummary(row);
  }

  /**
   * Creates an organization, reserving a unique slug and adding the caller as owner.
   *
   * @param user - Instance admin creating the organization.
   * @param input - New organization details.
   * @returns The organization with the caller’s owner membership.
   * @throws HttpException when the slug is taken or the creator's deletion is scheduled.
   */
  async create(user: Me, input: CreateOrganizationRequest): Promise<OrganizationSummary> {
    return this.db.transaction().execute(async (tx) => {
      const creator = await tx
        .selectFrom('users')
        .select('delete_at')
        .where('id', '=', user.id)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      if (creator.delete_at !== null)
        throw new ConflictException('Cancel account deletion before creating an organization');
      const id = randomUUID();
      const base = input.slug ?? organizationSlug(input.name);
      let slug = base;
      let number = 1;
      for (;;) {
        const created = await tx
          .insertInto('organizations')
          .values({ id, name: input.name, slug })
          .onConflict((conflict) => conflict.column('slug').doNothing())
          .returning('id')
          .executeTakeFirst();
        if (created !== undefined) break;
        if (input.slug !== undefined) throw organizationError('slug_taken');
        const suffix = `-${++number}`;
        slug =
          base.slice(0, MAX_ORGANIZATION_SLUG_LENGTH - suffix.length).replace(/-+$/, '') + suffix;
      }
      await addOwner(tx, id, user.id);
      return this.get(user, id, tx);
    });
  }

  /**
   * Updates the name or slug without changing the organization's identity.
   *
   * @param user - Authenticated caller.
   * @param id - Organization to update.
   * @param input - Validated edits.
   * @returns The updated organization summary.
   * @throws HttpException when the mutation is refused or the slug is taken.
   */
  async update(
    user: Me,
    id: string,
    input: UpdateOrganizationRequest,
  ): Promise<OrganizationSummary> {
    try {
      return await this.db.transaction().execute(async (tx) => {
        await lockOrganization(tx, id);
        requireAction(await organizationActor(tx, id, user), 'organization.update');
        await tx.updateTable('organizations').set(input).where('id', '=', id).execute();
        return this.get(user, id, tx);
      });
    } catch (error) {
      if (isConstraint(error, 'organizations_slug_key')) throw organizationError('slug_taken');
      throw error;
    }
  }

  /**
   * Lists members in role order and by email within each role.
   *
   * @param id - Authorized organization id.
   * @returns The organization’s members.
   */
  async members(id: string): Promise<OrganizationMember[]> {
    const rows = await this.db
      .selectFrom('organization_members as membership')
      .innerJoin('users', 'users.id', 'membership.user_id')
      .select(['membership.user_id', 'membership.role', 'membership.created_at', 'users.email'])
      .where('membership.organization_id', '=', resourceId(id))
      .orderBy(
        sql`case membership.role when 'owner' then 0 when 'admin' then 1 when 'member' then 2 else 3 end`,
      )
      .orderBy('users.email')
      .execute();
    return rows.map(toMember);
  }

  /**
   * Sets a role after rechecking the actor and the last-owner invariant.
   *
   * @param user - Authenticated caller.
   * @param id - Organization being managed.
   * @param userId - Member whose role changes.
   * @param role - New role for the member.
   * @returns The member with the updated role.
   * @throws HttpException when the mutation is refused.
   */
  async changeRole(
    user: Me,
    id: string,
    userId: string,
    role: OrganizationRole,
  ): Promise<OrganizationMember> {
    const updated = await this.db.transaction().execute(async (tx) => {
      const member = await this.checkMemberChange(tx, user, id, userId, role, false);
      if (role === 'owner') {
        const account = await tx
          .selectFrom('users')
          .select('id')
          .where('id', '=', userId)
          .where('disabled_at', 'is', null)
          .forShare()
          .executeTakeFirst();
        if (!account) throw organizationError('not_found');
      }
      await tx
        .updateTable('organization_members')
        .set({ role })
        .where('organization_id', '=', id)
        .where('user_id', '=', userId)
        .execute();
      return toMember({ ...member, role });
    });
    this.bus.publish('project.access_changed', { projectId: null });
    return updated;
  }

  /**
   * Removes a member or the caller's own membership and falls back to the oldest remaining one.
   *
   * @param user - Authenticated caller.
   * @param id - Organization the account leaves.
   * @param userId - Account whose membership ends.
   * @param leave - Whether the caller is leaving their own membership.
   * @throws HttpException when the mutation is refused.
   */
  async remove(user: Me, id: string, userId: string, leave = false): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await this.checkMemberChange(tx, user, id, userId, null, leave);
      await tx
        .selectFrom('users')
        .select('id')
        .where('id', '=', userId)
        .forUpdate()
        .executeTakeFirst();
      await tx
        .deleteFrom('organization_members')
        .where('organization_id', '=', id)
        .where('user_id', '=', userId)
        .execute();
      await selectFallback(tx, userId, id);
    });
    this.bus.publish('project.access_changed', { projectId: null });
  }

  /**
   * Makes another membership current and returns the account with its new selection.
   *
   * @param user - Authenticated caller.
   * @param id - Organization to make current.
   * @returns The account with its updated current membership.
   * @throws HttpException when the caller has no membership in the organization.
   */
  async setCurrent(user: Me, id: string): Promise<Me> {
    return this.db.transaction().execute(async (tx) => {
      await lockOrganization(tx, id);
      if ((await organizationActor(tx, id, user)).role === null)
        throw organizationError('not_found');
      await tx
        .updateTable('users')
        .set({ current_organization_id: id })
        .where('id', '=', user.id)
        .execute();
      const updated = await readMe(tx, { userId: user.id });
      if (updated === null) throw organizationError('not_found');
      return updated;
    });
  }

  private async checkMemberChange(
    tx: Tx,
    user: Me,
    id: string,
    userId: string,
    role: OrganizationRole | null,
    leave: boolean,
  ) {
    await lockOrganization(tx, id);
    const actor = await organizationActor(tx, id, user);
    if (!leave) requireAction(actor, 'members.manage');
    const member = await tx
      .selectFrom('organization_members as membership')
      .innerJoin('users', 'users.id', 'membership.user_id')
      .select(['membership.user_id', 'membership.role', 'membership.created_at', 'users.email'])
      .where('membership.organization_id', '=', id)
      .where('membership.user_id', '=', resourceId(userId))
      .executeTakeFirst();
    if (member === undefined) throw organizationError('not_found');
    if (!leave && !mayChangeRole(actor, member.role, role))
      throw organizationError('role_required', 'owner');
    if (member.role === 'owner' && role !== 'owner') {
      const otherOwner = await tx
        .selectFrom('organization_members as membership')
        .innerJoin('users', 'users.id', 'membership.user_id')
        .select('membership.user_id')
        .where('membership.organization_id', '=', id)
        .where('membership.role', '=', 'owner')
        .where('membership.user_id', '!=', member.user_id)
        .where('users.delete_at', 'is', null)
        .limit(1)
        .executeTakeFirst();
      if (otherOwner === undefined) throw organizationError('last_owner');
    }
    return member;
  }
}

function summaries(db: DbOrTx, userId: string) {
  return db
    .selectFrom('organizations')
    .leftJoin('organization_members as membership', (join) =>
      join
        .onRef('membership.organization_id', '=', 'organizations.id')
        .on('membership.user_id', '=', userId),
    )
    .select([
      'organizations.id',
      'organizations.name',
      'organizations.slug',
      'organizations.created_at',
      'membership.role',
    ])
    .select((eb) =>
      eb
        .selectFrom('organization_members')
        .select(sql<number>`count(*)::int`.as('count'))
        .whereRef('organization_members.organization_id', '=', 'organizations.id')
        .as('memberCount'),
    );
}

function toSummary(row: {
  id: string;
  name: string;
  slug: string;
  created_at: Date;
  role: OrganizationRole | null;
  memberCount: number | null;
}): OrganizationSummary {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    createdAt: row.created_at.toISOString(),
    role: row.role,
    memberCount: row.memberCount ?? 0,
  };
}

function toMember(row: {
  user_id: string;
  email: string;
  role: OrganizationRole;
  created_at: Date;
}): OrganizationMember {
  return {
    userId: row.user_id,
    email: row.email,
    role: row.role,
    joinedAt: row.created_at.toISOString(),
  };
}

async function selectFallback(tx: Tx, userId: string, removed: string): Promise<void> {
  const next = await tx
    .selectFrom('organization_members')
    .select('organization_id')
    .where('user_id', '=', userId)
    .where('organization_id', '!=', removed)
    .orderBy('created_at')
    .orderBy('organization_id')
    .limit(1)
    .executeTakeFirst();
  await tx
    .updateTable('users')
    .set({ current_organization_id: next?.organization_id ?? null })
    .where('id', '=', userId)
    .where('current_organization_id', '=', removed)
    .execute();
}

function isConstraint(error: unknown, constraint: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'constraint' in error &&
    error.constraint === constraint
  );
}
