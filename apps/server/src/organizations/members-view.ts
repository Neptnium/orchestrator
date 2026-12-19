import {
  MEMBER_DETAIL_LIMIT,
  type DirectoryStatus,
  type MemberDetail,
  type MemberTeam,
  type OrganizationMemberView,
} from '@app/protocol';
import { sql } from 'kysely';
import type { DbOrTx } from '../db/database.js';
import { effectiveAccess } from '../teams/effective-access.js';
import { organizationError } from './organization-access.js';

/** Session statuses that hold or are getting a sandbox: the member's running agents. */
const RUNNING_STATUSES = ['provisioning', 'ready', 'running', 'waiting_permission'] as const;

/** Facts about each member, keyed by account id. */
interface MemberFacts {
  teams: Map<string, MemberTeam[]>;
  sessions: Map<string, { running: number; lastActivityAt: Date | null }>;
  signIns: Map<string, Date>;
  agentAccounts: Map<string, number>;
  sso: Set<string>;
  scim: Set<string>;
}

/**
 * Lists an organization's members with their read-only facts: teams,
 * running sessions, connected agent accounts, last activity and identity
 * source. Seven grouped queries, whatever the number of members.
 *
 * @param db - Database or transaction.
 * @param organizationId - Authorized organization id.
 * @param userId - One member only, when given.
 * @returns The members, owners first, then by email.
 */
export async function memberViews(
  db: DbOrTx,
  organizationId: string,
  userId?: string,
): Promise<OrganizationMemberView[]> {
  let base = db
    .selectFrom('organization_members as membership')
    .innerJoin('users', 'users.id', 'membership.user_id')
    .select([
      'membership.user_id',
      'membership.role',
      'membership.created_at',
      'users.email',
      'users.display_name',
      'users.disabled_at',
    ])
    .where('membership.organization_id', '=', organizationId);
  if (userId !== undefined) base = base.where('membership.user_id', '=', userId);
  const rows = await base
    .orderBy(
      sql`case membership.role when 'owner' then 0 when 'admin' then 1 when 'member' then 2 else 3 end`,
    )
    .orderBy('users.email')
    .execute();
  if (rows.length === 0) return [];
  const facts = await memberFacts(
    db,
    organizationId,
    rows.map((row) => row.user_id),
  );
  return rows.map((row) => {
    const sessions = facts.sessions.get(row.user_id);
    const signIn = facts.signIns.get(row.user_id) ?? null;
    const activity = sessions?.lastActivityAt ?? null;
    const lastActive =
      activity === null ? signIn : signIn === null || activity > signIn ? activity : signIn;
    return {
      userId: row.user_id,
      email: row.email,
      role: row.role,
      joinedAt: row.created_at.toISOString(),
      disabled: row.disabled_at !== null,
      displayName: row.display_name,
      lastActiveAt: lastActive?.toISOString() ?? null,
      teams: facts.teams.get(row.user_id) ?? [],
      runningSessions: sessions?.running ?? 0,
      agentAccounts: facts.agentAccounts.get(row.user_id) ?? 0,
      sso: facts.sso.has(row.user_id),
      scim: facts.scim.has(row.user_id),
    };
  });
}

