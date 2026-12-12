import {
  composerSessionBySlug,
  emptyProject,
  project,
  statesProject,
  workerBySlug,
} from '../test/fixtures/v2/index.ts';

/*
 * What `pnpm --filter @app/web screenshots` captures. Add an entry when a PR
 * adds or changes a screen; see apps/web/README.md, "Screenshots".
 */

/** Directory of the design previews, relative to the repository root. */
export const MOCKUP_DIR = 'docs/design/v2/preview';

/** Viewports of the V2 design: desktop at 1440 × 940, phone at 390 × 844. */
export const VIEWPORTS = {
  desktop: { width: 1440, height: 940 },
  mobile: { width: 390, height: 844 },
} as const;

/** Name of a viewport of {@link VIEWPORTS}. */
export type ViewportName = keyof typeof VIEWPORTS;

/** One screenshot of the app. */
export interface Shot {
  /** File name stem, kebab-case; files are `<name>-<viewport>-<width>-app.png`. */
  name: string;
  /** App route to open (path and query). */
  route: string;
  /** Viewports to shoot; both by default. */
  viewports?: readonly ViewportName[];
  /** Capture the whole scrollable page (default) or only the viewport. */
  fullPage?: boolean;
  /** Whether the mocked API answers as logged in; true by default. */
  authenticated?: boolean;
  /** CSS selector to wait for before shooting, when network idle is not enough. */
  waitFor?: string;
  /**
   * Design file this screen implements, in {@link MOCKUP_DIR} (for example
   * `V2Board.html`). The harness shoots it too, named after the shot, at its
   * own viewport (mobile when the name contains "Mobile", else desktop).
   */
  mockup?: string;
  /** `localStorage` entries set before the page loads (layout preferences, JSON values). */
  storage?: Readonly<Record<string, string>>;
  /** Playwright selectors clicked in order before shooting (open a dialog, a drawer). */
  clicks?: readonly string[];
  /** Playwright selector hovered after the clicks (a row's hover state and hover card). */
  hover?: string;
  /** Text typed into fields after the clicks (a search query), as `[selector, text]` pairs. */
  fills?: readonly (readonly [selector: string, text: string])[];
}

/**
 * Route of a fixture session's page.
 *
 * @param slug - Fixture slug (`elf-run`).
 * @returns The path.
 */
function sessionRoute(slug: string): string {
  return `/sessions/${workerBySlug(slug).summary.id}`;
}

/**
 * Route of a composer fixture session's page.
 *
 * @param slug - Fixture slug (`composer-queued`).
 * @returns The path.
 */
function composerRoute(slug: string): string {
  return `/sessions/${composerSessionBySlug(slug).detail.id}`;
}

/** Selector of the composer's model pill. */
const MODEL_PILL = 'button[aria-label^="Model: "]';

/**
 * Selector of a sidebar session row's link.
 *
 * @param slug - Fixture slug (`elf-run`).
 * @returns The selector.
 */
function sidebarRow(slug: string): string {
  return `nav[aria-label="Main"] a[href="${sessionRoute(slug)}"]`;
}

/** Layout preference showing every session of cctf-2 in the sidebar (no "Show more"). */
const ALL_CCTF_SESSIONS = { [`shell.sessions.${project.id}.showAll`]: 'true' };

/**
 * Route of a project's board.
 *
 * @param projectId - Project id.
 * @returns The path.
 */
function boardRoute(projectId: string): string {
  return `/projects/${projectId}/board`;
}

