/**
 * Whether dev-only routes (`/dev/ui`, the V2 component gallery) are compiled
 * in. Replaced at build time by Vite's `define` (see vite.config.ts): true for
 * the dev server, false for production builds unless `ORCH_WEB_DEV_ROUTES=1`.
 * When false, the gallery's code is removed from the bundle.
 */
declare const __ORCH_DEV_ROUTES__: boolean;
