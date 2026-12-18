import { apiError } from '../common/api-error.js';
import type { DbOrTx } from '../db/database.js';
import { type Expression, sql } from 'kysely';

/**
 * Restricts a project query to projects visible to an active organization member.
 *
 * @param userId - Account id or a reference to the account in the outer query.
 * @param project - Project table or alias in the outer query.
 * @returns SQL predicate for a query over projects.
 */
export function projectMembership(userId: string | Expression<string>, project = 'projects') {
  return sql<boolean>`exists (
    select 1 from organization_members as organization_member
    join users as account on account.id = organization_member.user_id
    where organization_member.organization_id = ${sql.ref(`${project}.organization_id`)}
      and organization_member.user_id = ${userId}
      and account.disabled_at is null
      and (
        ${sql.ref(`${project}.visibility`)} = 'public'
        or organization_member.role in ('owner', 'admin')
        or exists (
          select 1 from project_members as project_member
          where project_member.project_id = ${sql.ref(`${project}.id`)}
            and project_member.user_id = organization_member.user_id
        )
      )
  )`;
}

/**
 * Allows project-less rows and checks the caller's access to rows backed by a project.
 *
 * @param userId - Account id or a reference in the outer query.
 * @param projectId - Nullable project reference in the outer query.
 * @returns SQL predicate for the outer query.
 */
export function projectReferenceMembership(
  userId: string | Expression<string>,
  projectId: Expression<string | null>,
) {
  return sql<boolean>`(${projectId} is null or exists (
    select 1 from projects as referenced_project
    where referenced_project.id = ${projectId}
      and ${projectMembership(userId, 'referenced_project')}
  ))`;
}

/**
 * Restricts a session query to a member's projects or their own personal sessions.
 *
 * @param userId - Authenticated account id.
 * @param organizationId - Optional organization selection for project sessions.
 * @returns SQL predicate for a query over sessions.
 */
export function sessionMembership(userId: string, organizationId?: string | null) {
  const scope =
    organizationId === undefined ? sql`true` : sql`projects.organization_id = ${organizationId}`;
  return sql<boolean>`(
    (sessions.project_id is null and (sessions.owner_id = ${userId} or ${sessionInvitation(userId)}))
    or exists (
      select 1 from projects where projects.id = sessions.project_id
        and (sessions.role <> 'orchestrator' or sessions.owner_id = ${userId})
        and ${scope} and ${projectMembership(userId)}
    )
  )`;
}

function sessionInvitation(userId: string | Expression<string>) {
  return sql<boolean>`exists (
    select 1 from session_collaborators
    join users on users.id = session_collaborators.user_id
    where session_collaborators.session_id = sessions.id
      and session_collaborators.user_id = ${userId}
      and users.disabled_at is null
  )`;
}

/**
 * Allows the session owner and active organization owners to manage invitations for sessions they can read.
 * @param userId - Authenticated account id.
 * @returns SQL predicate for a query over sessions.
 */
export function sessionManageCollaborators(userId: string) {
  return sql<boolean>`(${sessionMembership(userId)} and ${sessionOwnerOrOrganizationOwner(userId)})`;
}

function sessionOwnerOrOrganizationOwner(userId: string) {
  return sql<boolean>`(
    (sessions.owner_id = ${userId} and exists (
      select 1 from users where users.id = ${userId} and users.disabled_at is null
    )) or exists (
      select 1 from projects
      join organization_members on organization_members.organization_id = projects.organization_id
      join users on users.id = organization_members.user_id
      where projects.id = sessions.project_id
        and organization_members.user_id = ${userId}
        and organization_members.role = 'owner'
        and users.disabled_at is null
    )
  )`;
}

/**
 * Allows the owner, active organization owners and invited collaborators to drive a session they can read.
 * @param userId - Authenticated account id.
 * @returns SQL predicate for a query over sessions.
 */
export function sessionWriteAccess(userId: string) {
  return sql<boolean>`(
    ${sessionMembership(userId)}
    and (${sessionOwnerOrOrganizationOwner(userId)} or ${sessionInvitation(userId)})
  )`;
}

/**
 * Builds the refusal for an unauthorized session mutation.
 * @returns The HTTP 403 exception.
 */
export function sessionWriteForbidden() {
  return apiError(403, 'Only the owner and invited people can write in this session', {
    code: 'session_write_forbidden',
  });
}

/**
 * Checks the session write predicate, keeping inaccessible sessions private.
 * @param db - Connection or transaction.
 * @param sessionId - Session to mutate.
 * @param userId - Account initiating the mutation.
 * @throws HttpException when the viewer cannot drive the session.
 */
export async function requireSessionWriteAccess(db: DbOrTx, sessionId: string, userId: string) {
  const write = sessionWriteAccess(userId);
  const row = await db
    .selectFrom('sessions')
    .select(write.as('allowed'))
    .where('sessions.id', '=', sessionId)
    .where(sessionMembership(userId))
    .executeTakeFirst();
  if (row === undefined) throw apiError(404, 'Session not found', { code: 'not_found' });
  if (!row.allowed) throw sessionWriteForbidden();
}