/** The shots, in order. */
export const SHOTS: readonly Shot[] = [
  {
    name: 'foundations',
    route: '/dev/ui',
    waitFor: 'text=Components and states',
    mockup: 'V2Foundations.html',
  },
  { name: 'login', route: '/login', authenticated: false, fullPage: false },
  { name: 'home', route: '/', fullPage: false },
  // Session page, desktop: working, waiting for a permission answer, idle.
  {
    name: 'worker-info-working',
    mockup: 'V2WorkerInfo.html',
    route: sessionRoute('elf-run'),
    viewports: ['desktop'],
    fullPage: false,
  },
  {
    name: 'worker-info-permission',
    mockup: 'V2Conversation.html',
    route: sessionRoute('toy-debug-port'),
    viewports: ['desktop'],
    fullPage: false,
  },
  {
    name: 'worker-info-idle',
    mockup: 'V2Panels.html',
    route: sessionRoute('star-trails'),
    viewports: ['desktop'],
    fullPage: false,
  },
  // Sidebar expanded (home) and collapsed (session page).
  {
    name: 'navigation-expanded',
    route: '/',
    viewports: ['desktop'],
    fullPage: false,
    mockup: 'V2Navigation.html',
  },
  {
    name: 'navigation-collapsed',
    route: sessionRoute('elf-run'),
    viewports: ['desktop'],
    fullPage: false,
    storage: { 'shell.sidebarOpen': 'false' },
  },
  {
    name: 'create-session',
    mockup: 'V2Settings-General.html',
    route: '/',
    fullPage: false,
    clicks: ['button[aria-label="New task"]'],
  },
  // Rich timeline (features/session/timeline), side panel closed: a working turn
  // (plan, grouped calls, running command, task strip), a finished one (turn
  // fold, files changed), and their expanded forms.
  {
    name: 'timeline-working',
    mockup: 'V2Conversation.html',
    route: sessionRoute('santa-badge'),
    viewports: ['desktop'],
    fullPage: false,
    storage: { 'shell.sidePanelOpen': 'false' },
  },
  {
    name: 'timeline-working-expanded',
    route: sessionRoute('santa-badge'),
    viewports: ['desktop'],
    fullPage: false,
    storage: { 'shell.sidePanelOpen': 'false' },
    // The last click scrolls the cut output's "Show all" into view (and opens the edit below).
    clicks: [
      'button:has-text("Ran 4 tool calls")',
      'button:has-text("Ran python3 tools/shrink.py")',
      'button:has-text("Wrote challenge.toml")',
    ],
  },
  {
    name: 'timeline-finished',
    route: sessionRoute('christmas-bauble'),
    viewports: ['desktop'],
    fullPage: false,
    storage: { 'shell.sidePanelOpen': 'false' },
  },
  {
    name: 'timeline-finished-expanded',
    route: sessionRoute('christmas-bauble'),
    viewports: ['desktop'],
    fullPage: false,
    storage: { 'shell.sidePanelOpen': 'false' },
    clicks: [
      'button:has-text("Worked for")',
      'button:has-text("Ran 2 tool calls")',
      'button:has-text("Listed sessions")',
      'button:has-text("Wrote r5.md")',
    ],
  },
  {
    name: 'timeline-mobile',
    mockup: 'V2MobileSession.html',
    route: sessionRoute('santa-badge'),
    viewports: ['mobile'],
    fullPage: false,
  },
  {
    name: 'timeline-mobile-finished',
    route: sessionRoute('christmas-bauble'),
    viewports: ['mobile'],
    fullPage: false,
    clicks: ['button:has-text("Worked for")', 'button:has-text("Ran 2 tool calls")'],
  },
  // Projects in the sidebar: SPEC's ten sessions (one selected, one hovered with its card).
  {
    name: 'projects-sidebar',
    mockup: 'V2Navigation.html',
    route: sessionRoute('star-trails'),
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
  { name: 'archived-sessions', route: '/archived', fullPage: false },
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
    name: 'projects-mobile-drawer',
    mockup: 'V2MobileBoard.html',
    route: '/',
    viewports: ['mobile'],
    fullPage: false,
    clicks: ['button[aria-label="Open navigation"]'],
  },
  // Phone: session page, navigation drawer, side panel sheet.
  {
    name: 'mobile-session',
    mockup: 'V2MobileSession.html',
    route: sessionRoute('elf-run'),
    viewports: ['mobile'],
    fullPage: false,
  },
  {
    name: 'mobile-drawer',
    mockup: 'V2MobileBoard.html',
    route: sessionRoute('elf-run'),
    viewports: ['mobile'],
    fullPage: false,
    clicks: ['a[aria-label="Back to sessions"]', 'button[aria-label="Open navigation"]'],
  },
  {
    name: 'mobile-panel',
    mockup: 'V2MobilePanel.html',
    route: sessionRoute('elf-run'),
    viewports: ['mobile'],
    fullPage: false,
    clicks: ['button[aria-label="Show the session panel"]'],
  },
  // Composer: every state on one sheet (V2Composer.html's layout), then the real pages.
  {
    name: 'composer-sheet',
    route: '/dev/composer',
    viewports: ['desktop'],
    waitFor: 'text=Composer and pickers',
    mockup: 'V2Composer.html',
  },
  {
    name: 'composer-idle',
    route: composerRoute('composer-codex'),
    viewports: ['desktop'],
    fullPage: false,
  },
  {
    name: 'composer-queued',
    route: composerRoute('composer-queued'),
    viewports: ['desktop'],
    fullPage: false,
  },
  {
    name: 'composer-picker-claude',
    route: composerRoute('composer-queued'),
    viewports: ['desktop'],
    fullPage: false,
    clicks: [MODEL_PILL],
  },
  {
    name: 'composer-picker-codex',
    route: composerRoute('composer-codex'),
    viewports: ['desktop'],
    fullPage: false,
    clicks: [MODEL_PILL],
  },
  {
    name: 'composer-effort',
    route: composerRoute('composer-codex'),
    viewports: ['desktop'],
    fullPage: false,
    clicks: [MODEL_PILL, 'button[aria-label^="Effort: "]'],
  },
  {
    name: 'composer-approval',
    route: composerRoute('composer-codex'),
    viewports: ['desktop'],
    fullPage: false,
    clicks: ['button[aria-label^="Approval mode: "]'],
  },
  {
    name: 'create-session-picker',
    route: '/',
    fullPage: false,
    clicks: ['button[aria-label="New task"]', '[role="dialog"] button[aria-haspopup="dialog"]'],
  },
  {
    name: 'mobile-composer-queued',
    mockup: 'V2MobileSession.html',
    route: composerRoute('composer-queued'),
    viewports: ['mobile'],
    fullPage: false,
  },
  {
    name: 'mobile-composer-picker',
    route: composerRoute('composer-queued'),
    viewports: ['mobile'],
    fullPage: false,
    clicks: [MODEL_PILL],
  },
  {
    name: 'mobile-composer-effort',
    route: composerRoute('composer-codex'),
    viewports: ['mobile'],
    fullPage: false,
    clicks: [MODEL_PILL, 'button[aria-label^="Effort: "]'],
  },
  {
    name: 'mobile-composer-approval',
    route: composerRoute('composer-codex'),
    viewports: ['mobile'],
    fullPage: false,
    clicks: ['button[aria-label^="Approval mode: "]'],
  },
  // Board: cctf-2, a search, the empty board, every card state; phone tabs.
  {
    name: 'board',
    mockup: 'V2Board.html',
    route: boardRoute(project.id),
    viewports: ['desktop'],
    fullPage: false,
  },
  {
    name: 'board-search',
    mockup: 'V2Board.html',
    route: boardRoute(project.id),
    viewports: ['desktop'],
    fullPage: false,
    fills: [['input[aria-label="Search through board"]', 'iot']],
  },
  {
    name: 'board-empty',
    mockup: 'V2BoardCards.html',
    route: boardRoute(emptyProject.id),
    fullPage: false,
  },
  {
    name: 'board-states',
    mockup: 'V2BoardCards.html',
    route: boardRoute(statesProject.id),
    viewports: ['desktop'],
    fullPage: false,
  },
  {
    name: 'mobile-board',
    mockup: 'V2MobileBoard.html',
    route: boardRoute(project.id),
    viewports: ['mobile'],
    fullPage: false,
  },
  {
    name: 'mobile-board-review',
    route: boardRoute(project.id),
    viewports: ['mobile'],
    fullPage: false,
    clicks: ['[role="tab"]:has-text("In review")'],
  },
];
