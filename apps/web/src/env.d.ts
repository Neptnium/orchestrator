/**
 * Whether dev-only routes (`/dev/ui`, the V2 component gallery) are compiled
 * in. Replaced at build time by Vite's `define` (see vite.config.ts): true for
 * the dev server, false for production builds unless `ORCH_WEB_DEV_ROUTES=1`.
 * When false, the gallery's code is removed from the bundle.
 */
declare const __ORCH_DEV_ROUTES__: boolean;

/**
 * Id of the build this bundle comes from, replaced at build time by Vite's
 * `define` (see vite.config.ts); null in the dev server. Compared with the
 * server's `x-orch-build` header to ask for a reload after an upgrade.
 */
declare const __ORCH_BUILD_ID__: string | null;
