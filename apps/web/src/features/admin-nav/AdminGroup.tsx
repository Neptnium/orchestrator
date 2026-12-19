/*
 * Behaviour adapted from agent-orchestrator
 * (https://github.com/OrchestratorInc/agent-orchestrator,
 * frontend/src/renderer/components/Sidebar.tsx), Copyright 2026 Untrivial,
 * Apache License 2.0: a collapsible sidebar section whose open state is kept
 * across reloads, and an icon rail that lists every entry. Rebuilt on this
 * product's `SidebarGroup` and `NavItem`.
 */
import { useQuery } from '@tanstack/react-query';
import { type LinkOptions, useLocation } from '@tanstack/react-router';
import { useId, useState } from 'react';
import type { SidebarNavItem } from '../../shell/extensions';
import { NavItem } from '../../shell/NavItem';
import { SidebarGroup } from '../../shell/SidebarGroup';
import { isBoolean, usePersistentState } from '../../shell/use-persistent-state';
import { Icon } from '../../ui/Icon';
import { meQuery } from '../auth/queries';
import { type AdminSection, isAdminSectionActive, useAdminSections } from './admin-sections';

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

/** Props of {@link MoreEntries}. */
interface MoreEntriesProps {
  /** Key of the remembered open state. */
  storageKey: string;
  /** The folded entries. */
  sections: readonly AdminSection[];
}

/**
 * The Admin entries beyond the main ones, behind a "Show N more" row (the
 * sidebar's existing show-more control). Its state is remembered; it opens by
 * itself while the current page is one of them, until the user folds it.
 *
 * @param props - Storage key and entries.
 * @returns The row and the folded entries.
 */
function MoreEntries({ storageKey, sections }: MoreEntriesProps) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const [stored, setStored] = usePersistentState(storageKey, false, isBoolean);
  const [foldedOn, setFoldedOn] = useState<string | null>(null);
  const listId = useId();
  const active = sections.find((section) => isAdminSectionActive(section, pathname));
  const open = stored || (active !== undefined && foldedOn !== active.path);
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => {
          setStored(!open);
          setFoldedOn(open && active !== undefined ? active.path : null);
        }}
        className="hov flex h-[30px] items-center gap-2 rounded-nav border-0 bg-transparent px-2.5 text-left text-secondary text-ink-3 mobile:h-11"
      >
        <Icon name={open ? 'chevron-up' : 'chevron-down'} size={12} className="flex-none" />
        {open ? 'Show less' : `Show ${String(sections.length)} more`}
      </button>
      <div id={listId} hidden={!open} className="flex flex-col gap-0.5">
        {sections.map((section) => (
          <NavItem key={section.path} item={navItem(section)} />
        ))}
      </div>
    </>
  );
}

/**
 * The "Admin" group of the main sidebar: one link per organization or
 * instance settings page the user may open, opening it in the main area. The
 * overview and the reference pages are listed; the others are folded under
 * "Show more". Renders nothing for a member who manages nothing. The group's
 * and the fold's open state are remembered per user.
 *
 * @returns The group, or nothing.
 */
export function AdminGroup() {
  const sections = useAdminSections();
  const { data: me } = useQuery(meQuery());
  if (sections.length === 0 || me == null) return null;
  const more = sections.filter((section) => !section.primary);
  return (
    <SidebarGroup id={`admin.${me.id}`} title={ADMIN_GROUP_TITLE}>
      {sections
        .filter((section) => section.primary)
        .map((section) => (
          <NavItem key={section.path} item={navItem(section)} />
        ))}
      {more.length > 0 && <MoreEntries storageKey={`group.admin.${me.id}.more`} sections={more} />}
    </SidebarGroup>
  );
}

/**
 * The main Admin entries in the collapsed desktop sidebar: their icons, each
 * with its name as tooltip and accessible name, under a hairline. The folded
 * entries are one click away in the expanded sidebar.
 *
 * @returns The rail list, or nothing.
 */
export function AdminRail() {
  const sections = useAdminSections().filter((section) => section.primary);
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
