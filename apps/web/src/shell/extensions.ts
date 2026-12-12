import type { LinkOptions } from '@tanstack/react-router';
import { createContext, useContext, type ComponentType } from 'react';
import type { IconName } from '../ui/Icon';

/*
 * Extension points of the shell. The shell renders whatever is registered in
 * `src/app/registry.ts` and never imports a feature: a feature adds a file
 * with its component and a local register.ts module.
 */

/** A link in the sidebar's navigation group (Board, Automations, Artifacts, ...). */
export interface SidebarNavItem {
  /** Stable key. */
  id: string;
  /** Visible text, also the link's accessible name. */
  label: string;
  /** 16px leading icon. */
  icon: IconName;
  /** Where it goes, built with `linkOptions({ to: ... })` so the path is type-checked. */
  link: LinkOptions;
}

/**
 * A block of the sidebar between the navigation group and the footer (the
 * "Sessions" group, later "Projects"). Usually built on `SidebarGroup`.
 */
export interface SidebarSection {
  /** Stable key. */
  id: string;
  /** The block. Rendered in the desktop sidebar and in the mobile drawer. */
  Component: ComponentType;
}

/** An entry of the sidebar footer row (account, phone, settings). */
export interface SidebarFooterItem {
  /** Stable key. */
  id: string;
  /** The entry; the first one takes the free width. */
  Component: ComponentType;
}

/**
 * What the top bar is drawn for: a page of its own, a project's page (its
 * sessions, board or orchestrator; "+ Task" starts a worker there), or a
 * session.
 */
export type TopBarPage =
  | { kind: 'page' }
  | { kind: 'project'; projectId: string }
  | { kind: 'session'; sessionId: string };

/** Props of a {@link TopBarAction} component. */
export interface TopBarActionProps {
  /** The page the top bar belongs to; an action renders nothing where it does not apply. */
  page: TopBarPage;
  /** True in the compact phone top bar. */
  compact: boolean;
}

/** A control of the top bar's right group ("+ Task", later notifications, run, editor). */
export interface TopBarAction {
  /** Stable key. */
  id: string;
  /** The control. */
  Component: ComponentType<TopBarActionProps>;
}

/** Props of a {@link SidePanelTab} component. */
export interface SidePanelTabProps {
  /** Session the panel belongs to. */
  sessionId: string;
}

/** Count badge of a side panel tab's top-bar switch. */
export interface SidePanelTabBadge {
  /** Number in the badge. */
  count: number;
  /** What it counts, read after the number: "changed" names the switch "Files, 50 changed". */
  description: string;
}

/** Props of a {@link SidePanelTab}'s `Toolbar`. */
export interface SidePanelToolbarProps extends SidePanelTabProps {
  /** Where it is drawn: the desktop top bar, or the top of the sheet. */
  placement: 'top-bar' | 'sheet';
}

/** A view of the session side panel (Info, later Files, Review, Browser). */
export interface SidePanelTab {
  /** Stable key, also stored as the last chosen tab. */
  id: string;
  /** Name of the tab (top-bar switch label, sheet tab text). */
  label: string;
  /** 16px icon of the top-bar switch. */
  icon: IconName;
  /** The view, inside a scrolling 400px column (a full-width sheet on phones). */
  Component: ComponentType<SidePanelTabProps>;
  /**
   * Hook giving the count badge of the tab's top-bar switch (Files: changed
   * files), or null for none. Called on every render of the switch.
   */
  useBadge?: (sessionId: string) => SidePanelTabBadge | null;
  /**
   * Controls of the shown tab (Files: its filter): in the desktop top bar
   * between the switches and the panel toggle, or above the content in the sheet.
   */
  Toolbar?: ComponentType<SidePanelToolbarProps>;
  /** The view fills its column edge to edge and scrolls by itself (no padding, no column scroll). */
  fill?: boolean;
}

/** A component mounted once in the signed-in layout, independent of its triggers. */
export interface ShellDialog {
  /** Stable key. */
  id: string;
  /** Owns the dialog and responds to requests to open it. */
  Component: ComponentType;
}

/**
 * An entry of a project row's more-vertical menu ("Project settings"), shown
 * between the projects feature's own "New task" and "Archive project".
 */
export interface ProjectMenuItem {
  /** Stable key, also the menu entry's value; not `task` or `archive`. */
  id: string;
  /** Visible text. */
  label: string;
  /** 16px leading icon. */
  icon: IconName;
  /** Runs the entry for the row's project (usually opens a dialog host). */
  onSelect: (projectId: string) => void;
}

/** Everything registered with the shell. */
export interface ShellExtensions {
  /** Sidebar navigation links, in order. */
  navItems: readonly SidebarNavItem[];
  /** Sidebar sections, in order. */
  sidebarSections: readonly SidebarSection[];
  /** Sidebar footer entries, in order. */
  sidebarFooter: readonly SidebarFooterItem[];
  /** Top-bar right group, in order (before the side panel switches). */
  topBarActions: readonly TopBarAction[];
  /** Side panel tabs, in order; the first is the default. */
  sidePanelTabs: readonly SidePanelTab[];
  /** Dialog hosts, in mount order. */
  dialogs?: readonly ShellDialog[];
  /** Entries of each project row's menu, in order. */
  projectMenuItems?: readonly ProjectMenuItem[];
}

/** No extensions: what the shell shows when nothing is registered. */
export const NO_EXTENSIONS: ShellExtensions = {
  navItems: [],
  sidebarSections: [],
  sidebarFooter: [],
  topBarActions: [],
  sidePanelTabs: [],
};

/** Provides the registered extensions to the shell (see `src/app/registry.ts`). */
export const ShellExtensionsContext = createContext<ShellExtensions>(NO_EXTENSIONS);

/**
 * The registered shell extensions.
 *
 * @returns The extensions from the nearest provider.
 */
export function useShellExtensions(): ShellExtensions {
  return useContext(ShellExtensionsContext);
}
