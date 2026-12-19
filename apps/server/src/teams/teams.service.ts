import { Inject, Injectable } from '@nestjs/common';
import type {
  AuditAction,
  Me,
  TeamGrant,
  TeamImpact,
  TeamList,
  TeamRemoval,
  TeamResource,
} from '@app/protocol';
import { sql } from 'kysely';
import { insertAuditEvent, userActor, type AuditOrigin } from '../audit/audit-record.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { apiError } from '../common/api-error.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import {
  organizationActor,
  organizationError,
  requireAction,
  selectedOrganization,
} from '../organizations/organization-access.js';
import { projectMembership, sessionMembership } from '../organizations/resource-membership.js';
import { lockOrganization } from '../organizations/organizations.service.js';
import {
  SANDBOX_TOKEN_REVOCATIONS,
  type SandboxTokenRevocations,
} from '../source-control/sandbox-token-revocations.js';
import { requireTeamResourceManager, resourceTeams, teamResourceScope } from './team-grants.js';
import { teamImpact } from './team-impact.js';

/** A team directory operation and the inputs needed to apply it. */
export type TeamChange =
  | { kind: 'create'; name: string }
  | { kind: 'rename'; name: string }
  | { kind: 'addMember'; userId: string }
  | { kind: 'remove'; change: TeamRemoval };

interface ChangeSignals {
  projects: string[];
  sessions: { id: string; projectId: string }[];
}

const personName = sql<string>`coalesce(users.display_name, split_part(users.email, '@', 1))`.as(
  'name',
);

async function teamManager(db: DbOrTx, organizationId: string, user: Me) {
  const { role } = await organizationActor(db, organizationId, user);
  requireAction({ role, instanceAdmin: false }, 'members.manage');
}

async function requireOwner(db: DbOrTx, organizationId: string) {
  const owner = await db
    .selectFrom('organization_members')
    .innerJoin('users', 'users.id', 'organization_members.user_id')
    .select('users.id')
    .where('organization_id', '=', organizationId)
    .where('role', '=', 'owner')
    .where('users.disabled_at', 'is', null)
    .executeTakeFirst();
  // Organization owners retain full access to every project, so preserving one
  // active owner also preserves project ownership independently of team grants.
  if (owner === undefined) throw organizationError('last_owner');
}

function findTeam(db: DbOrTx, organizationId: string, teamId: string) {
  return db
    .selectFrom('teams')
    .select(['id', 'name'])
    .where('id', '=', teamId)
    .where('organization_id', '=', organizationId)
    .executeTakeFirst();
}

async function originalTeam(db: DbOrTx, organizationId: string, teamId: string) {
  const team = await findTeam(db, organizationId, teamId);
  if (team === undefined) throw organizationError('not_found');
  return team;
}

async function directoryGrants(db: DbOrTx, teamIds: string[], userId?: string) {
  let projects = db
    .selectFrom('project_team_grants')
    .innerJoin('projects', 'projects.id', 'project_team_grants.project_id')
    .select([
      'team_id',
      'projects.id as resourceId',
      'projects.name',
      sql<TeamGrant['kind']>`'project'`.as('kind'),
      sql<TeamGrant['access']>`'member'`.as('access'),
    ])
    .where('team_id', 'in', teamIds);
  let sessions = db
    .selectFrom('session_team_grants')
    .innerJoin('sessions', 'sessions.id', 'session_team_grants.session_id')
    .select([
      'team_id',
      'sessions.id as resourceId',
      'sessions.name',
      sql<'session'>`'session'`.as('kind'),
      'session_team_grants.access',
    ])
    .where('team_id', 'in', teamIds);
  if (userId !== undefined) {
    projects = projects.where(projectMembership(userId));
    sessions = sessions.where(sessionMembership(userId));
  }
  const grants = await projects.unionAll(sessions).orderBy('kind').orderBy('name').execute();
  return grants.reduce((byTeam, { team_id, ...grant }) => {
    const group = byTeam.get(team_id) ?? [];
    group.push(grant);
    byTeam.set(team_id, group);
    return byTeam;
  }, new Map<string, TeamGrant[]>());
}

