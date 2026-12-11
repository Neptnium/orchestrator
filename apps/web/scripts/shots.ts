import { workerBySlug } from '../test/fixtures/v2/index.ts';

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
  { name: 'sessions', route: '/', fullPage: false },
  {
    name: 'session-elf-run',
    route: `/sessions/${workerBySlug('elf-run').summary.id}`,
    fullPage: false,
  },
];
