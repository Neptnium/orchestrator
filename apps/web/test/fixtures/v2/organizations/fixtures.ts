import {
  CreatedInvitationSchema,
  CreateInvitationRequestSchema,
  CreateOrganizationRequestSchema,
  CURRENT_ORGANIZATION_PATH,
  INVITATION_ACCEPT_PATH,
  INVITATION_PREVIEW_PATH,
  INVITATION_REGISTER_PATH,
  InvitationPreviewSchema,
  InvitationTokenRequestSchema,
  MeSchema,
  ORGANIZATION_ERROR_HTTP_STATUS,
  ORGANIZATIONS_API_PATH,
  OrganizationListSchema,
  OrganizationMemberListSchema,
  OrganizationMemberSchema,
  OrganizationSummarySchema,
  RegisterWithInvitationRequestSchema,
  SetCurrentOrganizationRequestSchema,
  UpdateMemberRequestSchema,
  UpdateOrganizationRequestSchema,
  invitationUrl,
  isAllowed,
  mayChangeRole,
  mayRevokeInvitation,
  organizationSlug,
  wouldLeaveNoOwner,
  type Invitation,
  type InvitationPreview,
  type Me,
  type OrganizationErrorCode,
  type OrganizationMember,
  type OrganizationSummary,
} from '@app/protocol';
import { account } from '../auth/account.ts';
import type {
  FixtureContribution,
  MockApiOptions,
  MockRequest,
  MockResponse,
  MockRoute,
} from '../contracts.ts';
import { json, noContent } from '../responses.ts';
import { fixtureId, fixtureTime } from '../shared/ids.ts';
import {
  organizationAccount,
  sampleInvitation,
  sampleInvitationPreview,
  sampleInvitationToken,
  sampleMembers,
  secondTeam,
  team,
} from './data.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** The account returned by auth routes in an organization scenario. */
    organizationAccount?: Me;
    /** Organization memberships for the active account. */
    organizations?: OrganizationSummary[];
    /** Memberships in the primary fixture organization. */
    organizationMembers?: OrganizationMember[];
    /** Invitations in the primary fixture organization. */
    organizationInvitations?: Invitation[];
    /** Optional invitation preview override for new-account and mismatch flows. */
    invitationPreview?: InvitationPreview;
    /** Error returned by public invitation token routes. */
    invitationError?: OrganizationErrorCode;
    /** Organizations in which deletion encounters a project. */
    organizationsWithProjects?: string[];
  }
}

/** Produces an organization error response with the contract's HTTP status. */
export function organizationFailure(code: OrganizationErrorCode): MockResponse {
  return json(ORGANIZATION_ERROR_HTTP_STATUS[code], {
    statusCode: ORGANIZATION_ERROR_HTTP_STATUS[code],
    error: 'Organization request rejected',
    message: code,
    code,
  });
}

function mine(options: Readonly<MockApiOptions>) {
  const role = options.organizationAccount?.currentOrganization?.role ?? 'owner';
  return options.organizations ?? [{ ...team, role }, secondTeam];
}

function roster(options: Readonly<MockApiOptions>) {
  return options.organizationMembers ?? sampleMembers(options.organizationAccount ?? account);
}

function invites(options: Readonly<MockApiOptions>) {
  return options.organizationInvitations ?? [sampleInvitation];
}

function invitationToken(invitation: Invitation) {
  return `${invitation.id}fixture`;
}

function preview(options: Readonly<MockApiOptions>, invitation?: Invitation): InvitationPreview {
  if (invitation === undefined) return options.invitationPreview ?? sampleInvitationPreview;
  const org = mine(options).find(({ id }) => id === invitation.organizationId) ?? team;
  return {
    organizationName: org.name,
    organizationSlug: org.slug,
    email: invitation.email,
    role: invitation.role,
    expiresAt: invitation.expiresAt,
    accountExists: invitation.email === (options.organizationAccount ?? account).email,
  };
}

