import { SHARE_LINK_PAGE_PATH } from '@app/protocol';
import type { ShotGroup } from '../../../scripts/shots';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { project } from '../../../test/fixtures/v2/shared/project';
import { settingsHref } from '../project-settings/settings-url';
import { linkWriterPath, sharedLinkSessionPath, shareLinkFixtureToken } from './fixtures';

const projectSharingUrl = settingsHref(
  { pathname: `/projects/${project.id}/board`, search: {}, hash: '' },
  { projectId: project.id, tab: 'access' },
);

const projectMock = {
  organizationAccount: organizationAccount('owner', true),
  sampleProject: { ...project, organizationId: team.id, visibility: 'private' as const },
  teamSharing: true,
  shareLinkFixture: 'active' as const,
};

const launch = 'button:text-is("Share link")';
const panel = 'button[aria-label="Show the session panel"]';
const unavailable = `${SHARE_LINK_PAGE_PATH}#${shareLinkFixtureToken}`;

export default [
  {
    order: 145,
    shots: [
      {
        name: 'session-share-links',
        route: sharedLinkSessionPath,
        mock: projectMock,
        viewports: ['desktop'],
        clicks: [launch],
        waitForAfter: '[role="dialog"] [aria-label="Active links"]',
      },
      {
        name: 'session-share-links-mobile',
        route: sharedLinkSessionPath,
        mock: projectMock,
        viewports: ['mobile'],
        clicks: [panel, launch],
        waitForAfter: '[role="dialog"] [aria-label="Active links"]',
      },
      {
        name: 'project-share-links',
        route: projectSharingUrl,
        mock: projectMock,
        clicks: [launch],
        waitForAfter: '[role="dialog"] [aria-label="Active links"]',
      },
      {
        name: 'share-link-created',
        route: projectSharingUrl,
        mock: projectMock,
        clicks: [launch, 'button:text-is("Create link")'],
        waitForAfter: 'button:text-is("Copy link")',
      },
      {
        name: 'share-link-revoke',
        route: projectSharingUrl,
        mock: projectMock,
        clicks: [launch, 'button[aria-label="Revoke link 1"]'],
        waitForAfter: 'button:text-is("Revoke link")',
      },
      {
        name: 'session-link-writer',
        route: linkWriterPath,
        mock: { shareLinkFixture: 'link-reader' },
        waitFor: 'textarea',
      },
      {
        name: 'share-link-unavailable',
        route: unavailable,
        mock: { shareLinkFixture: 'unavailable' },
        waitFor: '[role="alert"]:has-text("This link is unavailable")',
      },
      {
        name: 'share-link-login',
        route: unavailable,
        authenticated: false,
        waitFor: 'button:text-is("Log in")',
      },
    ],
  },
] satisfies ShotGroup[];
