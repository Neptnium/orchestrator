import type { ShotGroup } from '../../../scripts/shots';
import {
  organizationAccount,
  sampleInvitationPreview,
  sampleInvitationToken,
  team,
} from '../../../test/fixtures/v2/organizations/data';
import { projectRecord } from '../../../test/fixtures/v2/shared/project';

const base = '/settings/organization';
const invite = `/invite#${sampleInvitationToken}`;
const owner = {
  organizationAccount: organizationAccount('owner', true),
  sampleProject: { ...projectRecord(), organizationId: team.id },
};

export default [
  {
    order: 135,
    shots: [
      {
        name: 'organization-settings',
        route: base,
        mock: owner,
        waitFor: 'button:has-text("Delete organization")',
      },
      {
        name: 'organization-members',
        route: `${base}/members`,
        mock: owner,
        waitFor: 'button[aria-label="Leave organization"]:disabled',
      },
      {
        name: 'organization-invitations',
        route: `${base}/invitations`,
        mock: owner,
        waitFor: 'ul[aria-label="Invitations"]',
      },
      {
        name: 'organization-invite-existing',
        route: invite,
        authenticated: false,
        waitFor: 'input[autocomplete="current-password"]',
      },
      {
        name: 'organization-invite-register',
        route: invite,
        authenticated: false,
        mock: { invitationPreview: { ...sampleInvitationPreview, accountExists: false } },
        waitFor: 'input[autocomplete="new-password"]',
      },
      {
        name: 'organization-invite-revoked',
        route: invite,
        authenticated: false,
        mock: { invitationError: 'invitation_revoked' },
        waitFor: '[role="alert"]',
      },
    ],
  },
] satisfies readonly ShotGroup[];
