import {
  AgentAccountsListSchema,
  DirectoryStatusSchema,
  MemberDetailSchema,
  OrganizationMemberListSchema,
  OrganizationMemberViewSchema,
  RepositoryGrantListSchema,
  type AgentAccountsList,
  type DirectoryStatus,
  type MemberDetail,
  type Me,
  type OrganizationMemberView,
  type RepositoryGrant,
} from '@app/protocol';
import type { FixtureContribution } from '../../../test/fixtures/v2/contracts.ts';
import { account } from '../../../test/fixtures/v2/auth/account.ts';
import { sampleMembers, team } from '../../../test/fixtures/v2/organizations/data.ts';
import { organizationFailure } from '../../../test/fixtures/v2/organizations/fixtures.ts';
import { json, noContent } from '../../../test/fixtures/v2/responses.ts';
import {
  FIXTURE_NOW_MINUTES,
  fixtureId,
  fixtureTime,
} from '../../../test/fixtures/v2/shared/ids.ts';

declare module '../../../test/fixtures/v2/contracts.ts' {
  interface MockApiOptions {
    /** `GET /api/organizations/:id/directory-status`; nothing set up by default. */
    directoryStatus?: DirectoryStatus;
    /** `GET /api/organizations/:id/agent-accounts`; no organization key by default. */
    organizationAgentKeys?: AgentAccountsList;
    /** `GET /api/organizations/:id/repository-grants`; none by default. */
    repositoryGrants?: RepositoryGrant[];
  }
}

const ago = (minutes: number) => fixtureTime(FIXTURE_NOW_MINUTES - minutes);

/** Teams of the rich roster. */
export const memberTeams = {
  payments: { id: fixtureId(73, 1), name: 'Payments' },
  platform: { id: fixtureId(73, 2), name: 'Platform' },
  finance: { id: fixtureId(73, 3), name: 'Finance' },
  data: { id: fixtureId(73, 4), name: 'Data' },
};

/**
 * A roster like the reference image: six people with teams, running agents
 * and last activity, the caller first.
 *
 * @param me - The signed-in account, in its organization role.
 * @returns The members.
 */
export function richRoster(me: Me): OrganizationMemberView[] {
  const person = (
    n: number,
    email: string,
    displayName: string,
    role: OrganizationMemberView['role'],
    teams: OrganizationMemberView['teams'],
    runningSessions: number,
    minutesAgo: number,
    extra: Partial<OrganizationMemberView> = {},
  ): OrganizationMemberView => ({
    userId: fixtureId(73, 100 + n),
    email,
    displayName,
    role,
    joinedAt: team.createdAt,
    disabled: false,
    teams,
    runningSessions,
    agentAccounts: runningSessions > 0 ? 1 : 0,
    lastActiveAt: ago(minutesAgo),
    sso: true,
    scim: true,
    ...extra,
  });
  return [
    {
      ...person(
        0,
        account.email,
        'Priya',
        me.currentOrganization?.role ?? 'owner',
        [memberTeams.payments],
        4,
        0,
        { agentAccounts: 2 },
      ),
      userId: account.id,
    },
    person(
      1,
      'omar@example.com',
      'Omar',
      'admin',
      [memberTeams.payments, memberTeams.platform],
      3,
      12,
    ),
    person(2, 'ahmed@example.com', 'Ahmed', 'member', [memberTeams.payments], 2, 60),
    person(3, 'sam@example.com', 'Sam', 'member', [memberTeams.platform], 1, 180),
    person(4, 'dana@example.com', 'Dana', 'viewer', [memberTeams.finance], 0, 2 * 24 * 60),
    person(5, 'lena@example.com', 'Lena', 'viewer', [memberTeams.data], 0, 5 * 24 * 60, {
      scim: false,
      sso: false,
    }),
  ];
}

/** Directory status with single sign-on and a SCIM sync four minutes ago. */
export const syncedDirectory: DirectoryStatus = { sso: true, scim: true, lastSyncAt: ago(4) };

/** Organization provider keys of the screenshots. */
export const organizationKeys: AgentAccountsList = {
  accounts: [
    {
      id: fixtureId(73, 201),
      agent: 'claude-code',
      kind: 'api_key',
      label: 'Payments team key',
      hint: 'sk-ant-api03-…x7Qa',
      status: 'ready',
      isDefault: true,
      createdAt: ago(9000),
      updatedAt: ago(9000),
      lastSignInAt: null,
    },
  ],
  agents: [],
  logins: [],
  encryptionAvailable: true,
};

/** Repository grants of the screenshots. */
export const sampleGrants: RepositoryGrant[] = [
  {
    id: fixtureId(73, 301),
    organizationId: team.id,
    connectionId: fixtureId(73, 310),
    connectionIdentity: 'github-app · platform-studio',
    stale: false,
    pattern: 'platform-studio/payments-api',
    createdBy: 'priya@example.com',
    createdAt: ago(20000),
  },
  {
    id: fixtureId(73, 302),
    organizationId: team.id,
    connectionId: fixtureId(73, 310),
    connectionIdentity: 'github-app · platform-studio',
    stale: false,
    pattern: 'platform-studio/ledger-service',
    createdBy: 'priya@example.com',
    createdAt: ago(20000),
  },
];

