import { activeShareLink, shareLinkSubjects } from '../../share-links/share-link-grants.js';
import { effectiveAccess } from '../../teams/effective-access.js';
import { resourceTeamGrants } from '../../teams/team-grants.js';
import { NotFoundException } from '@nestjs/common';
import {
  isAllowed,
  SESSION_SCOPED_READ_ACTIONS,
  type Me,
  type SessionPeople,
  type SessionPerson,
} from '@app/protocol';
import { sql } from 'kysely';
import { insertAuditEvent, userActor, type AuditOrigin } from '../../audit/audit-record.js';
import { collaboratorMetadata } from '../../audit/collaborator-metadata.js';
import { apiError } from '../../common/api-error.js';
import type { Db, DbOrTx } from '../../db/database.js';
import {
  projectMembership,
  sessionManageCollaborators,
  sessionMembership,
} from '../../organizations/resource-membership.js';

const personName = sql<string>`coalesce(users.display_name, split_part(users.email, '@', 1))`.as(
  'name',
);

function inviteForbidden() {
  return apiError(403, 'Only the session owner and organization owners can manage invitations', {
    code: 'session_collaborator_manage_forbidden',
  });
}

/**
 * Loads the visible owner and invited people on a session.
 * @param db - Connection or transaction.
 * @param sessionId - Session id.
 * @param userId - Authenticated reader.
 * @returns The people list and the reader's invitation permissions.
 */
export async function sessionPeople(
  db: DbOrTx,
  sessionId: string,
  userId: string,
): Promise<SessionPeople> {
  const access = effectiveAccess(userId, { kind: 'session', alias: 'sessions' });
  const {
    canManage,
    organizationId,
    projectId,
    sessionRole,
    canReadProject,
    viewerRole,
    canReadWithoutLink,
    canWrite,
    ...owner
  } = await db
    .selectFrom('sessions')
    .innerJoin('users', 'users.id', 'sessions.owner_id')
    .leftJoin('projects', 'projects.id', 'sessions.project_id')
    .leftJoin('organization_members as viewer', (join) =>
      join
        .onRef('viewer.organization_id', '=', 'projects.organization_id')
        .on('viewer.user_id', '=', userId),
    )
    .select([
      'users.id',
      personName,
      sessionManageCollaborators(userId).as('canManage'),
      'projects.organization_id as organizationId',
      'projects.id as projectId',
      'sessions.role as sessionRole',
      access.readWithoutLink.as('canReadWithoutLink'),
      access.write.as('canWrite'),
      'viewer.role as viewerRole',
      projectMembership(userId).as('canReadProject'),
    ])
    .where('sessions.id', '=', sessionId)
    .executeTakeFirstOrThrow();
  const collaborators = await db
    .selectFrom('session_collaborators')
    .innerJoin('users', 'users.id', 'session_collaborators.user_id')
    .select(['users.id', personName])
    .where('session_collaborators.session_id', '=', sessionId)
    .where('users.id', '!=', owner.id)
    .orderBy('name')
    .orderBy('users.id')
    .execute();
  const teams =
    organizationId === null
      ? []
      : await resourceTeamGrants(db, { kind: 'session', resourceId: sessionId }, organizationId);
  const linkMembers =
    organizationId === null || projectId === null || sessionRole === 'orchestrator'
      ? []
      : (
          await shareLinkSubjects(
            db,
            { kind: 'session', resourceId: sessionId },
            organizationId,
            projectId,
          )
        ).filter(({ id }) => id !== owner.id);
  const readAccess = !canReadWithoutLink
    ? canWrite
      ? [...SESSION_SCOPED_READ_ACTIONS]
      : []
    : organizationId !== null && !canReadProject && viewerRole !== null
      ? SESSION_SCOPED_READ_ACTIONS.filter((action) =>
          isAllowed({ role: viewerRole, instanceAdmin: false }, action),
        )
      : undefined;
  return {
    owner,
    collaborators,
    canManage,
    ...(teams.length === 0 ? {} : { teams }),
    ...(linkMembers.length === 0 ? {} : { linkMembers }),
    readAccess,
  };
}

