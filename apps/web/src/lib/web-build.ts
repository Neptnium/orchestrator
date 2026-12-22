import { isWebBuildId, WEB_BUILD_META } from '@app/protocol';
import { useLayoutEffect, useSyncExternalStore } from 'react';

/*
 * Whether the server now serves another build of the web app than the one
 * running in this tab. Every API answer carries the server's build id
 * (`x-orch-build`); the first that differs from this bundle's own id turns
 * the flag on, and it stays on until the page reloads onto the new bundle.
 * A later answer with this tab's id (another server during a rolling update)
 * does not turn it off, so the banner does not flicker.
 */

/**
 * Reads this tab's build id from the page it loaded (the build writes it
 * there, see `vite-plugins/build-id.ts`).
 *
 * @returns The id, or null in the dev server and in tests (no tag): the flag
 *   then never turns on.
 */
function pageBuild(): string | null {
  if (typeof document === 'undefined') return null;
  const content = document
    .querySelector<HTMLMetaElement>(`meta[name="${WEB_BUILD_META}"]`)
    ?.getAttribute('content');
  return isWebBuildId(content) ? content : null;
}

/** This tab's id, or null when it has none. */
let ownBuild: string | null = pageBuild();
let newVersion = false;
/** How many shell banners are mounted to show the notice (0 or 1). */
let shellSlots = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Notes the build id an API answer carried.
 *
 * @param serverBuild - The answer's `x-orch-build` header, or null without one.
 */
export function noteServerBuild(serverBuild: string | null): void {
  if (newVersion || ownBuild === null || !isWebBuildId(serverBuild)) return;
  if (serverBuild === ownBuild) return;
  newVersion = true;
  notify();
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
  return useSyncExternalStore(subscribe, isNewVersionAvailable, isNewVersionAvailable);
}

/**
 * Marks, while the calling component is mounted, that the signed-in shell
 * shows the notice: the root layout then does not draw a second one.
 */
export function useShellNoticeSlot(): void {
  useLayoutEffect(() => {
    shellSlots += 1;
    notify();
    return () => {
      shellSlots -= 1;
      notify();
    };
  }, []);
}

/**
 * Tells whether the signed-in shell shows the notice (see
 * {@link useShellNoticeSlot}).
 *
 * @returns True while a shell banner slot is mounted.
 */
export function useShellNoticeShown(): boolean {
  const shown = () => shellSlots > 0;
  return useSyncExternalStore(subscribe, shown, shown);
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
  notify();
}