/**
 * The detail of one member, built from the roster row.
 *
 * @param member - The member row.
 * @returns The detail.
 */
export function sampleDetail(member: OrganizationMemberView): MemberDetail {
  return {
    member,
    projects: [
      { id: fixtureId(73, 401), name: 'payments-api', relation: 'owner' },
      { id: fixtureId(73, 402), name: 'ledger-service', relation: 'member' },
    ],
    sessions: [
      {
        id: fixtureId(73, 501),
        title: 'Retry failed webhooks',
        status: 'running',
        projectId: fixtureId(73, 401),
        projectName: 'payments-api',
        lastActivityAt: ago(2),
        endedAt: null,
      },
      {
        id: fixtureId(73, 502),
        title: 'Reconcile ledger exports',
        status: 'stopped',
        projectId: fixtureId(73, 402),
        projectName: 'ledger-service',
        lastActivityAt: ago(300),
        endedAt: ago(290),
      },
    ],
    agentAccounts: [
      {
        id: fixtureId(73, 601),
        agent: 'claude-code',
        kind: 'cli_login',
        label: 'Work subscription',
        createdAt: ago(30000),
        lastSignInAt: ago(60),
      },
    ],
    activity: [
      {
        id: '9001',
        action: 'session.create',
        targetKind: 'session',
        outcome: 'success',
        occurredAt: ago(2),
      },
      {
        id: '9000',
        action: 'team.member_added',
        targetKind: 'team',
        outcome: 'success',
        occurredAt: ago(600),
      },
    ],
  };
}

const organizationPath = (suffix: string) => new RegExp(`^/api/organizations/([^/]+)${suffix}$`);

export default {
  samples: [
    {
      name: 'rich member roster',
      schema: OrganizationMemberListSchema,
      value: richRoster(account),
    },
    {
      name: 'member detail',
      schema: MemberDetailSchema,
      value: sampleDetail(OrganizationMemberViewSchema.parse(richRoster(account).at(1))),
    },
    { name: 'synced directory', schema: DirectoryStatusSchema, value: syncedDirectory },
    { name: 'organization keys', schema: AgentAccountsListSchema, value: organizationKeys },
    { name: 'repository grants', schema: RepositoryGrantListSchema, value: sampleGrants },
  ],
  routes: [
    {
      method: 'DELETE',
      path: organizationPath('/members/([^/]+)'),
      respond: (_request, options, match) => {
        const roster =
          options.organizationMembers ?? sampleMembers(options.organizationAccount ?? account);
        return roster.some((person) => person.userId === match[2])
          ? json(200, {
              stoppedSessions: 0,
              transferredProjects: [],
              newOwnerId: null,
              removedTeams: 0,
              revokedInvitations: 0,
            })
          : organizationFailure('not_found');
      },
      update: (response, request, options) => {
        if (response.status >= 300) return {};
        const userId = request.pathname.split('/').at(-1);
        const roster =
          options.organizationMembers ?? sampleMembers(options.organizationAccount ?? account);
        return {
          organizationMembers: roster.map((person) =>
            person.userId === userId ? { ...person, disabled: true, teams: [] } : person,
          ),
        };
      },
    },
    {
      method: 'GET',
      path: organizationPath('/directory-status'),
      respond: (_request, options) =>
        json(200, options.directoryStatus ?? { sso: false, scim: false, lastSyncAt: null }),
    },
    {
      method: 'GET',
      path: organizationPath('/members/([^/]+)'),
      respond: (_request, options, match) => {
        const roster =
          options.organizationMembers ?? sampleMembers(options.organizationAccount ?? account);
        const member = roster.find((person) => person.userId === match[2]);
        return member === undefined
          ? organizationFailure('not_found')
          : json(200, sampleDetail(OrganizationMemberViewSchema.parse(member)));
      },
    },
    {
      method: 'GET',
      path: organizationPath('/agent-accounts'),
      respond: (_request, options) =>
        json(
          200,
          options.organizationAgentKeys ?? {
            accounts: [],
            agents: [],
            logins: [],
            encryptionAvailable: true,
          },
        ),
    },
    {
      method: 'DELETE',
      path: organizationPath('/agent-accounts/([^/]+)'),
      respond: () => noContent(),
    },
    {
      method: 'GET',
      path: organizationPath('/repository-grants'),
      respond: (_request, options) => json(200, options.repositoryGrants ?? []),
    },
    {
      method: 'DELETE',
      path: /^\/api\/instance\/repository-grants\/([^/]+)$/,
      respond: () => noContent(),
    },
  ],
} satisfies FixtureContribution;
