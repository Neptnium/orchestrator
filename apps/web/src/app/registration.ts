import type { AnyRoute } from '@tanstack/react-router';
import type { ShellExtensions } from '../shell/extensions';

/** Public route types, supplied by the features that register those routes. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Features augment this interface.
export interface PublicFeatureRoutes {}

/** Signed-in route types, supplied by the features that register those routes. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Features augment this interface.
export interface ShellFeatureRoutes {}

/** A contribution with an explicit position within its list. */
export type Ordered<T> = T & { order: number };

/**
 * A feature's default export from `register.ts`. Declare route types by
 * augmenting the corresponding interface so TanStack can type-check links.
 */
export type FeatureRegistration<
  Public extends AnyRoute = PublicFeatureRoutes[keyof PublicFeatureRoutes],
  SignedIn extends AnyRoute = ShellFeatureRoutes[keyof ShellFeatureRoutes],
> = {
  publicRoutes?: readonly Ordered<{ route: Public }>[];
  shellRoutes?: readonly Ordered<{ route: SignedIn }>[];
} & {
  [K in keyof ShellExtensions]?: readonly Ordered<NonNullable<ShellExtensions[K]>[number]>[];
};

/**
 * Checks keys, then sorts a contribution list by order and by key to break ties.
 *
 * @param entries - Contributions to one list.
 * @param keyOf - Stable key within the list.
 * @param list - List name for diagnostics.
 * @returns The sorted contributions.
 * @throws If an order is absent or invalid, or a key is duplicated.
 */
function ordered<T extends { order: number }>(
  entries: T[],
  keyOf: (entry: T) => string,
  list: string,
): T[] {
  const keys = new Set<string>();
  for (const entry of entries) {
    const key = keyOf(entry);
    if (!Number.isFinite(entry.order))
      throw new Error(`Missing or invalid order in ${list}: ${key}`);
    if (keys.has(key)) throw new Error(`Duplicate id in ${list}: ${key}`);
    keys.add(key);
  }
  return entries.sort((a, b) => a.order - b.order || keyOf(a).localeCompare(keyOf(b)));
}

/**
 * Normalizes a route option for comparison before the router initializes it.
 *
 * @param value - The declared path or id.
 * @returns A slash-prefixed key.
 */
function routeKey(value: string): string {
  return `/${value.replace(/\/{2,}/g, '/').replace(/^\/|\/$/g, '')}`;
}

/**
 * The local TanStack id of a route, derived from its id or path option.
 *
 * @param entry - A route contribution.
 * @returns The id within its parent.
 */
function routeId({ route }: { route: AnyRoute }): string {
  const options = route.options;
  const id: unknown = 'id' in options ? options.id : 'path' in options ? options.path : '';
  return routeKey(typeof id === 'string' ? id : '');
}

/**
 * Builds the route lists and shell extensions from feature registrations.
 *
 * @param features - Discovered feature contributions.
 * @param appRoutes - App-owned root children, reserved for duplicate checks.
 * @returns Routes and shell extensions in render order.
 * @throws If an id or route path is duplicated, or an order is missing.
 */
export function buildRegistry<Public extends AnyRoute, SignedIn extends AnyRoute>(
  features: readonly FeatureRegistration<Public, SignedIn>[],
  appRoutes: readonly AnyRoute[] = [],
): { publicRoutes: Public[]; shellRoutes: SignedIn[]; shellExtensions: Required<ShellExtensions> } {
  const publicEntries = features.flatMap((feature) => feature.publicRoutes ?? []);
  const shellEntries = features.flatMap((feature) => feature.shellRoutes ?? []);
  const seenPaths = new Set<string>();
  for (const route of [
    ...appRoutes,
    ...publicEntries.map(({ route }) => route),
    ...shellEntries.map(({ route }) => route),
  ]) {
    // The pathless shell layout has an id but does not claim a URL.
    if (!('path' in route.options) || typeof route.options.path !== 'string') continue;
    const path = routeKey(route.options.path);
    if (seenPaths.has(path)) throw new Error(`Duplicate route path: ${path}`);
    seenPaths.add(path);
  }

  const rootIds = new Set(appRoutes.map((route) => routeId({ route })));
  const publicRoutes = ordered(publicEntries, routeId, 'publicRoutes').map(({ route }) => {
    const id = routeId({ route });
    if (rootIds.has(id)) throw new Error(`Duplicate id in publicRoutes: ${id}`);
    return route;
  });
  const shellRoutes = ordered(shellEntries, routeId, 'shellRoutes').map(({ route }) => route);
  const extensions = <T extends { id: string }>(
    key: keyof ShellExtensions,
    items: (feature: FeatureRegistration<Public, SignedIn>) => readonly Ordered<T>[] | undefined,
  ) =>
    ordered(
      features.flatMap((feature) => items(feature) ?? []),
      (entry) => entry.id,
      key,
    ).map(({ order: _order, ...entry }) => entry);
  const shellExtensions = {
    navItems: extensions('navItems', (feature) => feature.navItems),
    sidebarSections: extensions('sidebarSections', (feature) => feature.sidebarSections),
    sidebarFooter: extensions('sidebarFooter', (feature) => feature.sidebarFooter),
    topBarActions: extensions('topBarActions', (feature) => feature.topBarActions),
    sidePanelTabs: extensions('sidePanelTabs', (feature) => feature.sidePanelTabs),
    dialogs: extensions('dialogs', (feature) => feature.dialogs),
    chatBlocks: extensions('chatBlocks', (feature) => feature.chatBlocks),
    projectMenuItems: extensions('projectMenuItems', (feature) => feature.projectMenuItems),
    banners: extensions('banners', (feature) => feature.banners),
  } satisfies ShellExtensions;

  return { publicRoutes, shellRoutes, shellExtensions };
}
