import type {
  AuthorizationAction,
  PromptSource,
  PromptSourceKind,
  SessionEvent,
} from '@app/protocol';
import type { LinkOptions } from '@tanstack/react-router';
import { createContext, useContext, type ComponentType, type ReactNode } from 'react';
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
  /** Compact content for the collapsed desktop sidebar. */
  RailComponent?: ComponentType;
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
  /** Place the desktop action after the page's right-end controls. Phones use the registered order. */
  placement?: 'after-end';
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
  /** Authorization action required before this tab or its badge may load. */
  permission?: AuthorizationAction;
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
  /** Use 52% of the content width when the tab is shown inline. */
  wide?: boolean;
}

/** A component mounted once in the signed-in layout, independent of its triggers. */
export interface ShellDialog {
  /** Stable key. */
  id: string;
  /** Owns the dialog and responds to requests to open it. */
  Component: ComponentType;
}

/** Props of a {@link ChatBlock}'s `Prompt`: a prompt the user did not type. */
export interface ChatPromptProps {
  /** Session whose chat shows the prompt. */
  sessionId: string;
  /** The prompt's text, as the agent read it. */
  text: string;
  /** Where the prompt comes from (one of the block's `promptSources`). */
  source: PromptSource;
  /** When the runner accepted it. */
  ts: string;
  /** Renders the message with the same Markdown and file links as the rest of the chat. */
  MessageText: ComponentType<{ text: string; lead?: ReactNode }>;
}

/** A row a {@link ChatBlock} adds to a session's chat, derived from its events. */
export interface ChatRow {
  /** Unique within the chat and stable from one event to the next (React key). */
  key: string;
  /** Seq of the event the row stands for: it is drawn after the items of lower seq. */
  seq: number;
  /** Timestamp of that event. */
  ts: string;
  /** Turn of the row, or null. A folded turn keeps it visible: it is not a step. */
  turnId: string | null;
  /** What the block draws: plain JSON data, compared by value to keep the row's identity. */
  data: unknown;
}

/** Props of a {@link ChatBlock}'s `Row`. */
export interface ChatRowProps {
  /** Session whose chat shows the row. */
  sessionId: string;
  /** The row. */
  row: ChatRow;
}

/** What a chat block may read of a tool call to label it. */
export interface ChatToolCall {
  /** The agent's own tool name, as the runner reported it. */
  name: string;
  /** Latest title of the call. */
  title: string;
  /** Latest input of the call. */
  input: unknown;
  /** Whether it runs, ended, or was cut short by the end of its turn. */
  status: 'running' | 'completed' | 'failed' | 'interrupted';
}

/**
 * Blocks a feature adds to the session chat (the orchestrator's "Spawned N
 * agents", its messages in a worker's chat). The session timeline draws the
 * rest; each field is optional.
 */
export interface ChatBlock {
  /** Stable key. */
  id: string;
  /** Prompt sources whose prompts this block draws instead of the user's bubble. */
  promptSources?: readonly PromptSourceKind[];
  /** Draws a prompt whose source is one of `promptSources`. */
  Prompt?: ComponentType<ChatPromptProps>;
  /**
   * Derives the block's rows from a session's events (pure, cheap: called
   * whenever events arrive). Rows join the timeline in seq order.
   */
  rows?: (events: readonly SessionEvent[]) => readonly ChatRow[];
  /** Draws one of the block's rows. */
  Row?: ComponentType<ChatRowProps>;
  /**
   * Hook giving the collapsed line's text of a tool call the block knows, or
   * null for any other call. Called on every render of every tool line, in
   * registration order, so it must stay cheap for calls it does not know.
   */
  useToolLabel?: (sessionId: string, call: ChatToolCall) => string | null;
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

/** Props of a {@link ShellBanner} component. */
export interface ShellBannerProps {
  /** True in the phone layout. */
  compact: boolean;
}

/**
 * A strip under the top bar of every signed-in page (the kill switch's
 * "All agents are stopped"). It renders nothing while it has nothing to say.
 */
export interface ShellBanner {
  /** Stable key. */
  id: string;
  /** The banner. */
  Component: ComponentType<ShellBannerProps>;
}

/** Everything registered with the shell. */
export interface ShellExtensions {
  /** Sidebar navigation links, in order. */
  navItems: readonly SidebarNavItem[];
  /** Sidebar sections, in order. */
  sidebarSections: readonly SidebarSection[];
  /** Sidebar footer entries, in order. */
  sidebarFooter: readonly SidebarFooterItem[];
  /** Top-bar actions in order within their placement. */
  topBarActions: readonly TopBarAction[];
  /** Side panel tabs, in order; the first is the default. */
  sidePanelTabs: readonly SidePanelTab[];
  /** Dialog hosts, in mount order. */
  dialogs?: readonly ShellDialog[];
  /** Blocks of the session chat, in order (the first that claims a prompt or tool draws it). */
  chatBlocks?: readonly ChatBlock[];
  /** Entries of each project row's menu, in order. */
  projectMenuItems?: readonly ProjectMenuItem[];
  /** Banners under the top bar, in order. */
  banners?: readonly ShellBanner[];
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