/**
 * Loads current and historical prompt senders for a visible session.
 * @param db - Connection or transaction.
 * @param sessionId - Session id.
 * @returns Names of prompt senders and whether another organization owner or team member can write.
 */
export async function sessionPromptPeople(db: DbOrTx, sessionId: string) {
  const [promptAuthors, otherOrganizationOwner, teamWriter, linkWriter] = await Promise.all([
    db
      .selectFrom('users')
      .select(['users.id', personName])
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('session_events')
            .select('session_events.seq')
            .where('session_id', '=', sessionId)
            .where('type', '=', 'user.message')
            .where(sql<boolean>`payload->>'authorId' = users.id::text`),
        ),
      )
      .execute(),
    db
      .selectFrom('sessions')
      .innerJoin('projects', 'projects.id', 'sessions.project_id')
      .innerJoin(
        'organization_members',
        'organization_members.organization_id',
        'projects.organization_id',
      )
      .innerJoin('users', 'users.id', 'organization_members.user_id')
      .select('users.id')
      .where('sessions.id', '=', sessionId)
      .where('organization_members.role', '=', 'owner')
      .where('users.disabled_at', 'is', null)
      .whereRef('users.id', '!=', 'sessions.owner_id')
      .executeTakeFirst(),
    db
      .selectFrom('session_team_grants')
      .innerJoin('sessions', 'sessions.id', 'session_team_grants.session_id')
      .innerJoin('projects', 'projects.id', 'sessions.project_id')
      .innerJoin('teams', (join) =>
        join
          .onRef('teams.id', '=', 'session_team_grants.team_id')
          .onRef('teams.organization_id', '=', 'projects.organization_id'),
      )
      .innerJoin('team_members', 'team_members.team_id', 'teams.id')
      .innerJoin('users', 'users.id', 'team_members.user_id')
      .select('users.id')
      .where('sessions.id', '=', sessionId)
      .where('sessions.role', '!=', 'orchestrator')
      .where('session_team_grants.access', '=', 'write')
      .where('users.disabled_at', 'is', null)
      .whereRef('users.id', '!=', 'sessions.owner_id')
      .executeTakeFirst(),
    db
      .selectFrom('sessions')
      .innerJoin('projects', 'projects.id', 'sessions.project_id')
      .select('sessions.id')
      .where('sessions.id', '=', sessionId)
      .where('sessions.role', '!=', 'orchestrator')
      .where(
        sql<boolean>`exists (
        select 1 from share_links as link
        join share_link_redemptions as redemption on redemption.link_id = link.id
        where link.session_id = sessions.id
          and link.role = 'write' and redemption.user_id <> sessions.owner_id
          and ${activeShareLink(sql.ref('redemption.user_id'), sql.ref('projects.organization_id'))}
      )`,
      )
      .executeTakeFirst(),
  ]);
  return {
    promptAuthors,
    hasOtherWriter:
      otherOrganizationOwner !== undefined || teamWriter !== undefined || linkWriter !== undefined,
  };
}

function candidates(db: DbOrTx, sessionId: string) {
  return db
    .selectFrom('sessions')
    .innerJoin('projects', 'projects.id', 'sessions.project_id')
    .innerJoin(
      'organization_members',
      'organization_members.organization_id',
      'projects.organization_id',
    )
    .innerJoin('users', 'users.id', 'organization_members.user_id')
    .leftJoin('session_collaborators as invitation', (join) =>
      join
        .onRef('invitation.session_id', '=', 'sessions.id')
        .onRef('invitation.user_id', '=', 'users.id'),
    )
    .where('sessions.id', '=', sessionId)
    .where('sessions.role', '!=', 'orchestrator')
    .whereRef('users.id', '!=', 'sessions.owner_id')
    .where('invitation.user_id', 'is', null)
    .where(
      effectiveAccess(sql.ref('users.id'), { kind: 'project', alias: 'projects' }).readWithoutLink,
    );
}

