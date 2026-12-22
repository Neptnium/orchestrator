import { useSyncExternalStore } from 'react';
import {
  resolveSettingsTab,
  type LegacySettingsTab,
  type SettingsLocation,
  type SettingsTab,
} from './settings-url';

/*
 * Requests to open the project settings, from places that do not hold the
 * router (a project row's menu entry, contributed through the shell). The
 * host (`SettingsHost`) turns a request into a navigation that adds the
 * search parameters, then clears it: the URL stays the only state of the
 * modal.
 */

/** Components following the request. */
const listeners = new Set<() => void>();

/** The pending request. */
let pending: SettingsLocation | null = null;

/**
 * Sets the pending request and notifies the host.
 *
 * @param next - New request, or null.
 */
function setRequest(next: SettingsLocation | null): void {
  pending = next;
  for (const listener of listeners) listener();
}

/**
 * Subscribes to the pending request.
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

/**
 * Asks the host to open a project's settings.
 *
 * @param projectId - The project.
 * @param tab - Tab to open; null shows General on desktop and the
 *   navigation on phones. An old tab id opens the tab that now holds its
 *   settings (`LEGACY_SETTINGS_TABS`).
 */
export function openProjectSettings(
  projectId: string,
  tab: SettingsTab | LegacySettingsTab | null = null,
): void {
  setRequest({ projectId, tab: resolveSettingsTab(tab) });
}

/** Forgets the pending request (the host navigated, or left the shell). */
export function clearSettingsRequest(): void {
  if (pending !== null) setRequest(null);
}

/**
 * The pending request to open the settings.
 *
 * @returns The request, or null.
 */
export function useSettingsRequest(): SettingsLocation | null {
  return useSyncExternalStore(
    subscribe,
    () => pending,
    () => null,
  );
}
