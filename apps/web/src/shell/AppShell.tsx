import { Outlet } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { focusWhenRendered, MAIN_CONTENT_ID, SIDEBAR_SHOW_BUTTON_ID } from './focus-targets';
import { SIDEBAR_RAIL_WIDTH, ShellLayoutProvider, useShellLayout } from './layout';
import { MobileDrawer } from './MobileDrawer';
import { Sidebar } from './Sidebar';
import { SidebarSeparator } from './SidebarSeparator';

/** Target of the desktop window splitter. */
const SIDEBAR_ID = 'shell-sidebar';

/**
 * The screen shell's frame: the sidebar column on the ambient ground (a
 * drawer on phones), and the page column where the matched route renders its
 * `TopBar` and `ContentPanel`.
 *
 * @param props - Alternate navigation for the workspace on screen.
 * @returns The frame.
 */
function ShellFrame({ navigation }: { navigation?: ReactNode }) {
  const { isMobile, sidebarOpen, setSidebarOpen, sidebarWidth } = useShellLayout();
  const collapsed = !sidebarOpen && navigation == null;
  return (
    <div className="flex h-dvh min-h-0 overflow-hidden">
      <a
        href={`#${MAIN_CONTENT_ID}`}
        className="sr-only rounded-control bg-surface-2 px-3 py-2 text-ink focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50"
      >
        Skip to content
      </a>
      {!isMobile && (
        <div
          id={navigation == null ? undefined : SIDEBAR_ID}
          className="relative min-h-0 flex-none"
          style={{ width: collapsed ? SIDEBAR_RAIL_WIDTH : sidebarWidth }}
        >
          {navigation ?? (
            <Sidebar
              id={SIDEBAR_ID}
              variant={collapsed ? 'rail' : 'desktop'}
              onToggle={() => {
                setSidebarOpen(false);
                focusWhenRendered(SIDEBAR_SHOW_BUTTON_ID);
              }}
            />
          )}
          {!collapsed && <SidebarSeparator sidebarId={SIDEBAR_ID} />}
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <Outlet />
      </div>
      <MobileDrawer>{navigation}</MobileDrawer>
    </div>
  );
}

/**
 * Layout of every signed-in page (SPEC.md "Screen shell"): 248px sidebar,
 * 52px top bar and the inset content panel; on phones a drawer, a compact top
 * bar and a full-bleed panel. Pages render `TopBar` and `ContentPanel`; the
 * rest comes from the extensions registered in `src/app/registry.ts`.
 *
 * @param props - Alternate navigation for the workspace on screen.
 * @returns The shell.
 */
export function AppShell({ navigation }: { navigation?: ReactNode }) {
  return (
    <ShellLayoutProvider>
      <ShellFrame navigation={navigation} />
    </ShellLayoutProvider>
  );
}
