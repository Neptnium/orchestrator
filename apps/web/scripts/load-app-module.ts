import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runnerImport } from 'vite';

/** The web app's directory. */
const APP_DIR = fileURLToPath(new URL('..', import.meta.url));

/** The protocol's sources, as vite.config.ts aliases `@app/protocol`. */
const PROTOCOL_SOURCE = fileURLToPath(
  new URL('../../../packages/protocol/src/index.ts', import.meta.url),
);

/** What {@link importAppModule} returns: the module, and the files evaluated for it. */
export interface AppModuleImport<T> {
  /** The module's exports. */
  module: T;
  /** Files Vite transformed and evaluated (externalized packages excluded). */
  dependencies: string[];
}

/**
 * Loads a TypeScript module of the web app with Vite's module runner, so the
 * screenshot harness can use the fixtures (which parse through the protocol
 * schemas at load).
 *
 * @remarks
 * `runnerImport` ignores config files (it sets `configFile: false`), so the
 * `@app/protocol` alias of vite.config.ts is passed here: the protocol loads
 * from its sources, without a prior `pnpm build` of the package (whose
 * default export is `dist/index.js`).
 *
 * @param file - Path relative to apps/web.
 * @returns The module and the files evaluated for it.
 * @throws Error when the module or one of its imports cannot be loaded.
 */
export async function importAppModule<T>(file: string): Promise<AppModuleImport<T>> {
  return runnerImport<T>(path.join(APP_DIR, file), {
    root: APP_DIR,
    logLevel: 'warn',
    resolve: { alias: { '@app/protocol': PROTOCOL_SOURCE } },
  });
}