/**
 * Searches eligible readers for invitation suggestions.
 * @param db - Connection.
 * @param sessionId - Session id.
 * @param actorId - Account searching for collaborators.
 * @param search - Text to match against names.
 * @returns Up to 30 candidates.
 */
export async function searchSessionPeople(
  db: DbOrTx,
  sessionId: string,
  actorId: string,
  search: string,
): Promise<SessionPerson[]> {
  const canManage = sessionManageCollaborators(actorId);
  const session = await db
    .selectFrom('sessions')
    .select(canManage.as('allowed'))
    .where('sessions.id', '=', sessionId)
    .where(sessionMembership(actorId))
    .executeTakeFirst();
  if (session === undefined) throw new NotFoundException('Session not found');
  if (!session.allowed) throw inviteForbidden();
  return candidates(db, sessionId)
    .select(['users.id', personName])
    .where(
      sql<boolean>`strpos(lower(coalesce(users.display_name, split_part(users.email, '@', 1))), lower(${search})) > 0 or ${search} = ''`,
    )
    .orderBy('name')
    .orderBy('users.id')
    .limit(30)
    .execute();
}

/**
 * Adds or removes an invitation and records the change in the same transaction.
 * @param db - Connection.
 * @param sessionId - Session id.
 * @param actor - Account changing the invitation.
 * @param userId - Account invited or removed.
 * @param add - Whether to add the invitation.
 * @param origin - Request audit origin.
 * @returns Whether an invitation was changed.
 */
export function changeSessionCollaborator(
  db: Db,
  sessionId: string,
  actor: Me,
  userId: string,
  add: boolean,
  origin: AuditOrigin,
): Promise<boolean> {
  return db.transaction().execute(async (tx) => {
    const actorId = actor.id;
    const canManage = sessionManageCollaborators(actorId);
    const session = await tx
      .selectFrom('sessions')
      .select('sessions.id')
      .where('sessions.id', '=', sessionId)
      .where(sessionMembership(actorId))
      .forUpdate()
      .executeTakeFirst();
    if (session === undefined) throw new NotFoundException('Session not found');
    const manager = await tx
      .selectFrom('sessions')
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .select(['projects.organization_id', canManage.as('allowed')])
      .where('sessions.id', '=', sessionId)
      .executeTakeFirstOrThrow();
    if (!manager.allowed && (add || userId !== actorId)) throw inviteForbidden();

    if (add) {
      const current = await tx
        .selectFrom('session_collaborators')
        .select('user_id')
        .where('session_id', '=', sessionId)
        .where('user_id', '=', userId)
        .executeTakeFirst();
      if (current !== undefined) return false;
      const eligible = await candidates(tx, sessionId)
        .select('users.id')
        .where('users.id', '=', userId)
        .executeTakeFirst();
      if (eligible === undefined) {
        throw apiError(400, 'Only people who can read this session can be invited', {
          code: 'session_collaborator_ineligible',
        });
      }
      await tx
        .insertInto('session_collaborators')
        .values({
          session_id: sessionId,
          user_id: userId,
          added_by: actorId,
        })
        .execute();
    } else {
      const removed = await tx
        .deleteFrom('session_collaborators')
        .where('session_id', '=', sessionId)
        .where('user_id', '=', userId)
        .executeTakeFirst();
      if (removed.numDeletedRows === 0n) return false;
    }

    await insertAuditEvent(tx, {
      action: add ? 'session.collaborator_add' : 'session.collaborator_remove',
      actor: userActor(actor),
      target: { kind: 'session', id: sessionId },
      organizationId: manager.organization_id,
      outcome: 'success',
      origin,
      metadata: collaboratorMetadata(userId),
    });
    return true;
  });
}
