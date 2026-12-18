import type { ShortcutDefinition } from './shortcuts';

/*
 * The shortcuts this feature registers. The first two it handles itself
 * (`GlobalShortcuts` adds their `onTrigger`); the others are keys that other
 * components handle, listed so the dialog is complete. When one of those
 * components changes its keys, change its line here: the registry only
 * documents them.
 */

/** Opens the command palette. */
export const PALETTE_SHORTCUT_ID = 'command-palette';

/** Opens the keyboard shortcuts dialog. */
export const SHORTCUTS_SHORTCUT_ID = 'keyboard-shortcuts';

/** Shortcuts handled elsewhere in the app, listed for the dialog only. */
export const DOCUMENTED_SHORTCUTS: readonly ShortcutDefinition[] = [
  { id: 'dialog-close', group: 'General', label: 'Close a dialog or menu', keys: ['Escape'] },
  { id: 'composer-send', group: 'Chat', label: 'Send the message', keys: ['Enter'] },
  {
    id: 'composer-newline',
    group: 'Chat',
    label: 'New line in the message',
    keys: ['Shift+Enter'],
  },
  { id: 'board-search', group: 'Board', label: 'Search the board', keys: ['/'] },
  {
    id: 'board-move',
    group: 'Board',
    label: 'Move between cards',
    keys: ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'],
  },
];