function invitedAccount(info: InvitationPreview, options: Readonly<MockApiOptions>): Me {
  const org = mine(options).find(({ slug }) => slug === info.organizationSlug) ?? team;
  return {
    ...account,
    email: info.email,
    admin: false,
    currentOrganization: {
      id: org.id,
      name: info.organizationName,
      slug: info.organizationSlug,
      role: info.role,
    },
  };
}

function exit(options: Readonly<MockApiOptions>, id: string): Partial<MockApiOptions> {
  const organizations = mine(options).filter((org) => org.id !== id);
  const next = organizations[0];
  return {
    organizations,
    organizationAccount: {
      ...(options.organizationAccount ?? account),
      currentOrganization: next?.role == null ? null : { ...next, role: next.role },
    },
  };
}

function tokenRoute(method: 'preview' | 'accept' | 'register'): MockRoute {
  return {
    method: 'POST',
    path:
      method === 'preview'
        ? INVITATION_PREVIEW_PATH
        : method === 'accept'
          ? INVITATION_ACCEPT_PATH
          : INVITATION_REGISTER_PATH,
    public: method !== 'accept',
    respond: ({ body }, options) => {
      const parsed = (
        method === 'register' ? RegisterWithInvitationRequestSchema : InvitationTokenRequestSchema
      ).safeParse(body);
      if (!parsed.success) return organizationFailure('invitation_not_found');
      const invitation = invites(options).find((row) => invitationToken(row) === parsed.data.token);
      if (invitation === undefined && parsed.data.token !== sampleInvitationToken) {
        return organizationFailure('invitation_not_found');
      }
      if (options.invitationError !== undefined)
        return organizationFailure(options.invitationError);
      if (invitation?.status === 'expired') return organizationFailure('invitation_expired');
      if (invitation?.status === 'revoked') return organizationFailure('invitation_revoked');
      if (invitation?.status === 'accepted') return organizationFailure('invitation_used');
      const info = preview(options, invitation);
      if (method === 'preview') return json(200, info);
      if (method === 'register' && info.accountExists) return organizationFailure('account_exists');
      if (method === 'accept' && (options.organizationAccount ?? account).email !== info.email) {
        return organizationFailure('invitation_email_mismatch');
      }
      return json(200, invitedAccount(info, options));
    },
    update: ({ status, body }, request, options) => {
      if (status !== 200 || method === 'preview') return {};
      const { token } = InvitationTokenRequestSchema.parse(request.body);
      const organizationAccount = MeSchema.parse(JSON.parse(body));
      return {
        authenticated: true,
        organizationAccount,
        ...(token === sampleInvitationToken
          ? { invitationError: 'invitation_used' as const }
          : {
              organizationInvitations: invites(options).map((row) =>
                invitationToken(row) === token
                  ? ({ ...row, status: 'accepted', acceptedAt: fixtureTime(30) } as const)
                  : row,
              ),
            }),
      };
    },
  };
}

type Reply = { response: MockResponse; patch?: Partial<MockApiOptions> };

function organizationRoute(
  method: string,
  suffix: string,
  run: (
    request: MockRequest,
    options: Readonly<MockApiOptions>,
    organization: OrganizationSummary,
    other: string,
  ) => Reply,
): MockRoute {
  const reply = (
    request: MockRequest,
    options: Readonly<MockApiOptions>,
    match: readonly string[],
  ): Reply => {
    const organization = mine(options).find(({ id }) => id === match[1]);
    return organization === undefined
      ? { response: organizationFailure('not_found') }
      : run(request, options, organization, match[2] ?? '');
  };
  const path = new RegExp(`^${ORGANIZATIONS_API_PATH}/([^/]+)${suffix}$`);
  return {
    method,
    path,
    respond: (request, options, match) => reply(request, options, match).response,
    update: (result, request, options) =>
      result.status < 300
        ? (reply(request, options, path.exec(request.pathname) ?? []).patch ?? {})
        : {},
  };
}

