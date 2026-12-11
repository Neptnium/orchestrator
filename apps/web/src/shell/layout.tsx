import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { useIsMobile } from './use-is-mobile';
import { isBoolean, isString, usePersistentState } from './use-persistent-state';

/** Layout state of the shell, shared by the sidebar, the top bar and the pages. */
export interface ShellLayout {
  /** True at 640px wide and below: drawer, compact top bar, panel sheet. */
  isMobile: boolean;
  /** Desktop: whether the sidebar is shown (kept across reloads). */
  sidebarOpen: boolean;
  /** Shows or hides the desktop sidebar. */
  setSidebarOpen: (open: boolean) => void;
  /** Phone: whether the navigation drawer is open. */
  drawerOpen: boolean;
  /** Opens or closes the phone drawer. */
  setDrawerOpen: (open: boolean) => void;
  /** Desktop: whether the session side panel is open (kept across reloads). */
  panelOpen: boolean;
  /** Opens or closes the desktop side panel. */
  setPanelOpen: (open: boolean) => void;
  /** Id of the last chosen side panel tab ('' until one is chosen). */
  panelTab: string;
  /** Chooses a side panel tab. */
  setPanelTab: (id: string) => void;
}

/** Below this width the side panel starts closed, to leave room for the chat. */
const PANEL_DEFAULT_OPEN_MIN_WIDTH = 1200;

/** Context of {@link ShellLayout}; null outside the shell. */
const ShellLayoutContext = createContext<ShellLayout | null>(null);

/** Props of {@link ShellLayoutProvider}. */
export interface ShellLayoutProviderProps {
  /** The shell. */
  children: ReactNode;
}

/**
 * Holds the shell's layout state: sidebar and side panel preferences (in
 * `localStorage`) and the phone drawer.
 *
 * @param props - The shell.
 * @returns The provider.
 */
export function ShellLayoutProvider({ children }: ShellLayoutProviderProps) {
  const isMobile = useIsMobile();
  const [sidebarOpen, setSidebarOpen] = usePersistentState('sidebarOpen', true, isBoolean);
  const [panelOpen, setPanelOpen] = usePersistentState(
    'sidePanelOpen',
    () => window.innerWidth >= PANEL_DEFAULT_OPEN_MIN_WIDTH,
    isBoolean,
  );
  const [panelTab, setPanelTab] = usePersistentState('sidePanelTab', '', isString);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const value = useMemo<ShellLayout>(
    () => ({
      isMobile,
      sidebarOpen,
      setSidebarOpen,
      // The drawer only exists on phones: leaving the phone layout closes it.
      drawerOpen: isMobile && drawerOpen,
      setDrawerOpen,
      panelOpen,
      setPanelOpen,
      panelTab,
      setPanelTab,
    }),
    [
      isMobile,
      sidebarOpen,
      setSidebarOpen,
      drawerOpen,
      panelOpen,
      setPanelOpen,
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
