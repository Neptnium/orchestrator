import {
  CreatedInvitationSchema,
  CreateInvitationRequestSchema,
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
  OrganizationMemberViewSchema,
  RegisterWithInvitationRequestSchema,
  UpdateMemberRequestSchema,
  UpdateOrganizationRequestSchema,
  invitationUrl,
  isAllowed,
  mayChangeRole,
  mayRevokeInvitation,
  wouldLeaveNoOwner,
  type Invitation,
  type InvitationPreview,
  type Me,
  type OrganizationErrorCode,
  type OrganizationMember,
  type OrganizationMemberView,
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
  team,
} from './data.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** The account returned by auth routes in an organization scenario. */
    organizationAccount?: Me;
    /** Memberships in the primary fixture organization. */
    organizationMembers?: (OrganizationMember & Partial<OrganizationMemberView>)[];
    /** Invitations in the primary fixture organization. */
    organizationInvitations?: Invitation[];
    /** Optional invitation preview override for new-account and mismatch flows. */
    invitationPreview?: InvitationPreview;
    /** Error returned by public invitation token routes. */
    invitationError?: OrganizationErrorCode;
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

function deploymentOrganization(options: Readonly<MockApiOptions>): OrganizationSummary {
  return {
    ...team,
    ...options.organizationAccount?.currentOrganization,
    memberCount: roster(options).length,
  };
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
  const org = deploymentOrganization(options);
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
  const org = deploymentOrganization(options);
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
    const organization = deploymentOrganization(options);
    return organization.id !== match[1]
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

function memberRoute() {
  return organizationRoute(
    'PATCH',
    '/members/([^/]+)',
    (request, options, organization, userId) => {
      const me = options.organizationAccount ?? account;
      const actor = { role: organization.role, instanceAdmin: me.admin === true };
      const people = roster(options);
      const member = people.find((person) => person.userId === userId);
      if (member === undefined) return { response: organizationFailure('not_found') };
      const { role } = UpdateMemberRequestSchema.parse(request.body);
      if (!mayChangeRole(actor, member.role, role))
        return { response: organizationFailure('role_required') };
      if (
        wouldLeaveNoOwner(
          people.filter((person) => person.role === 'owner').length,
          member.role,
          role,
        )
      )
        return { response: organizationFailure('last_owner') };
      const updated = { ...member, role };
      return {
        response: json(200, updated),
        patch: {
          organizationMembers: people.map((person) => (person === member ? updated : person)),
          ...(userId === me.id && me.currentOrganization != null
            ? {
                organizationAccount: {
                  ...me,
                  currentOrganization: { ...me.currentOrganization, role },
                },
              }
            : {}),
        },
      };
    },
  );
}

export default {
  samples: [
    { name: 'organization discovery', schema: OrganizationListSchema, value: [team] },
    { name: 'organization account', schema: MeSchema, value: organizationAccount() },
    {
      name: 'organization members',
      schema: OrganizationMemberListSchema,
      value: sampleMembers(account).map((member) => OrganizationMemberViewSchema.parse(member)),
    },
    { name: 'invitation preview', schema: InvitationPreviewSchema, value: sampleInvitationPreview },
  ],
  routes: [
    {
      method: 'GET',
      path: ORGANIZATIONS_API_PATH,
      respond: (_request, options) => json(200, [deploymentOrganization(options)]),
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
          organizationAccount: {
            ...(options.organizationAccount ?? account),
            currentOrganization: updated.role === null ? null : { ...updated, role: updated.role },
          },
        },
      };
    }),
    organizationRoute('GET', '/members', (_request, options) => ({
      response: json(
        200,
        roster(options).map((member) => OrganizationMemberViewSchema.parse(member)),
      ),
    })),
    memberRoute(),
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
