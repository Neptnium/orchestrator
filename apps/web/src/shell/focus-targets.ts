/*
 * Ids of shell controls that receive focus when the control the user pressed
 * disappears (hiding the sidebar removes its own button), plus the skip-link
 * target.
 */

/** The sidebar's "Hide sidebar" button. */
export const SIDEBAR_HIDE_BUTTON_ID = 'shell-sidebar-hide';

/** The top bar's "Show sidebar" button (desktop, sidebar hidden). */
export const SIDEBAR_SHOW_BUTTON_ID = 'shell-sidebar-show';

/** The phone top bar's "Open navigation" button. */
export const DRAWER_OPEN_BUTTON_ID = 'shell-drawer-open';

/** The content panel, target of the "Skip to content" link. */
export const MAIN_CONTENT_ID = 'main';

/**
 * Moves focus to an element by id once the next frame is rendered.
 *
 * @param id - Element id.
 */
export function focusWhenRendered(id: string): void {
  requestAnimationFrame(() => {
    document.getElementById(id)?.focus();
  });
}
