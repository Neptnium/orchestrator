import type { ReactNode } from 'react';
import { cx } from '../ui/cx';
import { IconButton } from '../ui/IconButton';
import { Tooltip } from '../ui/Tooltip';
import { useShellExtensions, type TopBarPage } from './extensions';
import {
  DRAWER_OPEN_BUTTON_ID,
  focusWhenRendered,
  SIDEBAR_HIDE_BUTTON_ID,
  SIDEBAR_SHOW_BUTTON_ID,
} from './focus-targets';
import { useShellLayout } from './layout';

/** Props of {@link TopBar}. */
export interface TopBarProps {
  /** What the bar belongs to; passed to the registered actions. */
  page: TopBarPage;
  /** Left content after the sidebar button: a page title or session tabs. */
  children?: ReactNode;
  /** Replaces the sidebar or navigation button on the left (a phone back button). */
  leading?: ReactNode;
  /** Right-most content, after the registered actions (the side panel switches). */
  end?: ReactNode;
}

/**
 * The sidebar button of the top bar: on phones it opens the drawer; on
 * desktop it shows the sidebar when it is hidden, and is absent otherwise.
 *
 * @returns The button, or nothing.
 */
function SidebarButton() {
  const { isMobile, sidebarOpen, setSidebarOpen, setDrawerOpen } = useShellLayout();
  if (isMobile) {
    return (
      <IconButton
        id={DRAWER_OPEN_BUTTON_ID}
        icon="sidebar"
        label="Open navigation"
        iconSize={18}
        onClick={() => {
          setDrawerOpen(true);
        }}
        className="size-11! rounded-[10px]"
      />
    );
  }
  if (sidebarOpen) return null;
  return (
    <Tooltip content="Show sidebar" placement="bottom-start">
      {(tooltip) => (
        <IconButton
          {...tooltip}
          id={SIDEBAR_SHOW_BUTTON_ID}
          icon="sidebar"
          label="Show sidebar"
          onClick={() => {
            setSidebarOpen(true);
            focusWhenRendered(SIDEBAR_HIDE_BUTTON_ID);
          }}
        />
      )}
    </Tooltip>
  );
}

/**
 * The 52px top bar of SPEC.md, on the ground above the content panel (on
 * phones: full width with a hairline under it, under the notch). Left: the
 * sidebar button and the page's content; right: the registered actions, then
 * `end`. The registered banners follow it, outside the landmark.
 *
 * @param props - Page, left content, leading override and right-most content.
 * @returns The `header` landmark and the banners.
 */
export function TopBar({ page, children, leading, end }: TopBarProps) {
  const { isMobile } = useShellLayout();
  const { topBarActions, banners = [] } = useShellExtensions();
  const before = isMobile
    ? topBarActions
    : topBarActions.filter(({ placement }) => placement !== 'after-end');
  const after = isMobile ? [] : topBarActions.filter(({ placement }) => placement === 'after-end');
  return (
    <>
      <header
        className={cx(
          'box-content flex h-topbar min-w-0 flex-none items-center',
          isMobile
            ? 'gap-1 border-b border-line bg-ground px-1 pt-[env(safe-area-inset-top)]'
            : 'gap-2 pr-3 pl-2',
        )}
      >
        {leading ?? <SidebarButton />}
        {/* On phones the content clips instead of running under the actions, 4px
            out so a focused title keeps its outline (2px at a 2px offset). */}
        <div
          className={cx(
            'flex min-w-0 flex-1 items-center gap-1',
            isMobile && '-mx-1 overflow-hidden p-1',
          )}
        >
          {children}
        </div>
        <div
          className={cx(
            'flex flex-none items-center',
            isMobile ? 'gap-1 pr-1' : end === undefined ? 'gap-2' : 'gap-4',
          )}
        >
          {before.length > 0 && (
            <div className="flex items-center gap-1">
              {before.map(({ id, Component }) => (
                <Component key={id} page={page} compact={isMobile} />
              ))}
            </div>
          )}
          {end}
          {after.map(({ id, Component }) => (
            <Component key={id} page={page} compact={isMobile} />
          ))}
        </div>
      </header>
      {banners.map(({ id, Component }) => (
        <Component key={id} compact={isMobile} />
      ))}
    </>
  );
}
