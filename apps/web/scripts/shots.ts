import { workerBySlug } from '../test/fixtures/v2/index.ts';

/*
 * What `pnpm --filter @app/web screenshots` captures. Add an entry when a PR
 * adds or changes a screen; see apps/web/README.md, "Screenshots".
 */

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
}

/** The shots, in order. */
export const SHOTS: readonly Shot[] = [
  { name: 'foundations', route: '/dev/ui', waitFor: 'text=Components and states' },
  { name: 'login', route: '/login', authenticated: false, fullPage: false },
  { name: 'sessions', route: '/', fullPage: false },
  {
    name: 'session-elf-run',
    route: `/sessions/${workerBySlug('elf-run').summary.id}`,
    fullPage: false,
  },
];
