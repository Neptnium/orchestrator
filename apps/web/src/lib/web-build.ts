import { isWebBuildId } from '@app/protocol';
import { useSyncExternalStore } from 'react';

/*
 * Whether the server now serves another build of the web app than the one
 * running in this tab. Every API answer carries the server's build id
 * (`x-orch-build`); the first that differs from this bundle's own id turns
 * the flag on, and it stays on until the page reloads onto the new bundle.
 * A later answer with this tab's id (another server during a rolling update)
 * does not turn it off, so the banner does not flicker.
 */

/** This bundle's id, or null in the dev server (the flag then never turns on). */
let ownBuild: string | null = typeof __ORCH_BUILD_ID__ === 'string' ? __ORCH_BUILD_ID__ : null;
let newVersion = false;
const listeners = new Set<() => void>();

/**
 * Notes the build id an API answer carried.
 *
 * @param serverBuild - The answer's `x-orch-build` header, or null without one.
 */
export function noteServerBuild(serverBuild: string | null): void {
  if (newVersion || ownBuild === null || !isWebBuildId(serverBuild)) return;
  if (serverBuild === ownBuild) return;
  newVersion = true;
  for (const listener of listeners) listener();
}

/**
 * Tells whether a newer build of the web app is available.
 *
 * @returns True once an API answer came from another build than this tab's.
 */
export function isNewVersionAvailable(): boolean {
  return newVersion;
}

/**
 * Subscribes a component to {@link isNewVersionAvailable}.
 *
 * @returns Whether a newer build is available.
 */
export function useNewVersionAvailable(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isNewVersionAvailable,
    isNewVersionAvailable,
  );
}

/** Reloads the page onto the build the server now serves. */
export function reloadForNewVersion(): void {
  window.location.reload();
}

/**
 * Sets this tab's build id and clears the flag: for tests, which run
 * without a build.
 *
 * @param build - The id the tab pretends to run, or null for none.
 */
export function resetWebBuildForTests(build: string | null): void {
  ownBuild = build;
  newVersion = false;
  for (const listener of listeners) listener();
}