async function memberFacts(
  db: DbOrTx,
  organizationId: string,
  userIds: string[],
): Promise<MemberFacts> {
  const [teams, sessions, signIns, oidc, saml, accounts, scim] = await Promise.all([
    db
      .selectFrom('team_members')
      .innerJoin('teams', 'teams.id', 'team_members.team_id')
      .select(['team_members.user_id', 'teams.id', 'teams.name'])
      .where('team_members.organization_id', '=', organizationId)
      .where('team_members.user_id', 'in', userIds)
      .orderBy('teams.name')
      .execute(),
    db
      .selectFrom('sessions')
      .innerJoin('projects', 'projects.id', 'sessions.project_id')
      .select('sessions.owner_id')
      .select(
        sql<number>`(count(*) filter (where sessions.ended_at is null and sessions.status in (${sql.join(
          RUNNING_STATUSES.map((status) => sql.lit(status)),
        )})))::int`.as('running'),
      )
      .select(sql<Date | null>`max(sessions.last_activity_at)`.as('last_activity_at'))
      .where('projects.organization_id', '=', organizationId)
      .where('sessions.owner_id', 'in', userIds)
      .groupBy('sessions.owner_id')
      .execute(),
    db
      .selectFrom('auth_sessions')
      .select('user_id')
      .select(sql<Date>`max(created_at)`.as('at'))
      .where('user_id', 'in', userIds)
      .groupBy('user_id')
      .execute(),
    db
      .selectFrom('sso_identities')
      .select('user_id')
      .select(sql<Date>`max(last_login_at)`.as('at'))
      .where('user_id', 'in', userIds)
      .groupBy('user_id')
      .execute(),
    db
      .selectFrom('saml_identities')
      .select('user_id')
      .select(sql<Date>`max(last_login_at)`.as('at'))
      .where('user_id', 'in', userIds)
      .groupBy('user_id')
      .execute(),
    db
      .selectFrom('agent_accounts')
      .select('user_id')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('user_id', 'in', userIds)
      .where('removing', '=', false)
      .groupBy('user_id')
      .execute(),
    db
      .selectFrom('scim_users')
      .select('user_id')
      .where('organization_id', '=', organizationId)
      .where('deleted', '=', false)
      .where('user_id', 'in', userIds)
      .execute(),
  ]);
  const facts: MemberFacts = {
    teams: new Map(),
    sessions: new Map(),
    signIns: new Map(),
    agentAccounts: new Map(),
    sso: new Set([...oidc, ...saml].map((row) => row.user_id)),
    scim: new Set(scim.map((row) => row.user_id)),
  };
  for (const team of teams) {
    const list = facts.teams.get(team.user_id) ?? [];
    list.push({ id: team.id, name: team.name });
    facts.teams.set(team.user_id, list);
  }
  for (const row of sessions) {
    facts.sessions.set(row.owner_id, {
      running: row.running,
      lastActivityAt: row.last_activity_at === null ? null : new Date(row.last_activity_at),
    });
  }
  for (const row of [...signIns, ...oidc, ...saml]) {
    const at = new Date(row.at);
    const previous = facts.signIns.get(row.user_id);
    if (previous === undefined || at > previous) facts.signIns.set(row.user_id, at);
  }
  for (const row of accounts) {
    if (row.user_id !== null) facts.agentAccounts.set(row.user_id, row.count);
  }
  return facts;
}

/**
 * Reads one member for administrators: the member row, their projects and
 * sessions in the organization, their personal agent accounts (no secret
 * or hint) and their latest audit events. Projects and sessions are those
 * the caller may read (a member's orchestrator conversation stays theirs).
 *
 * @param db - Database or transaction.
 * @param organizationId - Authorized organization id.
 * @param userId - Member's account id.
 * @param callerId - The administrator's account id.
 * @returns The member detail.
 * @throws HttpException `not_found` when the account is not a member.
 */
