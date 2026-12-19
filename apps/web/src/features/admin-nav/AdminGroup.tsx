/*
 * Behaviour adapted from agent-orchestrator
 * (https://github.com/OrchestratorInc/agent-orchestrator,
 * frontend/src/renderer/components/Sidebar.tsx), Copyright 2026 Untrivial,
 * Apache License 2.0: a collapsible sidebar section whose open state is kept
 * across reloads, and an icon rail that lists every entry. Rebuilt on this
 * product's `SidebarGroup` and `NavItem`.
 */
import { useQuery } from '@tanstack/react-query';
import type { LinkOptions } from '@tanstack/react-router';
import type { SidebarNavItem } from '../../shell/extensions';
import { NavItem } from '../../shell/NavItem';
import { SidebarGroup } from '../../shell/SidebarGroup';
import { meQuery } from '../auth/queries';
import { type AdminSection, useAdminSections } from './admin-sections';

/** Title of the group, also the accessible name of the rail's list. */
export const ADMIN_GROUP_TITLE = 'Admin';

/**
 * The sidebar link of an Admin entry.
 * @param section - The entry.
 * @returns A navigation item for `NavItem`.
 */
function navItem(section: AdminSection): SidebarNavItem {
  return {
    id: section.path,
    label: section.label,
    icon: section.icon,
    // Settings sections name registered routes by path; the router types them as literals.
    link: { to: section.path as LinkOptions['to'], activeOptions: { exact: section.exact } },
  };
}

/**
 * The "Admin" group of the main sidebar: one link per organization or
 * instance settings page the user may open, opening it in the main area.
 * Renders nothing for a member who manages nothing. Collapsed or open is
 * remembered per user.
 *
 * @returns The group, or nothing.
 */
export function AdminGroup() {
  const sections = useAdminSections();
  const { data: me } = useQuery(meQuery());
  if (sections.length === 0 || me == null) return null;
  return (
    <SidebarGroup id={`admin.${me.id}`} title={ADMIN_GROUP_TITLE}>
      {sections.map((section) => (
        <NavItem key={section.path} item={navItem(section)} />
      ))}
    </SidebarGroup>
  );
}

/**
 * The Admin entries in the collapsed desktop sidebar: their icons, each with
 * its name as tooltip and accessible name, under a hairline.
 *
 * @returns The rail list, or nothing.
 */
export function AdminRail() {
  const sections = useAdminSections();
  if (sections.length === 0) return null;
  return (
    <div
      role="group"
      aria-label={ADMIN_GROUP_TITLE}
      className="flex w-full flex-none flex-col items-center gap-1"
    >
      <div aria-hidden className="my-1 h-px w-5 bg-line" />
      {sections.map((section) => (
        <NavItem key={section.path} item={navItem(section)} collapsed />
      ))}
    </div>
  );
}
