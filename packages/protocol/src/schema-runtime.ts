import { z } from 'zod';

/**
 * True in a browser page, where the schemas are interpreted instead of
 * compiled.
 *
 * @remarks
 * To parse objects faster, the schema library compiles code from text when
 * it can, and finds out by trying once. The application's
 * Content-Security-Policy refuses that (no `unsafe-eval`), so in a page the
 * fast path was never taken; but the attempt itself raised one
 * `securitypolicyviolation` on every page load, which hides real ones from
 * whoever watches them (the end-to-end test does). The attempt is switched
 * off here, before any schema is built: this module is the first one the
 * package's index loads. Servers and runners keep the compiled path.
 */
export const SCHEMAS_INTERPRETED = 'document' in globalThis;

if (SCHEMAS_INTERPRETED) z.config({ jitless: true });
