import { createContext, useContext, useEffect } from 'react';

/*
 * Pending edits of the open settings tab: an editor that holds something
 * not yet saved (a renamed project being typed, Scripts drafts, a variable
 * being added) registers it here. The modal asks before a navigation drops
 * them (closing, another tab, the browser's Back, a reload).
 */

/** Editors that hold unsaved changes, by key, with what to name them in the question. */
export class UnsavedChanges {
  private readonly entries = new Map<string, string>();

  /**
   * Records or forgets an editor's pending edits.
   *
   * @param key - Stable key of the editor.
   * @param label - What the edits are about ("the project name", "Setup").
   * @param dirty - Whether it holds unsaved changes.
   */
  set(key: string, label: string, dirty: boolean): void {
    if (dirty) this.entries.set(key, label);
    else this.entries.delete(key);
  }

  /**
   * Tells whether any editor holds unsaved changes.
   *
   * @returns True when one does.
   */
  any(): boolean {
    return this.entries.size > 0;
  }

  /**
   * What the pending edits are about, in registration order.
   *
   * @returns The labels, without repeats.
   */
  labels(): string[] {
    return [...new Set(this.entries.values())];
  }
}

/** The registry of the open modal; null outside it (editors then track nothing). */
export const UnsavedChangesContext = createContext<UnsavedChanges | null>(null);

/**
 * Registers an editor's pending edits for as long as it is mounted.
 *
 * @param key - Stable key of the editor.
 * @param label - What the edits are about, for the confirmation.
 * @param dirty - Whether it holds unsaved changes now.
 */
export function useUnsavedChanges(key: string, label: string, dirty: boolean): void {
  const registry = useContext(UnsavedChangesContext);
  useEffect(() => {
    registry?.set(key, label, dirty);
  }, [registry, key, label, dirty]);
  useEffect(
    () => () => {
      registry?.set(key, label, false);
    },
    [registry, key, label],
  );
}
