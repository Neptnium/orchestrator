import { devUiRoute } from '../routes/dev-ui';
import { buildRegistry, type FeatureRegistration } from './registration';
import { shellRoute } from './shell-route';

const features = import.meta.glob<FeatureRegistration>('../features/**/register.ts', {
  eager: true,
  import: 'default',
});
const registry = buildRegistry(Object.values(features), [shellRoute, devUiRoute]);

/** Pages outside the shell (no login needed), contributed by features. */
export const publicRoutes = registry.publicRoutes;

/** Signed-in pages, rendered inside the shell. */
export const shellRoutes = registry.shellRoutes;

/** What the shell renders besides the pages. */
export const shellExtensions = registry.shellExtensions;
