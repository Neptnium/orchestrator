import type { Shot, ShotGroup } from '../../../scripts/shots';

/** Selector of the palette dialog. */
const PALETTE = '[role="dialog"][aria-label="Command palette"]';

/** Selector of the shortcuts dialog. */
const SHORTCUTS = '[role="dialog"][aria-label="Keyboard shortcuts"]';

/*
 * Page scripts that press a key once the signed-in shell is mounted, as a user
 * would (the harness cannot press keys before the page loads). The harness
 * serializes them, so each is self-contained.
 */

/** Presses the platform's Mod+K. */
function pressPaletteKey(): void {
  const timer = setInterval(() => {
    if (document.getElementById('main') === null) return;
    clearInterval(timer);
    setTimeout(() => {
      const mac = /mac|iphone|ipad/i.test(navigator.userAgent);
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'k', ctrlKey: !mac, metaKey: mac, bubbles: true }),
      );
    }, 300);
  }, 50);
}

/** Presses "?". */
function pressShortcutsKey(): void {
  const timer = setInterval(() => {
    if (document.getElementById('main') === null) return;
    clearInterval(timer);
    setTimeout(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true }),
      );
    }, 300);
  }, 50);
}

/** The palette and the shortcuts dialog; no design mockup exists for them. */
const shots: readonly Shot[] = [
  {
    name: 'command-palette',
    route: '/',
    fullPage: false,
    initScript: pressPaletteKey,
    waitFor: `${PALETTE} [role="group"]`,
  },
  {
    name: 'command-palette-search',
    route: '/',
    fullPage: false,
    initScript: pressPaletteKey,
    waitFor: `${PALETTE} [role="group"]`,
    fills: [[`${PALETTE} input`, 'cctf']],
    waitForAfter: `${PALETTE} mark`,
  },
  {
    name: 'command-palette-empty',
    route: '/',
    fullPage: false,
    initScript: pressPaletteKey,
    waitFor: `${PALETTE} [role="group"]`,
    fills: [[`${PALETTE} input`, 'zzzzzz']],
    waitForAfter: `${PALETTE} [role="status"]`,
  },
  {
    name: 'keyboard-shortcuts',
    route: '/',
    fullPage: false,
    initScript: pressShortcutsKey,
    waitFor: `${SHORTCUTS} h3`,
  },
];

export default [{ order: 95, shots }] satisfies readonly ShotGroup[];
