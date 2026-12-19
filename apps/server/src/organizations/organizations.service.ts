import { Inject, Injectable } from '@nestjs/common';
import {
  SANDBOX_TOKEN_REVOCATIONS,
  type SandboxTokenRevocations,
} from '../source-control/sandbox-token-revocations.js';
import {
  mayChangeRole,
  type Me,
  type DirectoryStatus,
  type MemberDetail,
  type OrganizationAgentInstructions,
  type OrganizationMemberView,
  type OrganizationMember,
  type OrganizationRole,
  type OrganizationSummary,
  type RemoveMemberResult,
  type UpdateOrganizationRequest,
} from '@app/protocol';
import { sql } from 'kysely';
import { removeMemberIn, type RemovalStop } from './members-removal.js';
import { directoryStatus, memberDetail, memberViews } from './members-view.js';
// Type only: many modules import this file, and a value import of sessions would close a cycle.
import type { SessionsService } from '../sessions/sessions.service.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import {
  organizationActor,
  organizationError,
  requireAction,
  resourceId,
} from './organization-access.js';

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
    @Inject(SANDBOX_TOKEN_REVOCATIONS) private readonly gitTokens: SandboxTokenRevocations,
  ) {}

  /**
   * Discovers the deployment organization for API clients.
   *
   * @param user - Authenticated caller.
   * @returns A list containing the deployment organization.
   */
  async list(user: Me): Promise<OrganizationSummary[]> {
    return (await summaries(this.db, user.id).execute()).map(toSummary);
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
   * Reads the organization Markdown for its admin editor.
   * @param user - Authenticated caller.
   * @param id - Organization id.
   * @returns The stored Markdown, which can be empty.
   */
  async agentInstructions(user: Me, id: string): Promise<OrganizationAgentInstructions> {
    requireAction(
      await organizationActor(this.db, id, user),
      'organization.agent_instructions.read',
    );
    const row = await this.db
      .selectFrom('organizations')
      .select('agent_instructions')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    return { markdown: row.agent_instructions };
  }

  /**
   * Replaces the instructions used when this organization starts new sessions.
   * @param user - Authenticated editor.
   * @param id - Organization id.
   * @param input - Validated replacement Markdown.
   * @returns The saved Markdown.
   */
  async updateAgentInstructions(
    user: Me,
    id: string,
    input: OrganizationAgentInstructions,
  ): Promise<OrganizationAgentInstructions> {
    return this.db.transaction().execute(async (tx) => {
      await lockOrganization(tx, id);
      requireAction(await organizationActor(tx, id, user), 'organization.policies.manage');
      const row = await tx
        .updateTable('organizations')
        .set({ agent_instructions: input.markdown })
        .where('id', '=', id)
        .returning('agent_instructions')
        .executeTakeFirstOrThrow();
      return { markdown: row.agent_instructions };
    });
  }

  /**
   * Updates the organization's name.
   *
   * @param user - Authenticated caller.
   * @param id - Organization to update.
   * @param input - Validated edits.
   * @returns The updated organization summary.
   * @throws HttpException when the mutation is refused.
   */
  async update(
    user: Me,
    id: string,
    input: UpdateOrganizationRequest,
  ): Promise<OrganizationSummary> {
    return this.db.transaction().execute(async (tx) => {
      await lockOrganization(tx, id);
      requireAction(await organizationActor(tx, id, user), 'organization.update');
      await tx
        .updateTable('organizations')
        .set({ name: input.name })
        .where('id', '=', id)
        .execute();
      return this.get(user, id, tx);
    });
  }

  /**
   * Lists members in role order and by email within each role, with their
   * teams, running sessions, agent accounts and last activity.
   *
   * @param id - Authorized organization id.
   * @returns The organization’s members.
   */
  members(id: string): Promise<OrganizationMemberView[]> {
    return memberViews(this.db, resourceId(id));
  }

  /**
   * Reads one member for administrators.
   *
   * @param user - Authenticated administrator; only what they may read is listed.
   * @param id - Authorized organization id.
   * @param userId - Member's account id.
   * @returns The member, their projects, sessions, agent accounts and activity.
   * @throws HttpException `not_found` when the account is not a member.
   */
  member(user: Me, id: string, userId: string): Promise<MemberDetail> {
    return memberDetail(this.db, resourceId(id), resourceId(userId), user.id);
  }

  /**
   * Reads whether single sign-on and SCIM are set up, and the last directory write.
   *
   * @param id - Authorized organization id.
   * @returns The directory status.
   */
  directory(id: string): Promise<DirectoryStatus> {
    return directoryStatus(this.db, resourceId(id));
  }

  /**
   * Removes a member: deactivates the account like SCIM deprovisioning,
   * stops their running sessions, removes their grants and moves the
   * projects they own (see `removeMemberIn`), in one transaction.
   *
   * @param user - Authenticated caller.
   * @param id - Organization id.
   * @param userId - Member to remove.
   * @param sessions - The sessions service, passed by the controller.
   * @returns What the removal did.
   * @throws HttpException when the removal is refused.
   */
  async removeMember(
    user: Me,
    id: string,
    userId: string,
    sessions: Pick<SessionsService, 'lockCreation' | 'stopIn' | 'notifyStopping'>,
  ): Promise<RemoveMemberResult> {
    const stops: RemovalStop[] = [];
    const result = await this.db.transaction().execute(async (tx) => {
      await lockOrganization(tx, id);
      return removeMemberIn(
        tx,
        { sessions, gitTokens: this.gitTokens },
        user,
        resourceId(id),
        resourceId(userId),
        stops,
      );
    });
    for (const stop of stops) sessions.notifyStopping(stop.sessionId, stop.sandboxId);
    this.bus.publish('project.access_changed', { projectId: null });
    return result;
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
      const member = await this.checkMemberChange(tx, user, id, userId, role);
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
      await this.gitTokens.revokeOutstanding(tx, { organizationId: id, ownerId: userId });
      return toMember({ ...member, role });
    });
    this.bus.publish('project.access_changed', { projectId: null });
    return updated;
  }

  private async checkMemberChange(
    tx: Tx,
    user: Me,
    id: string,
    userId: string,
    role: OrganizationRole,
  ) {
    await lockOrganization(tx, id);
    const actor = await organizationActor(tx, id, user);
    requireAction(actor, 'members.manage');
    const member = await tx
      .selectFrom('organization_members as membership')
      .innerJoin('users', 'users.id', 'membership.user_id')
      .select([
        'membership.user_id',
        'membership.role',
        'membership.created_at',
        'users.email',
        'users.disabled_at',
      ])
      .where('membership.organization_id', '=', id)
      .where('membership.user_id', '=', resourceId(userId))
      .executeTakeFirst();
    if (member === undefined) throw organizationError('not_found');
    if (!mayChangeRole(actor, member.role, role)) throw organizationError('role_required', 'owner');
    if (member.role === 'owner' && role !== 'owner') {
      const otherOwner = await tx
        .selectFrom('organization_members as membership')
        .innerJoin('users', 'users.id', 'membership.user_id')
        .select('membership.user_id')
        .where('membership.organization_id', '=', id)
        .where('membership.role', '=', 'owner')
        .where('membership.user_id', '!=', member.user_id)
        .where('users.delete_at', 'is', null)
        .where('users.disabled_at', 'is', null)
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
  disabled_at: Date | null;
}): OrganizationMember {
  return {
    userId: row.user_id,
    email: row.email,
    role: row.role,
    joinedAt: row.created_at.toISOString(),
    disabled: row.disabled_at !== null,
  };
}
