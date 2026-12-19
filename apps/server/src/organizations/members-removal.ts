import { mayRemoveMember, type Me, type RemoveMemberResult } from '@app/protocol';
import { sql } from 'kysely';
import type { Tx } from '../db/database.js';
import type { SessionsService } from '../sessions/sessions.service.js';
import type { SandboxTokenRevocations } from '../source-control/sandbox-token-revocations.js';
import { organizationActor, organizationError, requireAction } from './organization-access.js';

/** A session stopped by a removal, to notify once the transaction commits. */
export interface RemovalStop {
  sessionId: string;
  sandboxId: string;
}

/** What {@link removeMemberIn} needs besides the transaction. */
export interface RemovalDependencies {
  sessions: Pick<SessionsService, 'lockCreation' | 'stopIn'>;
  gitTokens: SandboxTokenRevocations;
}

/**
 * Removes a member from the organization inside the caller's transaction,
 * after its organization lock.
 *
 * @remarks
 * Every account belongs to the deployment organization (a foreign key ties
 * `users` to its membership), so removal deactivates the account with the
 * steps of SCIM deprovisioning (`scim.service.ts`, `deactivate`): the
 * creation lock, `disabled_at`, sign-in sessions and personal API tokens
 * deleted, running sessions stopped, outstanding source-control tokens
 * revoked. It also removes what grants the member access in the
 * organization (team memberships, direct project and session grants),
 * revokes the pending invitations they sent, and moves the projects they
 * own to the caller, or to the longest-standing other active owner when
 * members remove themselves, with a direct project grant so private projects
 * stay visible to their new owner. The membership row stays, with its role, as
 * for a SCIM-deactivated account; sessions, projects and personal agent
 * accounts are kept.
 *
 * @param tx - Transaction holding the organization lock.
 * @param deps - Sessions service and source-control token revocations.
 * @param user - The caller.
 * @param organizationId - Organization id.
 * @param userId - Member to remove.
 * @param stops - Receives the stopped sessions to notify after commit.
 * @returns What the removal did.
 * @throws HttpException `not_found`, `role_required`, `last_owner` or `instance_admin_member`.
 */
export async function removeMemberIn(
  tx: Tx,
  deps: RemovalDependencies,
  user: Me,
  organizationId: string,
  userId: string,
  stops: RemovalStop[],
): Promise<RemoveMemberResult> {
  await deps.sessions.lockCreation(tx);
  const actor = await organizationActor(tx, organizationId, user);
  requireAction(actor, 'members.manage');
  const member = await tx
    .selectFrom('organization_members as membership')
    .innerJoin('users', 'users.id', 'membership.user_id')
    .select(['membership.role', 'users.instance_admin'])
    .where('membership.organization_id', '=', organizationId)
    .where('membership.user_id', '=', userId)
    .forUpdate()
    .executeTakeFirst();
  if (member === undefined) throw organizationError('not_found');
  if (!mayRemoveMember(actor, member.role)) throw organizationError('role_required', 'owner');
  const otherOwner = await tx
    .selectFrom('organization_members as membership')
    .innerJoin('users', 'users.id', 'membership.user_id')
    .select('membership.user_id')
    .where('membership.organization_id', '=', organizationId)
    .where('membership.role', '=', 'owner')
    .where('membership.user_id', '!=', userId)
    .where('users.delete_at', 'is', null)
    .where('users.disabled_at', 'is', null)
    .orderBy('membership.created_at')
    .limit(1)
    .executeTakeFirst();
  if (member.role === 'owner' && otherOwner === undefined) throw organizationError('last_owner');
  // As in SCIM: deactivating an instance administrator could lock the instance out.
  if (member.instance_admin) throw organizationError('instance_admin_member');

  // SCIM deprovisioning's steps, in its order.
  await tx
    .updateTable('users')
    .set({ disabled_at: sql<Date>`coalesce(disabled_at, now())` })
    .where('id', '=', userId)
    .execute();
  await tx.deleteFrom('auth_sessions').where('user_id', '=', userId).execute();
  await tx.deleteFrom('personal_access_tokens').where('user_id', '=', userId).execute();
  const running = await tx
    .selectFrom('sessions')
    .select('id')
    .where('owner_id', '=', userId)
    .where('sandbox_id', 'is not', null)
    .where('ended_at', 'is', null)
    .orderBy('id')
    .execute();
  let stoppedSessions = 0;
  for (const { id } of running) {
    // No actor, as in SCIM: the caller may not write to the member's private sessions.
    const sandboxId = await deps.sessions.stopIn(tx, id);
    if (sandboxId !== null) {
      stops.push({ sessionId: id, sandboxId });
      stoppedSessions += 1;
    }
  }
  await deps.gitTokens.revokeOutstanding(tx, { organizationId, ownerId: userId });

  // What grants the member access in the organization.
  const teams = await tx
    .deleteFrom('team_members')
    .where('organization_id', '=', organizationId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  await tx
    .deleteFrom('project_members')
    .where('organization_id', '=', organizationId)
    .where('user_id', '=', userId)
    .execute();
  await tx.deleteFrom('session_collaborators').where('user_id', '=', userId).execute();
  const invitations = await tx
    .updateTable('organization_invitations')
    .set({ revoked_at: sql<Date>`now()` })
    .where('organization_id', '=', organizationId)
    .where('invited_by', '=', userId)
    .where('accepted_at', 'is', null)
    .where('revoked_at', 'is', null)
    .executeTakeFirst();

  // Owned work stays; its ownership moves to someone who can still manage it.
  const newOwnerId = user.id === userId ? (otherOwner?.user_id ?? null) : user.id;
  const transferred =
    newOwnerId === null
      ? []
      : await tx
          .updateTable('projects')
          .set({ owner_id: newOwnerId })
          .where('organization_id', '=', organizationId)
          .where('owner_id', '=', userId)
          .returning(['id', 'name'])
          .execute();
  // Ownership alone does not show a private project: grant it, as project creation does.
  if (newOwnerId !== null && transferred.length > 0) {
    await tx
      .insertInto('project_members')
      .values(
        transferred.map((project) => ({
          organization_id: organizationId,
          project_id: project.id,
          user_id: newOwnerId,
          added_by: user.id,
        })),
      )
      .onConflict((conflict) => conflict.columns(['project_id', 'user_id']).doNothing())
      .execute();
  }
  return {
    stoppedSessions,
    transferredProjects: transferred.map((project) => ({ id: project.id, name: project.name })),
    newOwnerId: transferred.length === 0 ? null : newOwnerId,
    removedTeams: Number(teams.numDeletedRows),
    revokedInvitations: Number(invitations.numUpdatedRows),
  };
}
