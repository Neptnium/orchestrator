import type { ResourceTeamGrant, TeamRemoval } from '@app/protocol';
import type { ShareLinkGrant } from '@app/protocol';
import { shareLinkSources } from '../share-links/share-link-grants.js';
import { type Expression, type RawBuilder, sql } from 'kysely';

/** The team and change to exclude when resolving a hypothetical access result. */
export type AccessExclusion = TeamRemoval & { teamId: string };

type User = string | Expression<string>;

/** Identifies the project or session table in the enclosing query. */
export type AccessResource = { kind: 'project' | 'session'; alias: string };

/** SQL expressions describing effective access and the sources of that access. */
export interface EffectiveAccess {
  read: RawBuilder<boolean>;
  write: RawBuilder<boolean>;
  owner: RawBuilder<boolean>;
  direct: RawBuilder<boolean>;
  organizationManager: RawBuilder<boolean>;
  publicVisibility: RawBuilder<boolean>;
  via: RawBuilder<ResourceTeamGrant[]>;
  viaLink: RawBuilder<ShareLinkGrant[]>;
  readWithoutLink: RawBuilder<boolean>;
}

function included(
  exclusion: AccessExclusion | undefined,
  kind: AccessResource['kind'],
  resourceId: Expression<unknown>,
  userId: User,
) {
  if (exclusion === undefined) return sql`true`;
  if (exclusion.change === 'team') return sql`team.id <> ${exclusion.teamId}`;
  if (exclusion.change === 'member') {
    return sql`(team.id <> ${exclusion.teamId} or ${userId}::uuid <> ${exclusion.userId})`;
  }
  if (exclusion.kind !== kind) return sql`true`;
  return sql`(team.id <> ${exclusion.teamId} or ${resourceId} <> ${exclusion.resourceId})`;
}

function teamSources(
  userId: User,
  { kind, alias }: AccessResource,
  organization: Expression<unknown>,
  exclusion?: AccessExclusion,
) {
  const grantTable = kind === 'project' ? 'project_team_grants' : 'session_team_grants';
  const ref = sql.ref(`${alias}.id`);
  const access = kind === 'project' ? sql`'member'` : sql`grant_row.access`;
  return sql`
    select team.id, team.name, ${access} as access
    from ${sql.table(grantTable)} as grant_row
    join teams as team on team.id = grant_row.team_id
    join team_members as member on member.team_id = team.id
    where ${sql.ref(`grant_row.${kind}_id`)} = ${ref}
      and team.organization_id = ${organization}
      and member.user_id = ${userId}
      and ${included(exclusion, kind, ref, userId)}
  `;
}

function activeMember(organization: Expression<unknown>, userId: User, role = sql`true`) {
  return sql<boolean>`exists (
    select 1 from organization_members as organization_member
    join users as account on account.id = organization_member.user_id
    where organization_member.organization_id = ${organization}
      and organization_member.user_id = ${userId}
      and account.disabled_at is null and ${role}
  )`;
}

function teamProvenance(teams: Expression<unknown>) {
  return sql<ResourceTeamGrant[]>`(
    select coalesce(jsonb_agg(to_jsonb(source) order by source.name, source.id), '[]'::jsonb)
    from (${teams}) as source
  )`;
}

function linkProvenance(links: Expression<unknown>) {
  return sql<ShareLinkGrant[]>`(
    select coalesce(jsonb_agg(to_jsonb(source) order by source.id), '[]'::jsonb)
    from (${links}) as source
  )`;
}

function linkWrite(links: Expression<unknown>) {
  return sql<boolean>`exists (select 1 from (${links}) as source where source.role = 'write')`;
}

/**
 * Resolves access with correlated SQL. Predicates can be used in list filters and command
 * transactions. The provenance records all applicable sources, including redundant team and share-link grants.
 *
 * @param userId - Account id or a reference to the account in the outer query.
 * @param resource - Resource kind and its table alias in the outer query.
 * @param exclusion - Proposed removal to apply when resolving an impact preview.
 * @returns Read and write predicates and the access sources for the resource.
 */
