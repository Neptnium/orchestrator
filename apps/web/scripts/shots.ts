import type { MockApiOptions } from '../test/fixtures/v2/contracts';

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
  /** Initial state for feature-specific mock routes. */
  mock?: Partial<MockApiOptions>;
  /** CSS selector to wait for before shooting, when network idle is not enough. */
  waitFor?: string;
  /** CSS selector to wait for after the shot's interactions. */
  waitForAfter?: string;
  /**
   * Fails the run when the page reports a Content-Security-Policy violation
   * (the harness sends the deployed server's headers): for a shot whose
   * content must be drawn within the policy. Without it a violation is
   * printed as a warning.
   */
  strictPolicy?: boolean;
  /** Same-origin socket replies, in order, replayed for every connection. */
  webSockets?: readonly {
    /** URL pathname of the mock socket. */
    path: string;
    /** Text or binary replies to send on connection. */
    messages: readonly (string | Uint8Array)[];
    /** Close after sending the replies. */
    close?: boolean;
  }[];
  /**
   * Design file this screen implements, in {@link MOCKUP_DIR} (for example
   * `V2Board.html`). The harness shoots it too, named after the shot, at its
   * own viewport (mobile when the name contains "Mobile", else desktop).
   */
  mockup?: string;
  /** `localStorage` entries set before the page loads (layout preferences, JSON values). */
  storage?: Readonly<Record<string, string>>;
  /** Self-contained browser setup run before the app loads (e.g. browser capability mocks). */
  initScript?: () => void;
  /** Playwright selectors clicked in order before shooting (open a dialog, a drawer). */
  clicks?: readonly string[];
  /** Playwright selector hovered after the clicks (a row's hover state and hover card). */
  hover?: string;
  /** Text typed into fields after the clicks (a search query), as `[selector, text]` pairs. */
  fills?: readonly (readonly [selector: string, text: string])[];
}

/** A group of shots with an explicit position in the capture sequence. */
export interface ShotGroup {
  /** Lower numbers capture first. */
  order: number;
  /** Shots captured in declaration order. */
  shots: readonly Shot[];
}

const groups = import.meta.glob<readonly ShotGroup[]>('../src/**/shots.ts', {
  eager: true,
  import: 'default',
});

/** The discovered shots, in capture order. */
export const SHOTS: readonly Shot[] = Object.values(groups)
  .flat()
  .sort((a, b) => a.order - b.order)
  .flatMap(({ shots }) => shots);
