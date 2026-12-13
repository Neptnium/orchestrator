import {
  type Invitation,
  type InvitationPreview,
  type Me,
  type OrganizationMember,
  type OrganizationRole,
  type OrganizationSummary,
} from '@app/protocol';
import { account } from '../auth/account.ts';
import { fixtureId, fixtureTime } from '../shared/ids.ts';

/** Organization opened by the organization settings fixtures. */
export const team: OrganizationSummary = {
  id: fixtureId(24, 1),
  name: 'Platform Studio',
  slug: 'platform-studio',
  role: 'owner',
  memberCount: 2,
  createdAt: fixtureTime(0),
};

/** Second membership used when switching or leaving. */
export const secondTeam: OrganizationSummary = {
  ...team,
  id: fixtureId(24, 2),
  name: 'Research Lab',
  slug: 'research-lab',
  role: 'viewer',
  memberCount: 1,
};

/** Invitation page's synthetic token, never issued by a running server. */
export const sampleInvitationToken = 'a'.repeat(43);

/** Current account with one of the roles used in component and browser tests. */
export function organizationAccount(role: OrganizationRole = 'owner', admin = false): Me {
  const { id, name, slug } = team;
  return { ...account, admin, currentOrganization: { id, name, slug, role } };
}

/** The sample organization roster, with the caller in the configured role. */
export function sampleMembers(me: Me): OrganizationMember[] {
  return [
    {
      userId: account.id,
      email: account.email,
      role: me.currentOrganization?.role ?? 'owner',
      joinedAt: team.createdAt,
    },
    {
      userId: fixtureId(1, 25),
      email: 'alex@example.com',
      role: 'member',
      joinedAt: team.createdAt,
    },
  ];
}

/** A pending invitation for a test address. */
export const sampleInvitation: Invitation = {
  id: fixtureId(25, 1),
  organizationId: team.id,
  email: 'sam@example.com',
  role: 'member',
  status: 'pending',
  invitedBy: account.email,
  createdAt: fixtureTime(30),
  expiresAt: fixtureTime(30 + 7 * 24 * 60),
  acceptedAt: null,
  revokedAt: null,
};

/** The public preview of a valid invitation. */
export const sampleInvitationPreview: InvitationPreview = {
  organizationName: team.name,
  organizationSlug: team.slug,
  email: account.email,
  role: 'member',
  expiresAt: sampleInvitation.expiresAt,
  accountExists: true,
};
