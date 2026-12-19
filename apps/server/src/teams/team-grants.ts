import type { Me, ResourceTeamGrant, ResourceTeams, TeamResource } from '@app/protocol';
import { sql } from 'kysely';
import { apiError } from '../common/api-error.js';
import type { Db, DbOrTx } from '../db/database.js';
import { organizationError, projectActor } from '../organizations/organization-access.js';
import {
  sessionManageCollaborators,
  sessionMembership,
} from '../organizations/resource-membership.js';
import { isAllowed } from '@app/protocol';
import { effectiveAccess } from './effective-access.js';

/** Organization and project identifiers and sharing privileges of the caller. */
export interface ResourceScope {
  organizationId: string;
  projectId: string;
  canManage: boolean;
}

/**
 * Looks up a resource in its organization and checks the caller's sharing privileges.
 * @param db - Connection or transaction.
 * @param resource - Resource being shared.
 * @param actor - Account requesting access.
 * @param lock - Lock the resource row before applying a change.
 * @returns The resource scope and sharing privileges.
 */
export async function teamResourceScope(
  db: DbOrTx,
  resource: TeamResource,
  actor: Me,
  lock = false,
): Promise<ResourceScope> {
  if (resource.kind === 'project') {
    const query = db
      .selectFrom('projects')
      .select(['id', 'organization_id'])
      .where('id', '=', resource.resourceId);
    const row = await (lock ? query.forUpdate() : query).executeTakeFirst();
    if (row === undefined) throw organizationError('not_found');
    const project = await projectActor(db, row.id, actor);
    return {
      organizationId: row.organization_id,
      projectId: row.id,
      canManage: isAllowed(project, 'project.access.manage'),
    };
  }
  const query = db
    .selectFrom('sessions')
    .innerJoin('projects', 'projects.id', 'sessions.project_id')
    .select([
      'projects.organization_id',
      'projects.id as projectId',
      'sessions.role',
      sql<boolean>`(
        ${sessionManageCollaborators(actor.id)} or exists (
          select 1 from organization_members as organization_admin
          where organization_admin.organization_id = projects.organization_id
            and organization_admin.user_id = ${actor.id} and organization_admin.role = 'admin'
        )
      )`.as('canManage'),
    ])
    .where('sessions.id', '=', resource.resourceId)
    .where(sessionMembership(actor.id));
  const row = await (lock ? query.forUpdate('sessions') : query).executeTakeFirst();
  if (row === undefined || row.role === 'orchestrator') throw organizationError('not_found');
  return {
    organizationId: row.organization_id,
    projectId: row.projectId,
    canManage: row.canManage,
  };
}

/**
 * Loads teams explicitly sharing a resource.
 * @param db - Connection or transaction.
 * @param resource - The resource being shared.
 * @param organizationId - Organization that owns the resource.
 * @returns The resource's team grants.
 */
export function resourceTeamGrants(db: DbOrTx, resource: TeamResource, organizationId: string) {
  const teams = db
    .selectFrom('teams')
    .select(['teams.id', 'teams.name'])
    .where('teams.organization_id', '=', organizationId)
    .orderBy('teams.name')
    .orderBy('teams.id');
  if (resource.kind === 'project') {
    return teams
      .innerJoin('project_team_grants', 'project_team_grants.team_id', 'teams.id')
      .where('project_team_grants.project_id', '=', resource.resourceId)
      .select(sql<'member'>`'member'`.as('access'))
      .execute();
  }
  return teams
    .innerJoin('session_team_grants', 'session_team_grants.team_id', 'teams.id')
    .where('session_team_grants.session_id', '=', resource.resourceId)
    .select('session_team_grants.access')
    .execute();
}

/**
 * Reads sharing details for a resource, including which team grants reach the viewer.
 * @param db - Database connection.
 * @param resource - The resource being shared.
 * @param actor - Account requesting access.
 * @returns Grants, eligible teams and provenance.
 */
export function resourceTeams(db: Db, resource: TeamResource, actor: Me): Promise<ResourceTeams> {
  return db
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (tx) => {
      const scope = await teamResourceScope(tx, resource, actor);
      const table = resource.kind === 'project' ? 'projects' : 'sessions';
      const [grants, candidates, access] = await Promise.all([
        resourceTeamGrants(tx, resource, scope.organizationId),
        scope.canManage
          ? tx
              .selectFrom('teams')
              .select(['id', 'name'])
              .where('organization_id', '=', scope.organizationId)
              .orderBy('name')
              .orderBy('id')
              .execute()
          : [],
        tx
          .selectFrom(table)
          .select(effectiveAccess(actor.id, { kind: resource.kind, alias: table }).via.as('via'))
          .where('id', '=', resource.resourceId)
          .executeTakeFirstOrThrow(),
      ]);
      const via = new Map<string, ResourceTeamGrant>();
      for (const grant of access.via) {
        if (!via.has(grant.id) || grant.access === 'write') via.set(grant.id, grant);
      }
      return { grants, candidates, via: [...via.values()], canManage: scope.canManage };
    });
}

/**
 * Refuses a sharing change when the viewer cannot manage the resource.
 * @param resource - The resource being shared.
 * @param scope - Sharing privileges of the authenticated viewer.
 * @throws HttpException when the viewer cannot manage sharing.
 */
export function requireTeamResourceManager(resource: TeamResource, scope: ResourceScope): void {
  if (scope.canManage) return;
  if (resource.kind === 'session') {
    throw apiError(
      403,
      'Only the session owner and organization owners and admins can manage team grants',
      {
        code: 'session_collaborator_manage_forbidden',
      },
    );
  }
  throw organizationError('role_required', 'admin');
}
