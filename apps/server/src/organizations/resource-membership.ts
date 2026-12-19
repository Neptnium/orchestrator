import { apiError } from '../common/api-error.js';
import type { DbOrTx } from '../db/database.js';
import { type Expression, sql } from 'kysely';
import { effectiveAccess } from '../teams/effective-access.js';

/**
 * Restricts a project query to projects visible to an active organization member.
 *
 * @param userId - Account id or a reference to the account in the outer query.
 * @param project - Project table or alias in the outer query.
 * @returns SQL predicate for a query over projects.
 */
export function projectMembership(userId: string | Expression<string>, project = 'projects') {
  return effectiveAccess(userId, { kind: 'project', alias: project }).read;
}

/**
 * Includes projects visible through a redeemed share link in a read query.
 *
 * @param userId - Account id or a reference to the account in the outer query.
 * @param project - Project table or alias in the outer query.
 * @returns SQL predicate for a query over projects.
 */
export function projectVisibility(userId: string | Expression<string>, project = 'projects') {
  return effectiveAccess(userId, { kind: 'project', alias: project }).visibility;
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
  const access = effectiveAccess(userId, { kind: 'session', alias: 'sessions' });
  return inSessionOrganization(access.read, organizationId);
}

/**
 * Includes sessions visible through a redeemed share link in a read query.
 * @param userId - Authenticated account id.
 * @param organizationId - Optional organization selection for project sessions.
 * @returns SQL predicate for a query over sessions.
 */
export function sessionVisibility(userId: string, organizationId?: string | null) {
  const access = effectiveAccess(userId, { kind: 'session', alias: 'sessions' });
  return inSessionOrganization(access.visibility, organizationId);
}

function inSessionOrganization(read: Expression<boolean>, organizationId?: string | null) {
  if (organizationId === undefined) return read;
  return sql<boolean>`(
    ${read} and (sessions.project_id is null or exists (
      select 1 from projects where projects.id = sessions.project_id
        and projects.organization_id = ${organizationId}
    ))
  )`;
}

/**
 * Allows the session owner and active organization owners to manage invitations for sessions they can read independently of a share link.
 * @param userId - Authenticated account id.
 * @returns SQL predicate for a query over sessions.
 */
export function sessionManageCollaborators(userId: string) {
  const access = effectiveAccess(userId, { kind: 'session', alias: 'sessions' });
  return sql<boolean>`(${access.read} and (${access.owner} or ${access.organizationManager}))`;
}

/**
 * Allows the owner, active organization owners and invited collaborators to drive a session they can read.
 * @param userId - Authenticated account id.
 * @returns SQL predicate for a query over sessions.
 */
export function sessionWriteAccess(userId: string) {
  return effectiveAccess(userId, { kind: 'session', alias: 'sessions' }).write;
}

/**
 * Allows existing session writers and holders of a session Write link to send prompts.
 * @param userId - Authenticated account id.
 * @returns SQL predicate for a query over sessions.
 */
export function sessionPromptWriteAccess(userId: string) {
  return effectiveAccess(userId, { kind: 'session', alias: 'sessions' }).promptWrite;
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
 * @param isPrompt - Whether this operation accepts a session Write link.
 * @throws HttpException when the viewer cannot drive the session.
 */
export async function requireSessionWriteAccess(
  db: DbOrTx,
  sessionId: string,
  userId: string,
  isPrompt = false,
) {
  const write = isPrompt ? sessionPromptWriteAccess(userId) : sessionWriteAccess(userId);
  const row = await db
    .selectFrom('sessions')
    .select(write.as('allowed'))
    .where('sessions.id', '=', sessionId)
    .where(isPrompt ? sessionVisibility(userId) : sessionMembership(userId))
    .executeTakeFirst();
  if (row === undefined) throw apiError(404, 'Session not found', { code: 'not_found' });
  if (!row.allowed) throw sessionWriteForbidden();
}
