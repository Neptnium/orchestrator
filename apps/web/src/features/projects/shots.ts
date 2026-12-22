import { DriverInfoSchema } from '@app/protocol';
import { exampleSidebarPins } from '../../../test/fixtures/v2/pins/fixtures.ts';
import type { ShotGroup } from '../../../scripts/shots';
import {
  projectCreationMock,
  projectRepositoryUrl,
} from '../../../test/fixtures/v2/projects/creation.ts';
import { fixtureSessionPath } from '../../../test/fixtures/v2/shared/sessions.ts';
import { archivedProject } from '../../../test/fixtures/v2/projects/archive-data.ts';
import { project } from '../../../test/fixtures/v2/shared/project.ts';

// Only Claude (and the fake agent) connected, as in the QA3 fresh database.
const claudeOnlyCatalog = DriverInfoSchema.array().parse([
  { id: 'fake', available: true, reason: null },
  { id: 'claude-code', available: true, reason: null },
  ...['codex', 'gemini-cli', 'opencode', 'aider'].map((id) => ({
    id,
    available: false,
    reason: 'Connect it in Settings, Agent accounts',
  })),
]);

/**
 * Selector of a sidebar session row's link.
 *
 * @param slug - Fixture slug (`elf-run`).
 * @returns The selector.
 */
function sidebarRow(slug: string): string {
  return `nav[aria-label="Main"] a[href="${fixtureSessionPath(slug)}"]`;
}

/** Layout preference showing every session of cctf-2 in the sidebar (no "Show more"). */
const ALL_CCTF_SESSIONS = { [`shell.sessions.${project.id}.showAll`]: 'true' };