export async function memberDetail(
  db: DbOrTx,
  organizationId: string,
  userId: string,
  callerId: string,
): Promise<MemberDetail> {
  const projectAccess = effectiveAccess(callerId, { kind: 'project', alias: 'projects' });
  const sessionAccess = effectiveAccess(callerId, { kind: 'session', alias: 'sessions' });
  const [member] = await memberViews(db, organizationId, userId);
  if (member === undefined) throw organizationError('not_found');
  const [projects, sessions, accounts, activity] = await Promise.all([
    db
      .selectFrom('projects')
      .select(['projects.id', 'projects.name', 'projects.owner_id'])
      .where('projects.organization_id', '=', organizationId)
      .where((eb) =>
        eb.or([
          eb('projects.owner_id', '=', userId),
          eb.exists(
            eb
              .selectFrom('project_members')
              .select('project_members.project_id')
              .whereRef('project_members.project_id', '=', 'projects.id')
              .where('project_members.user_id', '=', userId),
          ),
        ]),
      )
      .where(projectAccess.read)
      .orderBy('projects.name')
      .limit(MEMBER_DETAIL_LIMIT)
      .execute(),
    db
      .selectFrom('sessions')
      .innerJoin('projects', 'projects.id', 'sessions.project_id')
      .select([
        'sessions.id',
        'sessions.name',
        'sessions.title',
        'sessions.status',
        'sessions.project_id',
        'projects.name as project_name',
        'sessions.last_activity_at',
        'sessions.ended_at',
      ])
      .where('projects.organization_id', '=', organizationId)
      .where('sessions.owner_id', '=', userId)
      .where(sessionAccess.read)
      .orderBy('sessions.last_activity_at', 'desc')
      .limit(MEMBER_DETAIL_LIMIT)
      .execute(),
    db
      .selectFrom('agent_accounts')
      .select(['id', 'agent', 'kind', 'label', 'created_at', 'last_sign_in_at'])
      .where('user_id', '=', userId)
      .where('removing', '=', false)
      .orderBy('created_at')
      .limit(MEMBER_DETAIL_LIMIT)
      .execute(),
    db
      .selectFrom('audit_events')
      .select(['id', 'action', 'target_kind', 'outcome', 'occurred_at'])
      .where('organization_id', '=', organizationId)
      .where('actor_user_id', '=', userId)
      .orderBy('occurred_at', 'desc')
      .limit(MEMBER_DETAIL_LIMIT)
      .execute(),
  ]);
  return {
    member,
    projects: projects.map((project) => ({
      id: project.id,
      name: project.name,
      relation: project.owner_id === userId ? 'owner' : 'member',
    })),
    sessions: sessions.map((session) => ({
      id: session.id,
      title: session.title ?? session.name,
      status: session.status,
      projectId: session.project_id,
      projectName: session.project_name,
      lastActivityAt: session.last_activity_at.toISOString(),
      endedAt: session.ended_at?.toISOString() ?? null,
    })),
    agentAccounts: accounts.map((account) => ({
      id: account.id,
      agent: account.agent,
      kind: account.kind,
      label: account.label,
      createdAt: account.created_at.toISOString(),
      lastSignInAt: account.last_sign_in_at?.toISOString() ?? null,
    })),
    activity: activity.map((event) => ({
      id: event.id,
      action: event.action,
      targetKind: event.target_kind,
      outcome: event.outcome,
      occurredAt: event.occurred_at.toISOString(),
    })),
  };
}

/**
 * Reads whether single sign-on and SCIM are set up for an organization, and
 * when the directory last wrote a user or group.
 *
 * @param db - Database or transaction.
 * @param organizationId - Authorized organization id.
 * @returns The directory status.
 */
export async function directoryStatus(
  db: DbOrTx,
  organizationId: string,
): Promise<DirectoryStatus> {
  const [oidc, saml, scim, sync] = await Promise.all([
    db.selectFrom('sso_providers').select('id').limit(1).executeTakeFirst(),
    db
      .selectFrom('saml_providers')
      .select('id')
      .where((eb) =>
        eb.or([eb('organization_id', '=', organizationId), eb('organization_id', 'is', null)]),
      )
      .limit(1)
      .executeTakeFirst(),
    db
      .selectFrom('scim_settings')
      .select('credential_hash')
      .where('organization_id', '=', organizationId)
      .executeTakeFirst(),
    db
      .selectFrom('audit_events')
      .select(sql<Date | null>`max(occurred_at)`.as('at'))
      .where('organization_id', '=', organizationId)
      .where('outcome', '=', 'success')
      .where((eb) =>
        eb.or([eb('action', 'like', 'scim.user\\_%'), eb('action', 'like', 'scim.group\\_%')]),
      )
      .executeTakeFirst(),
  ]);
  const at = sync?.at ?? null;
  return {
    sso: oidc !== undefined || saml !== undefined,
    scim: (scim?.credential_hash ?? null) !== null,
    lastSyncAt: at === null ? null : new Date(at).toISOString(),
  };
}
