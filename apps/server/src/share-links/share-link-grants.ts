import type { ShareLinkResource, ShareLinkSubject } from '@app/protocol';
import { type Expression, sql } from 'kysely';
import type { DbOrTx } from '../db/database.js';

/**
 * Checks expiry, revocation and the redeemer's current account and organization membership.
 * @param userId - Redeemer in the enclosing query.
 * @param organizationId - Organization of the linked resource.
 * @returns Eligibility predicate for the `link` alias.
 */
export function activeShareLink(
  userId: string | Expression<string>,
  organizationId: Expression<unknown>,
) {
  return sql<boolean>`
    link.revoked_at is null
    and (link.expires_at is null or link.expires_at > statement_timestamp())
    and exists (
      select 1 from users as link_user
      where link_user.id = ${userId} and link_user.disabled_at is null
    )
    and (link.scope = 'instance' or exists (
      select 1 from organization_members as link_member
      where link_member.organization_id = ${organizationId} and link_member.user_id = ${userId}
    ))
  `;
}

/**
 * Lists the active links that reach a reader for one resource.
 * @param userId - Reader or outer account reference.
 * @param kind - Kind of resource.
 * @param resourceId - Resource in the outer query.
 * @param organizationId - Resource organization in the outer query.
 * @returns Correlated query with one row per applicable link.
 */
export function shareLinkSources(
  userId: string | Expression<string>,
  kind: ShareLinkResource['kind'],
  resourceId: Expression<unknown>,
  organizationId: Expression<unknown>,
) {
  return sql`
    select link.id, link.role
    from share_links as link
    join share_link_redemptions as redemption on redemption.link_id = link.id
    where ${sql.ref(`link.${kind}_id`)} = ${resourceId}
      and redemption.user_id = ${userId}
      and ${activeShareLink(userId, organizationId)}
  `;
}

/**
 * Lists people with active direct or inherited links to the resource.
 * @param db - Database or request transaction.
 * @param resource - Target whose people are visible.
 * @param organizationId - Resource's current organization.
 * @param projectId - Parent project for inherited access to an ordinary session.
 * @returns One row per account with its strongest link role.
 */
export function shareLinkSubjects(
  db: DbOrTx,
  resource: ShareLinkResource,
  organizationId: string,
  projectId?: string,
): Promise<ShareLinkSubject[]> {
  return db
    .selectFrom('share_links as link')
    .innerJoin('share_link_redemptions as redemption', 'redemption.link_id', 'link.id')
    .innerJoin('users', 'users.id', 'redemption.user_id')
    .select([
      'users.id',
      sql<string>`coalesce(users.display_name, split_part(users.email, '@', 1))`.as('name'),
      sql<
        ShareLinkSubject['role']
      >`case when bool_or(link.role = 'write' and ${sql.ref(`link.${resource.kind}_id`)} is not null) then 'write' else 'watch' end`.as(
        'role',
      ),
    ])
    .where((eb) =>
      eb.or([
        eb(`link.${resource.kind}_id`, '=', resource.resourceId),
        ...(projectId === undefined ? [] : [eb('link.project_id', '=', projectId)]),
      ]),
    )
    .where(activeShareLink(sql.ref('users.id'), sql.val(organizationId)))
    .groupBy(['users.id', 'users.display_name', 'users.email'])
    .orderBy('name')
    .orderBy('users.id')
    .execute();
}
