import { useSyncExternalStore } from 'react';

/*
 * Which overlay of the feature is open. One state holds both, so opening one
 * closes the other, and any component (a shortcut, a button, an action of
 * the palette) can open them without holding the host.
 */

/** The overlays of the feature. */
export type OverlayName = 'palette' | 'shortcuts';

/** Components following the state. */
const listeners = new Set<() => void>();

/** The open overlay, or null. */
let current: OverlayName | null = null;

/**
 * Sets the open overlay and notifies the followers when it changes.
 *
 * @param next - The overlay to show, or null for none.
 */
function setOverlay(next: OverlayName | null): void {
  if (current === next) return;
  current = next;
  for (const listener of listeners) listener();
}

/**
 * Subscribes to the open overlay.
 *
 * @param listener - Called on every change.
 * @returns The unsubscribe function.
 */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Opens the command palette (closing the shortcuts dialog). */
export function openPalette(): void {
  setOverlay('palette');
}

/** Opens the keyboard shortcuts dialog (closing the palette). */
export function openShortcuts(): void {
  setOverlay('shortcuts');
}

/** Closes whichever overlay is open. */
export function closeOverlay(): void {
  setOverlay(null);
}

/** Opens the palette, or closes it when it is already open (the Cmd+K chord). */
export function togglePalette(): void {
  setOverlay(current === 'palette' ? null : 'palette');
}

/**
 * The open overlay.
 *
 * @returns Its name, or null when none is open.
 */
export function useOpenOverlay(): OverlayName | null {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  );
}
