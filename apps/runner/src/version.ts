import packageJson from '../package.json' with { type: 'json' };

/**
 * Version of this runner build, sent in `hello` and `session.ready`.
 *
 * @remarks
 * Read from the package manifest at bundle time (esbuild inlines the JSON),
 * so the bundle does not need the manifest at run time.
 */
export const RUNNER_VERSION: string = packageJson.version;
