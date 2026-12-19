import type { TeamImpact, TeamRemoval, TeamResource } from '@app/protocol';
import { sql } from 'kysely';
import type { DbOrTx } from '../db/database.js';
import { effectiveAccess } from './effective-access.js';

interface ImpactRow extends TeamResource {
  id: string;
  person: string;
  name: string;
  beforeRead: boolean;
  beforeWrite: boolean;
  afterRead: boolean;
  afterWrite: boolean;
}

function level(read: boolean, write: boolean): 'watch' | 'write' | null {
  return write ? 'write' : read ? 'watch' : null;
}

/**
 * Compares effective access with and without the selected team membership or grant.
 * @param db - Connection or snapshot transaction.
 * @param organizationId - Organization that owns the team and its resources.
 * @param teamId - Team being changed.
 * @param change - Proposed removal.
 * @returns The users and resources whose effective access decreases.
 */
export async function teamImpact(
  db: DbOrTx,
  organizationId: string,
  teamId: string,
  change: TeamRemoval,
): Promise<TeamImpact> {
  const exclusion = { ...change, teamId };
  const user = sql.ref<string>('affected_user.id');
  const projects = [
    effectiveAccess(user, { kind: 'project', alias: 'projects' }),
    effectiveAccess(user, { kind: 'project', alias: 'projects' }, exclusion),
  ] as const;
  const sessions = [
    effectiveAccess(user, { kind: 'session', alias: 'sessions' }),
    effectiveAccess(user, { kind: 'session', alias: 'sessions' }, exclusion),
  ] as const;
  const projectFilter =
    change.change !== 'grant'
      ? sql`true`
      : change.kind === 'project'
        ? sql`project_id = ${change.resourceId}`
        : sql`false`;
  const sessionFilter =
    change.change !== 'grant'
      ? sql`true`
      : change.kind === 'session'
        ? sql`session_id = ${change.resourceId}`
        : sql`false`;
  const memberFilter = change.change === 'member' ? sql`user_id = ${change.userId}` : sql`true`;
  const { rows } = await sql<ImpactRow>`
    with affected_user as (
      select account.id, coalesce(account.display_name, split_part(account.email, '@', 1)) as name
      from team_members join users as account on account.id = team_members.user_id
      where team_id = ${teamId} and ${memberFilter} and account.disabled_at is null
    ), affected_project as (
      select project_id from project_team_grants where team_id = ${teamId} and ${projectFilter}
    ), affected_session as (
      select session_id from session_team_grants where team_id = ${teamId} and ${sessionFilter}
      union
      select sessions.id from sessions join affected_project on affected_project.project_id = sessions.project_id
    )
    select affected_user.id, affected_user.name as person, 'project' as kind,
      projects.id as "resourceId", projects.name,
      ${projects[0].read} as "beforeRead", ${projects[0].write} as "beforeWrite",
      ${projects[1].read} as "afterRead", ${projects[1].write} as "afterWrite"
    from affected_project
    join projects on projects.id = affected_project.project_id
    cross join affected_user
    where projects.organization_id = ${organizationId}
    union all
    select affected_user.id, affected_user.name as person, 'session' as kind,
      sessions.id as "resourceId", sessions.name,
      ${sessions[0].read}, ${sessions[0].write}, ${sessions[1].read}, ${sessions[1].write}
    from affected_session
    join sessions on sessions.id = affected_session.session_id
    join projects on projects.id = sessions.project_id
    cross join affected_user
    where projects.organization_id = ${organizationId}
    order by person, id, kind, name, "resourceId"
  `.execute(db);

  const people = new Map<string, TeamImpact['people'][number]>();
  for (const row of rows) {
    const before = level(row.beforeRead, row.beforeWrite);
    const after = level(row.afterRead, row.afterWrite);
    if (before === null || before === after) continue;
    const person = people.get(row.id) ?? { id: row.id, name: row.person, resources: [] };
    person.resources.push({
      kind: row.kind,
      resourceId: row.resourceId,
      name: row.name,
      before,
      after,
    });
    people.set(row.id, person);
  }
  return { people: [...people.values()] };
}
