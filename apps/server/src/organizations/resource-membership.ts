import { sql } from 'kysely';

/**
 * Restricts a project query to organizations in which the caller is a member.
 *
 * @param userId - Authenticated account id.
 * @returns SQL predicate for a query over projects.
 */
export function projectMembership(userId: string) {
  return sql<boolean>`exists (
    select 1 from organization_members as project_member
    where project_member.organization_id = projects.organization_id
      and project_member.user_id = ${userId}
  )`;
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
    (sessions.project_id is null and sessions.owner_id = ${userId})
    or exists (
      select 1 from projects where projects.id = sessions.project_id
        and (sessions.role <> 'orchestrator' or sessions.owner_id = ${userId})
        and ${scope} and ${projectMembership(userId)}
    )
  )`;
}
