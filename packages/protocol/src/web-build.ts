/*
 * The build identity shared by the web bundle and the server that serves it.
 * The web build derives an id from its output and writes it into its page
 * ({@link WEB_BUILD_META}) and next to it ({@link WEB_BUILD_ID_FILE}); the server, which ships that output, sends it
 * on every API answer ({@link WEB_BUILD_HEADER}). A tab still running an
 * older bundle sees a different id and asks the person to reload.
 */

/** Response header carrying the build id of the web app the server serves. */
export const WEB_BUILD_HEADER = 'x-orch-build';

/**
 * Name of the `<meta>` tag of the built `index.html` that holds the build id:
 * the page is revalidated on every load, so a tab knows the id of the bundle
 * it runs (cached chunks are never rewritten).
 */
export const WEB_BUILD_META = 'orch-build';

/** Name of the file, at the root of the built web app, that holds its build id. */
export const WEB_BUILD_ID_FILE = 'build-id';

/**
 * Pattern of a build id: up to 64 letters, digits, dots, dashes or
 * underscores. It identifies a build and nothing else: no commit message,
 * path or host name. This file imports nothing, so the web build's
 * configuration can use it.
 */
export const WEB_BUILD_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Tells whether a value is a build id.
 *
 * @param value - Any value, such as a header or the build id file's text.
 * @returns True when it matches {@link WEB_BUILD_ID_PATTERN}.
 */
export function isWebBuildId(value: unknown): value is string {
  return typeof value === 'string' && WEB_BUILD_ID_PATTERN.test(value);
}
