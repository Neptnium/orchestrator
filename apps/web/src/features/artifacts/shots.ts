import { PUBLISHED_ARTIFACT_VIEW_PATH } from '@app/protocol';
import { organizationAccount } from '../../../test/fixtures/v2/organizations/data';
import { publicationFixtureToken } from './fixtures';
import { fixtureSessionPath } from '../../../test/fixtures/v2/shared/sessions.ts';
import type { ShotGroup } from '../../../scripts/shots';

export default [
  {
    order: 81,
    shots: [
      {
        name: 'artifact-publish-dialog',
        route: '/artifact-catalog',
        clicks: ['button[aria-label="Preview triage.md"]', 'button:text-is("Publish")'],
        waitForAfter: 'input[name="audience"]',
      },
      {
        name: 'artifact-publications-list',
        route: '/artifact-catalog',
        clicks: ['button[aria-label="Preview triage.md"]', 'button:text-is("Publications")'],
        waitForAfter: '[aria-label="Publication links"]',
      },
      {
        name: 'published-artifact-viewer',
        route: `${PUBLISHED_ARTIFACT_VIEW_PATH}#${publicationFixtureToken}`,
        authenticated: false,
        waitFor: 'iframe[sandbox=""]',
      },
      {
        name: 'artifact-publication-policy',
        route: '/settings/organization/policies',
        mock: { organizationAccount: organizationAccount('owner'), publicationPolicy: true },
        waitFor: 'input[name="blockAnonymousArtifacts"]',
        hover: 'input[name="blockAnonymousArtifacts"]',
      },
      {
        name: 'session-artifact-list',
        viewports: ['desktop'],
        route: fixtureSessionPath('elf-run'),
        clicks: ['button[aria-label="Artifacts"]'],
        waitForAfter: 'section[aria-label="Session artifacts"] li',
      },
      {
        name: 'session-artifact-list-mobile',
        route: fixtureSessionPath('elf-run'),
        viewports: ['mobile'],
        storage: { 'shell.sidePanelTab': '"artifacts"' },
        clicks: ['button[aria-label="Show the session panel"]'],
        waitForAfter: 'section[aria-label="Session artifacts"] li',
      },
      {
        name: 'artifact-catalog',
        route: '/artifact-catalog',
        waitFor: 'button[aria-label="Preview triage.md"]',
      },
      {
        name: 'artifact-catalog-preview',
        route: '/artifact-catalog',
        clicks: ['button[aria-label="Preview triage.md"]'],
        waitForAfter: '[role="dialog"] pre',
      },
      {
        name: 'artifact-comments-send',
        route: '/artifact-catalog',
        clicks: ['button[aria-label="Preview triage.md"]', 'button:text-is("Send to agent")'],
        fills: [
          [
            '[role="dialog"]:has(pre[aria-label="Message preview"]) textarea',
            'Please add the timestamps to the report.',
          ],
        ],
        waitForAfter: 'pre[aria-label="Message preview"]',
      },
      {
        name: 'artifact-comments-send-changed',
        route: '/artifact-catalog',
        mock: { artifactSendStatus: 'changed' },
        clicks: [
          'button[aria-label="Preview triage.md"]',
          'button:text-is("Send to agent")',
          '[role="dialog"]:has(pre[aria-label="Message preview"]) button[type="submit"]',
        ],
        waitForAfter: 'button:text-is("Refresh preview")',
      },
      {
        name: 'artifact-comments-image',
        route: '/artifact-catalog',
        clicks: ['button[aria-label="Preview radar-crop.webp"]'],
        waitForAfter: 'section[aria-label="Artifact comments"]',
      },
      {
        name: 'session-artifact-comments',
        route: fixtureSessionPath('elf-run'),
        viewports: ['desktop'],
        clicks: ['button[aria-label="Artifacts"]', 'button[aria-label="Preview triage.md"]'],
        waitForAfter: 'section[aria-label="Artifact comments"]',
      },
      {
        name: 'session-artifact-comments-mobile',
        route: fixtureSessionPath('elf-run'),
        viewports: ['mobile'],
        storage: { 'shell.sidePanelTab': '"artifacts"' },
        clicks: [
          'button[aria-label="Show the session panel"]',
          'button[aria-label="Preview triage.md"]',
        ],
        waitForAfter: 'section[aria-label="Artifact comments"]',
      },
      {
        name: 'artifact-catalog-empty',
        route: '/artifact-catalog',
        mock: { catalogArtifacts: [] },
      },
      {
        name: 'artifact-catalog-error',
        route: '/artifact-catalog',
        mock: { catalogStatus: 'error' },
      },
    ],
  },
] satisfies ShotGroup[];