export default [
  {
    order: 50,
    shots: [
      {
        name: 'sidebar-pins',
        route: fixtureSessionPath('star-trails'),
        viewports: ['desktop'],
        fullPage: false,
        storage: ALL_CCTF_SESSIONS,
        mock: { sidebarPins: exampleSidebarPins },
        waitFor: 'button[aria-label="Unpin project"]',
      },
      {
        name: 'sidebar-pins-touch',
        route: `/projects/${project.id}`,
        viewports: ['mobile'],
        fullPage: false,
        mock: { sidebarPins: exampleSidebarPins },
        clicks: ['button[aria-label="Open navigation"]', 'button[aria-label="cctf-2 actions"]'],
      },
      {
        name: 'sidebar-pins-rail',
        route: `/projects/${project.id}`,
        viewports: ['desktop'],
        fullPage: false,
        storage: { 'shell.sidebarOpen': 'false' },
        mock: { sidebarPins: exampleSidebarPins },
        waitFor: 'nav a[aria-label="cctf-2"] [data-project-pin]',
      },
      ...(['desktop', 'mobile'] as const).flatMap((viewport) => {
        const suffix = viewport === 'mobile' ? '-touch' : '';
        const clicks = [
          ...(viewport === 'mobile' ? ['button[aria-label="Open navigation"]'] : []),
          'button[aria-label="Add project"]',
        ];
        const shot = {
          route: '/',
          viewports: [viewport],
          fullPage: false,
          mock: projectCreationMock,
          clicks,
          fills: [['[role="dialog"] input[type="url"]', projectRepositoryUrl]] as const,
        };
        return [
          { ...shot, name: `create-project-repository${suffix}` },
          {
            ...shot,
            name: `create-project-more-options${suffix}`,
            clicks: [...clicks, '[role="dialog"] button:text-is("More options")'],
          },
        ];
      }),
      // Projects in the sidebar: SPEC's ten sessions (one selected, one hovered with its card).
      {
        name: 'projects-sidebar',
        mockup: 'V2Navigation.html',
        route: fixtureSessionPath('star-trails'),
        viewports: ['desktop'],
        fullPage: false,
        storage: ALL_CCTF_SESSIONS,
        hover: sidebarRow('santa-badge'),
      },
      {
        name: 'projects-hover-card',
        mockup: 'V2Navigation.html',
        route: `/projects/${project.id}`,
        viewports: ['desktop'],
        fullPage: false,
        storage: ALL_CCTF_SESSIONS,
        hover: sidebarRow('star-trails'),
      },
      {
        name: 'projects-collapsed',
        mockup: 'V2Navigation.html',
        route: `/projects/${project.id}`,
        viewports: ['desktop'],
        fullPage: false,
        storage: { [`shell.project.${project.id}.open`]: 'false' },
      },
      {
        name: 'projects-sidebar-hidden',
        route: `/projects/${project.id}`,
        viewports: ['desktop'],
        fullPage: false,
        storage: { 'shell.sidebarOpen': 'false' },
      },
      { name: 'project-page', route: `/projects/${project.id}`, fullPage: false },
      {
        name: 'archived-sessions',
        route: '/archived',
        mock: { personalArchive: true },
        fullPage: false,
      },
      {
        name: 'archived-project-sessions',
        route: `/projects/${project.id}/archived`,
        fullPage: false,
      },
      {
        name: 'archived-projects',
        route: '/projects/archived',
        mock: { sampleProject: archivedProject },
        fullPage: false,
      },
      {
        name: 'sessions-sidebar-empty',
        route: `/projects/${project.id}`,
        mock: { emptyPersonalSessions: true },
        viewports: ['desktop'],
        hover: 'nav section:has(a[href="/archived"]) h2',
        fullPage: false,
      },
      {
        name: 'sessions-sidebar-empty-touch',
        route: `/projects/${project.id}`,
        mock: { emptyPersonalSessions: true },
        viewports: ['mobile'],
        clicks: ['button[aria-label="Open navigation"]'],
        fullPage: false,
      },
      {
        name: 'project-archive-menu',
        route: `/projects/${project.id}`,
        viewports: ['desktop'],
        clicks: ['button[aria-label="cctf-2 actions"]'],
        fullPage: false,
      },
      {
        name: 'project-archive-menu-touch',
        route: `/projects/${project.id}`,
        viewports: ['mobile'],
        clicks: ['button[aria-label="Open navigation"]', 'button[aria-label="cctf-2 actions"]'],
        fullPage: false,
      },
      {
        name: 'create-project',
        route: '/',
        fullPage: false,
        clicks: ['button[aria-label="Add project"]'],
        viewports: ['desktop'],
      },
      {
        name: 'new-project-task',
        route: `/projects/${project.id}`,
        fullPage: false,
        clicks: ['header button[aria-label="New task"]'],
      },
      {
        name: 'new-project-task-filled',
        route: `/projects/${project.id}`,
        fullPage: false,
        clicks: ['header button[aria-label="New task"]'],
        fills: [
          ['[role="dialog"] textarea, [role="dialog"] input[required]', 'Inspect the workspace'],
        ],
      },
      {
        name: 'new-project-task-agents',
        route: `/projects/${project.id}`,
        fullPage: false,
        mock: { driverCatalog: claudeOnlyCatalog },
        clicks: [
          'header button[aria-label="New task"]',
          '[role="dialog"] button[aria-haspopup="dialog"]',
        ],
      },
      {
        // The same picker as a running session, before the task's sandbox exists.
        name: 'new-project-task-options',
        route: `/projects/${project.id}`,
        fullPage: false,
        clicks: [
          'header button[aria-label="New task"]',
          '[role="dialog"] button[aria-haspopup="dialog"]',
          'button[aria-label="Claude Code"]',
          'button[aria-label^="Effort: "]',
        ],
        waitForAfter: '[role="menuitemcheckbox"]',
      },
      {
        name: 'projects-mobile-drawer',
        mockup: 'V2MobileBoard.html',
        route: '/',
        viewports: ['mobile'],
        fullPage: false,
        clicks: ['button[aria-label="Open navigation"]'],
      },
    ],
  },
] satisfies readonly ShotGroup[];
