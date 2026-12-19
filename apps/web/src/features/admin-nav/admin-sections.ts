import { useLocation } from '@tanstack/react-router';
import { type SettingsSection, useSettingsSections } from '../instance-settings/sections';

/**
 * Labels of the reference sidebar's Admin group, in its order. A settings
 * section whose label starts with one of them is listed at that rank; the
 * others follow in the settings order.
 */
const REFERENCE_ORDER = ['policies', 'sandboxes', 'members', 'audit', 'usage', 'budgets'] as const;

/** The organization settings overview, which the Admin group names after what it shows. */
const OVERVIEW_PATH = '/settings/organization';

/** An entry of the Admin group: a settings section that manages the organization or instance. */
export interface AdminSection extends SettingsSection {
  /**
   * Whether the entry is highlighted only on its own path: true when another
   * entry's path lies under it (the overview), so a child page highlights
   * that entry alone.
   */
  exact: boolean;
}

/**
 * Rank of a section in the reference order.
 * @param section - A settings section.
 * @returns Its index in {@link REFERENCE_ORDER}, or the list's length when it has none.
 */
function rank(section: SettingsSection): number {
  const label = section.label.toLowerCase();
  const index = REFERENCE_ORDER.findIndex((name) => label.startsWith(name));
  return index === -1 ? REFERENCE_ORDER.length : index;
}

/**
 * Orders the organization and instance settings sections for the Admin group.
 *
 * @remarks
 * Pure, so tests can feed it any section list. Sections keep their path, icon
 * and access rules; only the order (reference first, then settings order) and
 * the overview's label change.
 *
 * @param sections - The `organization` list of {@link useSettingsSections}, already filtered by access.
 * @returns The Admin group's entries.
 */
export function toAdminSections(sections: readonly SettingsSection[]): AdminSection[] {
  return sections
    .map((section, index) => ({ section, index }))
    .sort((a, b) => rank(a.section) - rank(b.section) || a.index - b.index)
    .map(({ section }) => ({
      ...section,
      label: section.path === OVERVIEW_PATH ? 'Organization' : section.label,
      exact: sections.some((other) => other.path.startsWith(`${section.path}/`)),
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
 * Whether the current page is an Admin page: shown in the main area with the
 * main sidebar, rather than with the settings navigation.
 * @returns True on an Admin entry's page or a page under it.
 */
export function useIsAdminPage(): boolean {
  const pathname = useLocation({ select: (location) => location.pathname });
  return isAdminPath(useAdminSections(), pathname);
}
