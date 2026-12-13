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
    (sessions.project_id is null and sessions.owner_id = ${userId})
    or exists (
      select 1 from projects where projects.id = sessions.project_id
        and (sessions.role <> 'orchestrator' or sessions.owner_id = ${userId})
        and ${scope} and ${projectMembership(userId)}
    )
  )`;
}
