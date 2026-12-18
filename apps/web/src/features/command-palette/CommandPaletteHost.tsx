import { CommandPalette } from './CommandPalette';
import { GlobalShortcuts } from './GlobalShortcuts';
import { useOpenOverlay } from './overlay-state';
import { ShortcutsDialog } from './ShortcutsDialog';

/**
 * Mounted once by the signed-in layout (the shell's `dialogs` extension
 * point): the global shortcut listener, and the command palette or the
 * keyboard shortcuts dialog while one is open.
 *
 * @returns The host.
 */
export function CommandPaletteHost() {
  const open = useOpenOverlay();
  return (
    <>
      <GlobalShortcuts />
      {open === 'palette' ? <CommandPalette /> : null}
      {open === 'shortcuts' ? <ShortcutsDialog /> : null}
    </>
  );
}
