import type { ShotGroup } from '../../../scripts/shots';
import { fixtureSessionPath } from '../../../test/fixtures/v2/shared/sessions.ts';

export default [
  {
    order: 120,
    shots: [
      {
        name: 'automation-navigation',
        route: '/automations',
        viewports: ['desktop'],
        mockup: 'V2Navigation.html',
      },
      {
        name: 'automations',
        route: '/automations',
        viewports: ['desktop'],
        mockup: 'V2Board.html',
      },
      {
        name: 'mobile-automations',
        route: '/automations',
        viewports: ['mobile'],
        mockup: 'V2MobileBoard.html',
      },
      {
        name: 'automation-editor',
        route: '/automations',
        clicks: [
          'button:has-text("New automation")',
          '[role="menuitem"]:has-text("Blank automation")',
        ],
        hover: 'ol[aria-label="Next runs"]',
      },
      {
        name: 'automation-edit',
        route: '/automations',
        clicks: ['button[aria-label="Edit Forensics verification"]'],
        hover: 'ol[aria-label="Next runs"]',
      },
      {
        name: 'automation-invalid-schedule',
        route: '/automations',
        clicks: [
          'button:has-text("New automation")',
          '[role="menuitem"]:has-text("Blank automation")',
        ],
        fills: [['input[aria-describedby$="-hint"]', '*/5 * * * *']],
      },
      {
        name: 'automation-history',
        route: '/automations',
        clicks: ['button[aria-label="Run history: Nightly triage"]'],
        hover: 'ol[aria-label="Runs"] li:first-child',
      },
      {
        name: 'automation-history-failed',
        route: '/automations',
        clicks: ['button[aria-label="Run history: Forensics verification"]'],
        hover: 'ol[aria-label="Runs"] li:first-child',
      },
      {
        name: 'automation-event-editor',
        route: '/automations',
        clicks: ['button[aria-label="Edit Fix failing CI"]'],
      },
      {
        name: 'automation-event-history',
        route: '/automations',
        clicks: ['button[aria-label="Run history: Fix failing CI"]'],
        hover: 'ol[aria-label="Runs"] li:first-child',
      },
      {
        name: 'automation-run-conflict',
        route: '/automations',
        clicks: ['button[aria-label="Run now: Check pending reviews"]'],
        hover: 'main [role="alert"]',
      },
      {
        name: 'automation-run-cooldown',
        route: '/automations',
        clicks: ['button[aria-label="Run now: Forensics verification"]'],
        hover: 'main [role="alert"]',
      },
      {
        name: 'automation-delete-confirmation',
        route: '/automations',
        clicks: ['button[aria-label="Delete Nightly triage"]'],
      },
      { name: 'automations-empty', route: '/automations', mock: { scheduledAutomationData: [] } },
      {
        name: 'mobile-automations-empty',
        route: '/automations',
        viewports: ['mobile'],
        mock: { scheduledAutomationData: [] },
      },
      {
        name: 'automation-new-menu',
        route: '/automations',
        clicks: ['button:has-text("New automation")'],
      },
      {
        name: 'automation-starter-editor',
        route: '/automations',
        mock: { scheduledAutomationData: [] },
        clicks: ['button[aria-label="Daily pull request summary"]'],
        hover: 'ol[aria-label="Next runs"]',
      },
      {
        name: 'automation-starter-event-editor',
        route: '/automations',
        mock: { scheduledAutomationData: [] },
        clicks: ['button[aria-label="Investigate failing CI"]'],
      },
      {
        name: 'automations-error',
        route: '/automations',
        mock: { scheduledFeatureState: 'error' },
      },
      {
        name: 'automations-unavailable',
        route: '/automations',
        mock: { scheduledFeatureState: 'unavailable' },
      },
      { name: 'artifacts', route: '/artifacts', viewports: ['desktop'], mockup: 'V2Board.html' },
      {
        name: 'mobile-artifacts',
        route: '/artifacts',
        viewports: ['mobile'],
        mockup: 'V2MobileBoard.html',
      },
      {
        name: 'artifacts-filtered',
        route: '/artifacts',
        fills: [['input[aria-label="Filter artifacts by name"]', '.png']],
      },
      { name: 'artifacts-empty', route: '/artifacts', mock: { artifactData: [] } },
      { name: 'artifacts-error', route: '/artifacts', mock: { scheduledFeatureState: 'error' } },
      {
        name: 'artifacts-unavailable',
        route: '/artifacts',
        mock: { scheduledFeatureState: 'unavailable' },
      },
      {
        name: 'session-artifacts',
        route: fixtureSessionPath('elf-run'),
        viewports: ['desktop'],
        clicks: ['button[aria-label="Artifacts"]'],
        hover: 'section[aria-label="Session artifacts"] li:first-child',
      },
    ],
  },
] satisfies readonly ShotGroup[];
