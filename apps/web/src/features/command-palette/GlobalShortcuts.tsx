import { useEffect } from 'react';
import {
  DOCUMENTED_SHORTCUTS,
  PALETTE_SHORTCUT_ID,
  SHORTCUTS_SHORTCUT_ID,
} from './builtin-shortcuts';
import { closeOverlay, openShortcuts, togglePalette, useOpenOverlay } from './overlay-state';
import { findTriggered, getShortcuts, isMacPlatform, registerShortcuts } from './shortcuts';

/**
 * Whether a modal dialog other than this feature's is open: a shortcut then
 * belongs to that dialog, and opening the palette over it would stack two
 * focus traps.
 *
 * @returns True when a foreign modal dialog is in the page.
 */
function foreignModalOpen(): boolean {
  return Array.from(document.querySelectorAll('[aria-modal="true"]')).some(
    (dialog) => dialog.closest('[data-command-palette]') === null,
  );
}

/**
 * Registers this feature's shortcuts and listens for every registered
 * shortcut with an `onTrigger`. Renders nothing.
 *
 * @returns Nothing.
 */
export function GlobalShortcuts() {
  const open = useOpenOverlay();
  useEffect(
    () =>
      registerShortcuts([
        {
          id: PALETTE_SHORTCUT_ID,
          group: 'General',
          label: 'Open the command palette',
          keys: ['Mod+K'],
          allowInTextField: true,
          onTrigger: togglePalette,
        },
        {
          id: SHORTCUTS_SHORTCUT_ID,
          group: 'General',
          label: 'Show keyboard shortcuts',
          keys: ['?'],
          onTrigger: () => {
            if (open === 'shortcuts') closeOverlay();
            else openShortcuts();
          },
        },
        ...DOCUMENTED_SHORTCUTS,
      ]),
    [open],
  );

  useEffect(() => {
    const mac = isMacPlatform();
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      const shortcut = findTriggered(event, getShortcuts(), mac);
      if (shortcut === undefined) return;
      // The feature's own overlays handle their keys; a foreign modal keeps its own.
      if (open === null && foreignModalOpen()) return;
      event.preventDefault();
      shortcut.onTrigger?.();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);
  return null;
}