function memberRoute(method: 'PATCH' | 'DELETE' | 'POST') {
  return organizationRoute(
    method,
    method === 'POST' ? '/leave' : '/members/([^/]+)',
    (request, options, organization, userId) => {
      const actor = {
        role: organization.role,
        instanceAdmin: options.organizationAccount?.admin === true,
      };
      const people = roster(options);
      const member = people.find(
        (person) =>
          person.userId ===
          (method === 'POST' ? (options.organizationAccount ?? account).id : userId),
      );
      if (member === undefined) return { response: organizationFailure('not_found') };
      const role = method === 'PATCH' ? UpdateMemberRequestSchema.parse(request.body).role : null;
      if (method !== 'POST' && !mayChangeRole(actor, member.role, role))
        return { response: organizationFailure('role_required') };
      if (
        wouldLeaveNoOwner(
          people.filter((person) => person.role === 'owner').length,
          member.role,
          role,
        )
      ) {
        return { response: organizationFailure('last_owner') };
      }
      const organizationMembers = people.flatMap((person) =>
        person !== member ? [person] : role === null ? [] : [{ ...person, role }],
      );
      const patch =
        method === 'POST'
          ? exit(options, organization.id)
          : {
              organizationMembers,
              organizations: mine(options).map((org) =>
                org.id !== organization.id
                  ? org
                  : {
                      ...org,
                      memberCount: organizationMembers.length,
                      role:
                        member.userId === (options.organizationAccount ?? account).id
                          ? role
                          : org.role,
                    },
              ),
            };
      return { response: role === null ? noContent() : json(200, { ...member, role }), patch };
    },
  );
}

