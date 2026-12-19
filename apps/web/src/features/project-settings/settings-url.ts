import { IdSchema } from '@app/protocol';
import { defaultStringifySearch } from '@tanstack/react-router';

/*
 * Where the project settings modal is open: two search parameters on
 * whatever page is behind it, so a tab can be linked and survives a reload
 * (`?settings=<projectId>&settingsTab=agents`). The page behind keeps its
 * own path and parameters.
 */

/** Tabs of the modal, in the order of its navigation. */
export const SETTINGS_TABS = [
  'general',
  'repositories',
  'access',
  'agents',
  'scripts',
  'environment',
  'mcp',
  'cues',
  'memory',
  'notifications',
  'issue-tracker',
  'webhooks',
] as const;

/** A tab of the modal. */
export type SettingsTab = (typeof SETTINGS_TABS)[number];

/** Names of the tabs, as the navigation and the titles show them. */
export const SETTINGS_TAB_LABELS: Readonly<Record<SettingsTab, string>> = {
  general: 'General',
  repositories: 'Repositories',
  access: 'Access',
  agents: 'Agents',
  scripts: 'Scripts',
  environment: 'Environment',
  mcp: 'MCP servers',
  cues: 'Cues',
  memory: 'Memory',
  notifications: 'Notifications',
  'issue-tracker': 'Issue tracker',
  webhooks: 'Webhooks',
};

/** Search parameter holding the id of the project whose settings are open. */
export const SETTINGS_PARAM = 'settings';

/** Search parameter holding the open tab; absent: General on desktop, the navigation on phones. */
export const SETTINGS_TAB_PARAM = 'settingsTab';

/** The open settings: a project and, unless the navigation is shown on its own, a tab. */
export interface SettingsLocation {
  /** Project id. */
  projectId: string;
  /** Open tab, or null (General on desktop, the navigation screen on phones). */
  tab: SettingsTab | null;
}

/**
 * Tells whether a value is a tab id.
 *
 * @param value - Any value.
 * @returns True for one of {@link SETTINGS_TABS}.
 */
export function isSettingsTab(value: unknown): value is SettingsTab {
  return typeof value === 'string' && (SETTINGS_TABS as readonly string[]).includes(value);
}

/**
 * Reads the open settings from a page's parsed search parameters.
 *
 * @param search - The router's parsed search object (any route's).
 * @returns The project and tab, or null when the modal is closed (no
 *   parameter, or an id that is not a UUID). An unknown tab reads as null.
 */
export function readSettingsSearch(search: object): SettingsLocation | null {
  const params = search as Readonly<Record<string, unknown>>;
  const projectId = params[SETTINGS_PARAM];
  if (!IdSchema.safeParse(projectId).success) return null;
  const tab = params[SETTINGS_TAB_PARAM];
  return { projectId: projectId as string, tab: isSettingsTab(tab) ? tab : null };
}

/** The parts of a router location {@link settingsHref} needs. */
export interface PageLocation {
  /** Path of the page behind. */
  pathname: string;
  /** Its parsed search parameters (any route's). */
  search: object;
  /** Its hash, without `#`. */
  hash: string;
}

/**
 * Builds the URL of the page behind with the settings open at a tab, or
 * closed.
 *
 * @param page - The current location.
 * @param next - Settings to show, or null to close them.
 * @returns The href, keeping the page's path, other parameters and hash.
 */
export function settingsHref(page: PageLocation, next: SettingsLocation | null): string {
  const {
    [SETTINGS_PARAM]: _project,
    [SETTINGS_TAB_PARAM]: _tab,
    ...rest
  } = page.search as Readonly<Record<string, unknown>>;
  const search: Record<string, unknown> = { ...rest };
  if (next !== null) {
    search[SETTINGS_PARAM] = next.projectId;
    if (next.tab !== null) search[SETTINGS_TAB_PARAM] = next.tab;
  }
  const hash = page.hash === '' ? '' : `#${page.hash}`;
  return `${page.pathname}${defaultStringifySearch(search)}${hash}`;
}

/**
 * The tab a location shows on a layout.
 *
 * @param location - Open settings.
 * @param mobile - Phone layout: a missing tab is the navigation screen.
 * @returns The tab, or null for the navigation screen.
 */
export function shownTab(location: SettingsLocation, mobile: boolean): SettingsTab | null {
  return location.tab ?? (mobile ? null : 'general');
}
