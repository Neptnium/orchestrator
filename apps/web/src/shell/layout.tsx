import { useRouter } from '@tanstack/react-router';
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useIsMobile, useMediaQuery } from './use-is-mobile';
import { isBoolean, isString, usePersistentState } from './use-persistent-state';

/** Layout state of the shell, shared by the sidebar, the top bar and the pages. */
export interface ShellLayout {
  /** True at 640px wide and below: drawer, compact top bar, panel sheet. */
  isMobile: boolean;
  /** Desktop: whether the sidebar is shown (kept across reloads). */
  sidebarOpen: boolean;
  /** Shows or hides the desktop sidebar. */
  setSidebarOpen: (open: boolean) => void;
  /** Desktop sidebar width in pixels (kept across reloads). */
  sidebarWidth: number;
  /** Saves a desktop sidebar width within its supported range. */
  setSidebarWidth: (width: number) => void;
  /** Phone: whether the navigation drawer is open. */
  drawerOpen: boolean;
  /** Opens or closes the phone drawer. */
  setDrawerOpen: (open: boolean) => void;
  /**
   * Whether the side panel fits beside the chat: a column inside the content
   * panel. Otherwise (phones, narrow windows) it opens as a sheet.
   */
  panelInline: boolean;
  /** Whether the inline side panel is open (kept across reloads). */
  panelOpen: boolean;
  /** Opens or closes the inline side panel. */
  setPanelOpen: (open: boolean) => void;
  /** Whether the side panel sheet is open (only when the panel is not inline). */
  sheetOpen: boolean;
  /** Opens or closes the side panel sheet. */
  setSheetOpen: (open: boolean) => void;
  /** Id of the last chosen side panel tab ('' until one is chosen). */
  panelTab: string;
  /** Chooses a side panel tab. */
  setPanelTab: (id: string) => void;
}

/** Below this width the side panel starts closed, to leave room for the chat. */
const PANEL_DEFAULT_OPEN_MIN_WIDTH = 1200;

/** Width of the side panel (SPEC.md: 400px). */
const SIDE_PANEL_WIDTH = 400;

/** Narrowest chat column (with its 28px side padding) shown next to the side panel. */
const CHAT_MIN_WIDTH = 480;

/** Narrowest usable width for the desktop sidebar. */
export const SIDEBAR_MIN_WIDTH = 208;

/** Widest desktop sidebar, leaving space for the main content on narrow windows. */
export const SIDEBAR_MAX_WIDTH = 360;

/** Sidebar width from SPEC.md before the browser has a saved preference. */
const SIDEBAR_DEFAULT_WIDTH = 248;

/** Window space besides the desktop sidebar, including margin and borders. */
const FRAME_WITH_SIDEBAR = 10 + 2;

function isSidebarWidth(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= SIDEBAR_MIN_WIDTH &&
    value <= SIDEBAR_MAX_WIDTH
  );
}

/** Window width taken by the frame without the sidebar: 10px margins and borders. */
const FRAME_WITHOUT_SIDEBAR = 10 + 10 + 2;

/** Media query of a window wide enough for the chat and the side panel, sidebar hidden. */
const PANEL_FITS_WITHOUT_SIDEBAR = `(min-width: ${FRAME_WITHOUT_SIDEBAR + CHAT_MIN_WIDTH + SIDE_PANEL_WIDTH}px)`;

/** Context of {@link ShellLayout}; null outside the shell. */
const ShellLayoutContext = createContext<ShellLayout | null>(null);

/** Props of {@link ShellLayoutProvider}. */
export interface ShellLayoutProviderProps {
  /** The shell. */
  children: ReactNode;
}

/**
 * Holds the shell's layout state: sidebar and side panel preferences (in
 * `localStorage`), whether the side panel fits beside the chat, and the
 * overlays (phone drawer, panel sheet), which close whenever the page
 * changes, including navigation from code (a task created from the drawer).
 *
 * @param props - The shell.
 * @returns The provider.
 */
export function ShellLayoutProvider({ children }: ShellLayoutProviderProps) {
  const router = useRouter();
  const isMobile = useIsMobile();
  const [sidebarWidth, setSidebarWidth] = usePersistentState(
    'sidebarWidth',
    SIDEBAR_DEFAULT_WIDTH,
    isSidebarWidth,
  );
  const fitsWithSidebar = useMediaQuery(
    `(min-width: ${sidebarWidth + FRAME_WITH_SIDEBAR + CHAT_MIN_WIDTH + SIDE_PANEL_WIDTH}px)`,
  );
  const fitsWithoutSidebar = useMediaQuery(PANEL_FITS_WITHOUT_SIDEBAR);
  const [sidebarOpen, setSidebarOpen] = usePersistentState('sidebarOpen', true, isBoolean);
  const [panelOpen, setPanelOpen] = usePersistentState(
    'sidePanelOpen',
    () => window.innerWidth >= PANEL_DEFAULT_OPEN_MIN_WIDTH,
    isBoolean,
  );
  const [panelTab, setPanelTab] = usePersistentState('sidePanelTab', '', isString);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const panelInline = !isMobile && (sidebarOpen ? fitsWithSidebar : fitsWithoutSidebar);
  // The drawer and the sheet are transient: once the layout no longer has
  // them (wider window, panel inline) they are gone for good, so narrowing the
  // window again does not reopen a modal that takes focus.
  const [wasMobile, setWasMobile] = useState(isMobile);
  if (wasMobile !== isMobile) {
    setWasMobile(isMobile);
    if (!isMobile) setDrawerOpen(false);
  }
  const [wasInline, setWasInline] = useState(panelInline);
  if (wasInline !== panelInline) {
    setWasInline(panelInline);
    if (panelInline) setSheetOpen(false);
  }

  useEffect(
    () =>
      router.subscribe('onResolved', (event) => {
        if (!event.pathChanged) return;
        setDrawerOpen(false);
        setSheetOpen(false);
      }),
    [router],
  );

  const value = useMemo<ShellLayout>(
    () => ({
      isMobile,
      sidebarOpen,
      setSidebarOpen,
      sidebarWidth,
      setSidebarWidth,
      // The drawer only exists on phones: leaving the phone layout closes it.
      drawerOpen: isMobile && drawerOpen,
      setDrawerOpen,
      panelInline,
      panelOpen,
      setPanelOpen,
      // The sheet only exists while the panel does not fit inline.
      sheetOpen: !panelInline && sheetOpen,
      setSheetOpen,
      panelTab,
      setPanelTab,
    }),
    [
      isMobile,
      sidebarOpen,
      setSidebarOpen,
      sidebarWidth,
      setSidebarWidth,
      drawerOpen,
      panelInline,
      panelOpen,
      setPanelOpen,
      sheetOpen,
      panelTab,
      setPanelTab,
    ],
  );
  return <ShellLayoutContext value={value}>{children}</ShellLayoutContext>;
}

/**
 * The shell's layout state.
 *
 * @returns The state.
 * @throws Error when called outside the shell (a page rendered without `AppShell`).
 */
export function useShellLayout(): ShellLayout {
  const layout = useContext(ShellLayoutContext);
  if (layout === null) throw new Error('useShellLayout must be used inside the shell');
  return layout;
}