async function removalSignals(
  db: DbOrTx,
  teamId: string,
  change: TeamRemoval,
): Promise<ChangeSignals> {
  let projects = db
    .selectFrom('project_team_grants')
    .select('project_id')
    .where('team_id', '=', teamId);
  let sessions = db
    .selectFrom('session_team_grants')
    .innerJoin('sessions', 'sessions.id', 'session_team_grants.session_id')
    .select(['sessions.id', 'sessions.project_id as projectId'])
    .where('team_id', '=', teamId);
  if (change.change === 'grant') {
    if (change.kind === 'project') {
      projects = projects.where('project_id', '=', change.resourceId);
      sessions = sessions.where(sql<boolean>`false`);
    } else {
      projects = projects.where(sql<boolean>`false`);
      sessions = sessions.where('sessions.id', '=', change.resourceId);
    }
  }
  const [projectRows, sessionRows] = await Promise.all([projects.execute(), sessions.execute()]);
  return {
    projects: projectRows.map(({ project_id }) => project_id),
    sessions: sessionRows.flatMap(({ id, projectId }) =>
      projectId === null ? [] : [{ id, projectId }],
    ),
  };
}

async function removeGrant(tx: Tx, teamId: string, resource: TeamResource): Promise<boolean> {
  const result =
    resource.kind === 'project'
      ? await tx
          .deleteFrom('project_team_grants')
          .where('project_id', '=', resource.resourceId)
          .where('team_id', '=', teamId)
          .executeTakeFirst()
      : await tx
          .deleteFrom('session_team_grants')
          .where('session_id', '=', resource.resourceId)
          .where('team_id', '=', teamId)
          .executeTakeFirst();
  return result.numDeletedRows > 0n;
}