export function effectiveAccess(
  userId: string | Expression<string>,
  resource: AccessResource,
  exclusion?: AccessExclusion,
): EffectiveAccess {
  const { kind, alias } = resource;
  const id = sql.ref(`${alias}.id`);
  if (kind === 'project') {
    const organization = sql.ref(`${alias}.organization_id`);
    const publicVisibility = sql<boolean>`${sql.ref(`${alias}.visibility`)} = 'public'`;
    const organizationManager = activeMember(
      organization,
      userId,
      sql`organization_member.role in ('owner', 'admin')`,
    );
    const direct = sql<boolean>`exists (
      select 1 from project_members as project_member
      where project_member.project_id = ${id} and project_member.user_id = ${userId}
    )`;
    const teams = teamSources(userId, resource, organization, exclusion);
    const grants = sql`(
      ${publicVisibility} or organization_member.role in ('owner', 'admin')
      or ${direct} or exists (${teams})
    )`;
    const links = shareLinkSources(userId, kind, id, organization);
    const readWithoutLink = activeMember(organization, userId, grants);
    const writeWithoutLink = activeMember(
      organization,
      userId,
      sql`organization_member.role <> 'viewer' and ${grants}`,
    );
    return {
      read: sql<boolean>`(${readWithoutLink} or exists (${links}))`,
      write: sql<boolean>`(${writeWithoutLink} or ${linkWrite(links)})`,
      readWithoutLink,
      viaLink: linkProvenance(links),
      direct,
      organizationManager,
      publicVisibility,
      owner: sql<boolean>`${sql.ref(`${alias}.owner_id`)} = ${userId}`,
      via: teamProvenance(teams),
    };
  }

  const projectId = sql.ref(`${alias}.project_id`);
  const organization = sql.ref('access_project.organization_id');
  const role = sql.ref(`${alias}.role`);
  const ordinarySession = sql<boolean>`${role} <> 'orchestrator'`;
  const active = sql<boolean>`exists (
    select 1 from users as account where account.id = ${userId} and account.disabled_at is null
  )`;
  const owner = sql<boolean>`${sql.ref(`${alias}.owner_id`)} = ${userId}`;
  const direct = sql<boolean>`exists (
    select 1 from session_collaborators as invite
    where invite.session_id = ${id} and invite.user_id = ${userId}
  )`;
  const inProject = (test: Expression<unknown>) => sql<boolean>`exists (
    select 1 from projects as access_project
    where access_project.id = ${projectId} and ${test}
  )`;
  const project = effectiveAccess(userId, { kind: 'project', alias: 'access_project' }, exclusion);
  const inherited = inProject(project.readWithoutLink);
  const orgOwner = inProject(
    activeMember(organization, userId, sql`organization_member.role = 'owner'`),
  );
  const grantedTeams = teamSources(userId, resource, organization, exclusion);
  const eligible = sql<boolean>`(${ordinarySession} or ${owner})`;
  const readWithoutLink = sql<boolean>`(
    ${active} and (
      (${projectId} is null and (${owner} or ${direct}))
      or (${eligible} and ${inherited})
      or (${ordinarySession} and ${inProject(sql`exists (${grantedTeams})`)})
    )
  )`;
  const teamWrite = inProject(sql`exists (
    select 1 from (${grantedTeams}) as source where source.access = 'write'
  )`);
  const directLinks = shareLinkSources(userId, 'session', id, organization);
  const links = sql`
    select id, role from (${directLinks}) as direct_link
    union all
    select id, case when ${owner} then role else 'watch' end as role
    from (${shareLinkSources(userId, 'project', projectId, organization)}) as project_link
  `;
  const linkedRead = sql<boolean>`(${ordinarySession} and ${inProject(sql`exists (${links})`)})`;
  const linkedWrite = sql<boolean>`(${ordinarySession} and ${inProject(linkWrite(links))})`;
  const write = sql<boolean>`(
    (${readWithoutLink} and (${owner} or ${orgOwner} or (${direct} and (${projectId} is null or ${inherited}))
      or (${ordinarySession} and ${teamWrite}))) or ${linkedWrite}
  )`;
  const via = sql<ResourceTeamGrant[]>`coalesce((
    select ${teamProvenance(sql`
      select inherited_team.id, inherited_team.name, 'watch' as access
      from (${teamSources(userId, { kind: 'project', alias: 'access_project' }, organization, exclusion)}) as inherited_team
      where ${eligible}
      union all
      select direct_team.* from (${grantedTeams}) as direct_team where ${ordinarySession}
    `)}
    from projects as access_project where access_project.id = ${projectId} and ${active}
  ), '[]'::jsonb)`;
  return {
    read: sql<boolean>`(${readWithoutLink} or ${linkedRead})`,
    readWithoutLink,
    write,
    viaLink: sql<ShareLinkGrant[]>`coalesce((
      select ${linkProvenance(links)}
      from projects as access_project where access_project.id = ${projectId} and ${ordinarySession}
    ), '[]'::jsonb)`,
    owner,
    direct,
    via,
    organizationManager: orgOwner,
    publicVisibility: inProject(project.publicVisibility),
  };
}