export default {
  samples: [
    { name: 'organizations', schema: OrganizationListSchema, value: [team, secondTeam] },
    { name: 'organization account', schema: MeSchema, value: organizationAccount() },
    {
      name: 'organization members',
      schema: OrganizationMemberListSchema,
      value: sampleMembers(account),
    },
    { name: 'invitation preview', schema: InvitationPreviewSchema, value: sampleInvitationPreview },
  ],
  routes: [
    {
      method: 'GET',
      path: ORGANIZATIONS_API_PATH,
      respond: (_request, options) => json(200, mine(options)),
    },
    {
      method: 'POST',
      path: ORGANIZATIONS_API_PATH,
      respond: ({ body }, options) => {
        if (options.organizationAccount?.admin !== true)
          return organizationFailure('instance_admin_required');
        const { name, slug = organizationSlug(name) } = CreateOrganizationRequestSchema.parse(body);
        return json(201, {
          ...team,
          name,
          slug,
          id: fixtureId(24, mine(options).length + 1),
          memberCount: 1,
        });
      },
      update: ({ status, body }, _request, options) =>
        status === 201
          ? { organizations: [...mine(options), OrganizationSummarySchema.parse(JSON.parse(body))] }
          : {},
    },
    {
      method: 'PUT',
      path: CURRENT_ORGANIZATION_PATH,
      respond: ({ body }, options) => {
        const { organizationId } = SetCurrentOrganizationRequestSchema.parse(body);
        const current = mine(options).find(({ id }) => id === organizationId);
        return current?.role == null
          ? organizationFailure('not_found')
          : json(200, {
              ...(options.organizationAccount ?? account),
              currentOrganization: current,
            });
      },
      update: ({ status, body }, _request, options) =>
        status === 200
          ? { organizationAccount: MeSchema.parse(JSON.parse(body)), organizations: mine(options) }
          : {},
    },
    organizationRoute('GET', '', (_request, _options, organization) => ({
      response: json(200, organization),
    })),
    organizationRoute('PATCH', '', ({ body }, options, organization) => {
      if (
        !isAllowed(
          { role: organization.role, instanceAdmin: options.organizationAccount?.admin === true },
          'organization.update',
        )
      ) {
        return { response: organizationFailure('role_required') };
      }
      const updated = { ...organization, ...UpdateOrganizationRequestSchema.parse(body) };
      return {
        response: json(200, updated),
        patch: {
          organizations: mine(options).map((org) => (org.id === updated.id ? updated : org)),
          organizationAccount: {
            ...(options.organizationAccount ?? account),
            currentOrganization: updated.role === null ? null : { ...updated, role: updated.role },
          },
        },
      };
    }),
    organizationRoute('DELETE', '', (_request, options, organization) => {
      if (
        !isAllowed(
          { role: organization.role, instanceAdmin: options.organizationAccount?.admin === true },
          'organization.delete',
        )
      ) {
        return { response: organizationFailure('role_required') };
      }
      return options.organizationsWithProjects?.includes(organization.id)
        ? { response: organizationFailure('organization_not_empty') }
        : { response: noContent(), patch: exit(options, organization.id) };
    }),
    organizationRoute('GET', '/members', (_request, options) => ({
      response: json(
        200,
        roster(options).map((member) => OrganizationMemberSchema.parse(member)),
      ),
    })),
    memberRoute('PATCH'),
    memberRoute('DELETE'),
    memberRoute('POST'),
    organizationRoute('GET', '/invitations', (_request, options, organization) => ({
      response: isAllowed(
        { role: organization.role, instanceAdmin: options.organizationAccount?.admin === true },
        'invitations.read',
      )
        ? json(200, invites(options))
        : organizationFailure('role_required'),
    })),
    organizationRoute('POST', '/invitations', ({ body, origin }, options, organization) => {
      const request = CreateInvitationRequestSchema.parse(body);
      const actor = {
        role: organization.role,
        instanceAdmin: options.organizationAccount?.admin === true,
      };
      const previous = invites(options);
      const replaced = previous.find(
        ({ email, status }) => email === request.email && status === 'pending',
      );
      if (
        !mayChangeRole(actor, null, request.role) ||
        (replaced !== undefined && !mayRevokeInvitation(actor, replaced.role))
      ) {
        return { response: organizationFailure('role_required') };
      }
      if (roster(options).some(({ email }) => email === request.email))
        return { response: organizationFailure('already_member') };
      const invitation: Invitation = {
        ...sampleInvitation,
        ...request,
        organizationId: organization.id,
        id: fixtureId(25, previous.length + 1),
        expiresAt: fixtureTime(30 + request.expiresInHours * 60),
      };
      const token = invitationToken(invitation);
      return {
        response: json(
          201,
          CreatedInvitationSchema.parse({
            ...invitation,
            token,
            url: invitationUrl(origin ?? 'https://app.example.com', token),
          }),
        ),
        patch: {
          organizationInvitations: [
            invitation,
            ...previous.map((row) =>
              row === replaced
                ? ({ ...row, status: 'revoked', revokedAt: fixtureTime(30) } as const)
                : row,
            ),
          ],
        },
      };
    }),
    organizationRoute('DELETE', '/invitations/([^/]+)', (_request, options, organization, id) => {
      const rows = invites(options);
      const invitation = rows.find((row) => row.id === id);
      if (invitation === undefined) return { response: organizationFailure('not_found') };
      if (
        !mayRevokeInvitation(
          { role: organization.role, instanceAdmin: options.organizationAccount?.admin === true },
          invitation.role,
        )
      ) {
        return { response: organizationFailure('role_required') };
      }
      if (invitation.status === 'accepted')
        return { response: organizationFailure('invitation_used') };
      return {
        response: noContent(),
        patch: {
          organizationInvitations: rows.map((row) =>
            row.id === id ? { ...row, status: 'revoked', revokedAt: fixtureTime(30) } : row,
          ),
        },
      };
    }),
    tokenRoute('preview'),
    tokenRoute('accept'),
    tokenRoute('register'),
  ],
} satisfies FixtureContribution;