/** Manages teams and grants, recording each change in the same transaction. */
@Injectable()
export class TeamsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(SANDBOX_TOKEN_REVOCATIONS) private readonly gitTokens: SandboxTokenRevocations,
  ) {}

  /**
   * Lists all teams for managers and the viewer's teams for other organization members.
   * @param user - Account requesting the directory.
   * @param organizationId - Organization in scope.
   * @returns Teams with members and grants visible to the caller.
   */
  list(user: Me, organizationId: string): Promise<TeamList> {
    selectedOrganization(user, organizationId);
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (tx) => {
        const { role } = await organizationActor(tx, organizationId, user);
        requireAction({ role, instanceAdmin: false }, 'organization.read');
        const canManage = role === 'owner' || role === 'admin';
        let query = tx
          .selectFrom('teams')
          .select(['id', 'name'])
          .where('organization_id', '=', organizationId);
        if (!canManage) {
          query = query.where((eb) =>
            eb.exists(
              eb
                .selectFrom('team_members')
                .select('team_id')
                .whereRef('team_id', '=', 'teams.id')
                .where('user_id', '=', user.id),
            ),
          );
        }
        const teams = await query.orderBy('name').orderBy('id').execute();
        if (teams.length === 0) return { canManage, teams: [] };
        const ids = teams.map(({ id }) => id);
        const [roster, grants] = await Promise.all([
          tx
            .selectFrom('team_members')
            .innerJoin('users', 'users.id', 'team_members.user_id')
            .select(['team_id', 'users.id', personName, 'added_at'])
            .where('team_id', 'in', ids)
            .orderBy('name')
            .orderBy('users.id')
            .execute(),
          directoryGrants(tx, ids, canManage ? undefined : user.id),
        ]);
        const membersByTeam = new Map<string, TeamList['teams'][number]['members']>();
        for (const { team_id, added_at, ...member } of roster) {
          const members = membersByTeam.get(team_id) ?? [];
          members.push({ ...member, addedAt: added_at.toISOString() });
          membersByTeam.set(team_id, members);
        }
        return {
          canManage,
          teams: teams.map((team) => ({
            ...team,
            members: membersByTeam.get(team.id) ?? [],
            grants: grants.get(team.id) ?? [],
          })),
        };
      });
  }

  /**
   * Lists team grants and eligible teams for a project or session.
   * @param user - Account requesting sharing information.
   * @param resource - Resource being shared.
   * @returns The sharing snapshot.
   */
  sharing(user: Me, resource: TeamResource) {
    return resourceTeams(this.db, resource, user);
  }

  /**
   * Previews a removal without changing any grants.
   * @param user - Account requesting the preview.
   * @param scope - Organization directory or sharing surface that initiated the change.
   * @param teamId - Team being changed.
   * @param change - Proposed removal.
   * @returns Effective access changes grouped by person.
   */
  preview(
    user: Me,
    scope: string | TeamResource,
    teamId: string,
    change: TeamRemoval,
  ): Promise<TeamImpact> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (tx) => {
        const organizationId = await this.changeScope(tx, user, scope);
        await originalTeam(tx, organizationId, teamId);
        await requireOwner(tx, organizationId);
        return teamImpact(tx, organizationId, teamId, change);
      });
  }

  /**
   * Creates or edits a team, or removes a membership or grant.
   *
   * @remarks
   * Sandbox credential revocation for affected project grants is intentionally
   * project-wide, as it is for project visibility changes.
   *
   * @param user - Account making the change.
   * @param scope - Organization directory or sharing surface that initiated the change.
   * @param teamId - Team being changed, null for a new team.
   * @param input - Change to apply.
   * @param origin - Request audit origin.
   * @returns The team id and name, or null after deletion.
   */
  async change(
    user: Me,
    scope: string | TeamResource,
    teamId: string | null,
    input: TeamChange,
    origin: AuditOrigin,
  ) {
    const organizationId = await this.changeScope(this.db, user, scope);
    const { team, signals } = await this.db.transaction().execute(async (tx) => {
      await lockOrganization(tx, organizationId);
      await this.changeScope(tx, user, scope, true);
      const prior = teamId === null ? null : await originalTeam(tx, organizationId, teamId);
      const signals: ChangeSignals = { projects: [], sessions: [] };
      let team = prior;
      let action: AuditAction;
      let metadata: Record<string, unknown>;
      if (input.kind === 'create' || input.kind === 'rename') {
        if (input.name === prior?.name) return { team, signals };
        const collision = await tx
          .selectFrom('teams')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where(sql<boolean>`lower(name) = lower(${input.name}::text)`)
          .executeTakeFirst();
        if (collision !== undefined && collision.id !== prior?.id) {
          throw apiError(409, 'A team with this name already exists', { code: 'team_name_taken' });
        }
        team =
          prior === null
            ? await tx
                .insertInto('teams')
                .values({ organization_id: organizationId, name: input.name, created_by: user.id })
                .returning(['id', 'name'])
                .executeTakeFirstOrThrow()
            : await tx
                .updateTable('teams')
                .set({ name: input.name, updated_at: sql<Date>`now()` })
                .where('id', '=', prior.id)
                .returning(['id', 'name'])
                .executeTakeFirstOrThrow();
        action = prior === null ? 'team.created' : 'team.renamed';
        metadata = { name: team.name, previousName: prior?.name };
      } else {
        if (prior === null) throw organizationError('not_found');
        if (input.kind === 'addMember') {
          const member = await tx
            .selectFrom('organization_members')
            .innerJoin('users', 'users.id', 'organization_members.user_id')
            .select('users.id')
            .where('organization_id', '=', organizationId)
            .where('users.id', '=', input.userId)
            .where('users.disabled_at', 'is', null)
            .executeTakeFirst();
          if (member === undefined) throw organizationError('not_found');
          const result = await tx
            .insertInto('team_members')
            .values({
              team_id: prior.id,
              organization_id: organizationId,
              user_id: input.userId,
              added_by: user.id,
            })
            .onConflict((conflict) => conflict.doNothing())
            .executeTakeFirst();
          if (result.numInsertedOrUpdatedRows === 0n) return { team, signals };
          Object.assign(signals, await removalSignals(tx, prior.id, { change: 'team' }));
          action = 'team.member_added';
          metadata = { userId: input.userId };
        } else {
          const change = input.change;
          await requireOwner(tx, organizationId);
          Object.assign(signals, await removalSignals(tx, prior.id, change));
          const removed = await this.remove(tx, prior.id, change);
          if (!removed) return { team, signals: { projects: [], sessions: [] } };
          for (const projectId of signals.projects) {
            await this.gitTokens.revokeOutstanding(tx, { projectId });
          }
          if (change.change === 'team') {
            team = null;
            action = 'team.deleted';
            metadata = { name: prior.name };
          } else if (change.change === 'member') {
            action = 'team.member_removed';
            metadata = { userId: change.userId };
          } else {
            action = 'team.grant_removed';
            metadata = { resourceId: change.resourceId, resourceKind: change.kind };
          }
        }
      }
      await insertAuditEvent(tx, {
        action,
        actor: userActor(user),
        origin,
        organizationId,
        outcome: 'success',
        target: { kind: 'team', id: team?.id ?? prior?.id ?? null },
        metadata,
      });
      return { team, signals };
    });
    this.signal(signals);
    return team;
  }

  /**
   * Grants a team project access or the specified access to a session.
   * @param user - Account making the grant.
   * @param resource - Resource being shared.
   * @param teamId - Team receiving the grant.
   * @param access - Session permission, or undefined for a project grant.
   * @param origin - Request audit origin.
   */
  async share(
    user: Me,
    resource: TeamResource,
    teamId: string,
    access: 'watch' | 'write' | undefined,
    origin: AuditOrigin,
  ): Promise<void> {
    if ((resource.kind === 'session') !== (access !== undefined)) {
      throw apiError(400, 'Choose watch or write access for a session grant', {
        code: 'invalid_team_grant',
      });
    }
    const organizationId = await this.changeScope(this.db, user, resource);
    const signals = await this.db.transaction().execute(async (tx) => {
      await lockOrganization(tx, organizationId);
      const scope = await teamResourceScope(tx, resource, user, true);
      requireTeamResourceManager(resource, scope);
      await originalTeam(tx, scope.organizationId, teamId);
      const base = { team_id: teamId, added_by: user.id };
      const changed =
        access === undefined
          ? await tx
              .insertInto('project_team_grants')
              .values({ ...base, project_id: resource.resourceId, organization_id: organizationId })
              .onConflict((conflict) => conflict.doNothing())
              .executeTakeFirst()
          : await tx
              .insertInto('session_team_grants')
              .values({ ...base, session_id: resource.resourceId, access })
              .onConflict((conflict) =>
                conflict
                  .columns(['session_id', 'team_id'])
                  .doUpdateSet({ access, added_by: user.id, added_at: sql<Date>`now()` })
                  .where('session_team_grants.access', '!=', access),
              )
              .executeTakeFirst();
      if (changed.numInsertedOrUpdatedRows === 0n) return { projects: [], sessions: [] };
      await insertAuditEvent(tx, {
        action: 'team.grant_added',
        actor: userActor(user),
        origin,
        organizationId,
        outcome: 'success',
        target: { kind: 'team', id: teamId },
        metadata: {
          resourceId: resource.resourceId,
          resourceKind: resource.kind,
          access: access ?? 'member',
        },
      });
      return resource.kind === 'project'
        ? { projects: [scope.projectId], sessions: [] }
        : { projects: [], sessions: [{ id: resource.resourceId, projectId: scope.projectId }] };
    });
    this.signal(signals);
  }

  private async changeScope(db: DbOrTx, user: Me, scope: string | TeamResource, lock = false) {
    if (typeof scope === 'string') {
      selectedOrganization(user, scope);
      await teamManager(db, scope, user);
      return scope;
    }
    const resource = await teamResourceScope(db, scope, user, lock);
    requireTeamResourceManager(scope, resource);
    return resource.organizationId;
  }

  private async remove(tx: Tx, teamId: string, change: TeamRemoval) {
    switch (change.change) {
      case 'grant':
        return removeGrant(tx, teamId, change);
      case 'member': {
        const result = await tx
          .deleteFrom('team_members')
          .where('team_id', '=', teamId)
          .where('user_id', '=', change.userId)
          .executeTakeFirst();
        return result.numDeletedRows > 0n;
      }
      case 'team':
        await tx.deleteFrom('teams').where('id', '=', teamId).execute();
        return true;
    }
  }

  private signal({ projects, sessions }: ChangeSignals) {
    for (const session of sessions) this.bus.publish('session.changed', { sessionId: session.id });
    for (const projectId of new Set([
      ...projects,
      ...sessions.map((session) => session.projectId),
    ])) {
      this.bus.publish('project.access_changed', { projectId });
      this.bus.publish('project.changed', { projectId });
    }
  }
}
