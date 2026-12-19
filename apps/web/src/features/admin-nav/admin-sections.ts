import {
  ADMIN_SANDBOXES_SETTINGS_PAGE_PATH,
  AGENT_INSTRUCTIONS_SETTINGS_PAGE_PATH,
  AUDIT_LOG_SETTINGS_PAGE_PATH,
  BUDGETS_SETTINGS_PAGE_PATH,
  CONTEXT_SETTINGS_PAGE_PATH,
  MEMORY_SETTINGS_PAGE_PATH,
  MODEL_ROUTING_SETTINGS_PAGE_PATH,
  ORGANIZATION_DATA_SETTINGS_PATH,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
  SSO_SETTINGS_PAGE_PATH,
} from '@app/protocol';
import { useLocation } from '@tanstack/react-router';
import type { IconName } from '../../ui/Icon';
import { type SettingsSection, useSettingsSections } from '../instance-settings/sections';

/**
 * Labels of the reference sidebar's Admin group, in its order. A settings
 * section whose label starts with one of them is a main entry at that rank;
 * the others are folded under "Show more", in the settings order.
 */
const REFERENCE_ORDER = [
  'context',
  'memory',
  'policies',
  'sandboxes',
  'members',
  'audit',
  'usage',
  'budgets',
] as const;

/**
 * The Admin group's own icon for each page, so no two entries (nor the Jobs
 * entry, `list`) share a glyph. A page missing here keeps its settings icon.
 */
const ADMIN_ICONS: Readonly<Record<string, IconName>> = {
  [CONTEXT_SETTINGS_PAGE_PATH]: 'book',
  [MEMORY_SETTINGS_PAGE_PATH]: 'pin',
  '/settings/organization': 'gear',
  '/settings/organization/members': 'users',
  '/settings/organization/teams': 'teams',
  '/settings/organization/invitations': 'mail',
  '/settings/organization/policies': 'shield',
  [AGENT_INSTRUCTIONS_SETTINGS_PAGE_PATH]: 'file',
  '/settings/organization/provisioning': 'refresh',
  [ORGANIZATION_DATA_SETTINGS_PATH]: 'database',
  '/settings/organization/secrets': 'key',
  [BUDGETS_SETTINGS_PAGE_PATH]: 'chart',
  [SOURCE_CONTROL_SETTINGS_PAGE_PATH]: 'branch',
  [ADMIN_SANDBOXES_SETTINGS_PAGE_PATH]: 'monitor',
  [AUDIT_LOG_SETTINGS_PAGE_PATH]: 'scan',
  [SSO_SETTINGS_PAGE_PATH]: 'sign-in',
  '/settings/policy-defaults': 'sliders',
  [MODEL_ROUTING_SETTINGS_PAGE_PATH]: 'route',
};

/** An entry of the Admin group: a settings section that manages the organization or instance. */
export interface AdminSection extends SettingsSection {
  /**
   * Whether the entry is highlighted only on its own path: true when another
   * entry's path lies under it (the overview), so a child page highlights
   * that entry alone.
   */
  exact: boolean;
  /** A main entry, always listed; the others are folded under "Show more". */
  primary: boolean;
}

/**
 * Rank of a section: the overview first, then the reference order.
 * @param section - A settings section.
 * @param overview - Whether it is the overview (a parent of other sections).
 * @returns -1 for the overview, its index in {@link REFERENCE_ORDER}, or the
 * list's length when it has none.
 */
function rank(section: SettingsSection, overview: boolean): number {
  if (overview) return -1;
  const label = section.label.toLowerCase();
  const index = REFERENCE_ORDER.findIndex((name) => label.startsWith(name));
  return index === -1 ? REFERENCE_ORDER.length : index;
}

/**
 * Orders the organization and instance settings sections for the Admin group.
 *
 * @remarks
 * Pure, so tests can feed it any section list. Sections keep their path,
 * label and access rules, and take the Admin group's own icon ({@link ADMIN_ICONS}). The overview (the section other sections sit
 * under) comes first, then the reference entries in the reference order: these
 * are the main entries. Every other section follows in the settings order,
 * folded under "Show more", so a section added later is still listed.
 *
 * @param sections - The `organization` list of {@link useSettingsSections}, already filtered by access.
 * @returns The Admin group's entries, main entries first.
 */
export function toAdminSections(sections: readonly SettingsSection[]): AdminSection[] {
  return sections
    .map((section, index) => {
      const exact = sections.some((other) => other.path.startsWith(`${section.path}/`));
      return { section, index, exact, rank: rank(section, exact) };
    })
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ section, exact, rank: order }) => ({
      ...section,
      icon: ADMIN_ICONS[section.path] ?? section.icon,
      exact,
      primary: order < REFERENCE_ORDER.length,
    }));
}

/**
 * The Admin group's entries for the signed-in user: every organization or
 * instance settings section they may open, so a section added to the settings
 * definitions appears here by itself. Empty for a member who manages nothing.
 *
 * @returns The entries, in display order.
 */
export function useAdminSections(): AdminSection[] {
  return toAdminSections(useSettingsSections().organization);
}

/**
 * Whether a location is one of the Admin group's pages, or a page under one.
 * @param sections - The Admin group's entries.
 * @param pathname - Router pathname.
 * @returns True when the main sidebar should stay on screen for it.
 */
export function isAdminPath(sections: readonly AdminSection[], pathname: string): boolean {
  return sections.some(({ path }) => pathname === path || pathname.startsWith(`${path}/`));
}

/**
 * Whether an Admin entry is the current page, as its link highlights it.
 * @param section - The entry.
 * @param pathname - Router pathname.
 * @returns True on its path, or under it unless the entry is exact.
 */
export function isAdminSectionActive(section: AdminSection, pathname: string): boolean {
  return pathname === section.path || (!section.exact && pathname.startsWith(`${section.path}/`));
}

/**
 * Whether the current page is an Admin page: shown in the main area with the
 * main sidebar, rather than with the settings navigation.
 * @returns True on an Admin entry's page or a page under it.
 */
export function useIsAdminPage(): boolean {
  const pathname = useLocation({ select: (location) => location.pathname });
  return isAdminPath(useAdminSections(), pathname);
}
