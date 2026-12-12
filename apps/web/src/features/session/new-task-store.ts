import { useSyncExternalStore } from 'react';

/*
 * Whether the "New task" dialog is open. One dialog serves every entry point
 * (top bar, sidebar group, session tab bar, drawer), so a creation that is
 * running survives the button that opened it being unmounted by a layout
 * change, and no second form can be opened meanwhile.
 */

/** Components following the open state. */
const listeners = new Set<() => void>();

/** Whether the dialog is open. */
let open = false;

/**
 * Sets the open state and notifies the followers when it changes.
 *
 * @param next - New state.
 */
function setOpen(next: boolean): void {
  if (open === next) return;
  open = next;
  for (const listener of listeners) listener();
}

/**
 * Subscribes to the open state.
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

/** Opens the "New task" dialog (no effect when it is already open). */
export function openNewTask(): void {
  setOpen(true);
}

/** Closes the "New task" dialog. */
export function closeNewTask(): void {
  setOpen(false);
}

/**
 * Whether the "New task" dialog is open.
 *
 * @returns The open state.
 */
export function useNewTaskOpen(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => open,
    () => false,
  );
}
