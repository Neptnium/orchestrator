import type { ShotGroup } from '../../../scripts/shots';
import {
  organizationAccount,
  sampleInvitationPreview,
  sampleInvitationToken,
  team,
} from '../../../test/fixtures/v2/organizations/data';
import { sharedSessionPath } from '../../../test/fixtures/v2/session/people';
import { project } from '../../../test/fixtures/v2/shared/project';
import { settingsHref } from '../project-settings/settings-url';
import { projectRecord } from '../../../test/fixtures/v2/shared/project';

const base = '/settings/organization';
const invite = `/invite#${sampleInvitationToken}`;
const owner = {
  organizationAccount: organizationAccount('owner', true),
  sampleProject: { ...projectRecord(), organizationId: team.id },
};

const teamMock = {
  ...owner,
  sampleProject: { ...project, organizationId: team.id, visibility: 'private' as const },
  teamSharing: true,
};
const sharingUrl = settingsHref(
  { pathname: `/projects/${project.id}/board`, search: {}, hash: '' },
  { projectId: project.id, tab: 'access' },
);

export default [
  {
    order: 135,
    shots: [
      {
        name: 'organization-settings',
        route: base,
        mock: owner,
        waitFor: 'input[required][maxlength]',
      },
      {
        name: 'organization-members',
        route: `${base}/members`,
        mock: owner,
        waitFor: 'table[aria-label="Members"]',
      },
      {
        name: 'organization-teams',
        route: `${base}/teams`,
        mock: teamMock,
        waitFor: 'ul[aria-label="Teams"]',
      },
      {
        name: 'team-access-impact',
        route: `${base}/teams`,
        mock: teamMock,
        clicks: [
          'ul[aria-label="Teams"] button:has-text("Design")',
          'button[aria-label="Remove Alex Morgan"]',
        ],
        waitForAfter: 'ul[aria-label="People affected"]',
      },
      {
        name: 'project-team-sharing',
        route: sharingUrl,
        mock: teamMock,
        waitFor: 'ul[aria-label="Team grants"]',
      },
      {
        name: 'session-team-sharing',
        route: sharedSessionPath('owner'),
        mock: teamMock,
        viewports: ['desktop'],
        fullPage: false,
        clicks: ['button:has-text("Add team")'],
        waitForAfter: '[role="dialog"]:has-text("Share with a team")',
      },
      {
        name: 'session-team-sharing-mobile',
        route: sharedSessionPath('owner'),
        mock: teamMock,
        viewports: ['mobile'],
        fullPage: false,
        clicks: ['button[aria-label="Show the session panel"]', 'button:has-text("Add team")'],
        waitForAfter: '[role="dialog"]:has-text("Share with a team")',
      },
      {
        // The top of the Policies page: the agent and model restrictions.
        name: 'organization-policies',
        route: `${base}/policies`,
        mock: owner,
        fullPage: false,
        waitFor: 'input[name="restrictAgents"]',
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
