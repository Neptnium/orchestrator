import type { IncomingHttpHeaders } from 'node:http';
import { IdSchema } from '@app/protocol';

/**
 * Returns the session a WebSocket upgrade asks to watch.
 *
 * @param url - Request target, for example `/api/sessions/<id>/browser/stream`.
 * @returns The session id, or null when the path is not a viewer stream's
 *   (another module's, or not found).
 */
export function viewerStreamSession(url: string | undefined): string | null {
  const path = URL.parse(url ?? '/', 'http://localhost')?.pathname ?? '';
  const id = /^\/api\/sessions\/([^/]+)\/browser\/stream\/?$/.exec(path)?.[1];
  return id !== undefined && IdSchema.safeParse(id).success ? id : null;
}

/**
 * Tells whether a path looks like a viewer stream's, whatever its id is: the
 * module answers it (with 404 for a bad id) instead of leaving it to nobody.
 *
 * @param url - Request target.
 * @returns True for `/api/sessions/<anything>/browser/stream`.
 */
export function isViewerStreamPath(url: string | undefined): boolean {
  const path = URL.parse(url ?? '/', 'http://localhost')?.pathname ?? '';
  return /^\/api\/sessions\/[^/]+\/browser\/stream\/?$/.test(path);
}

/**
 * Tells whether a WebSocket upgrade comes from the server's own origin.
 *
 * @remarks
 * A WebSocket handshake is not subject to the same-origin policy: any page
 * can open one to any server, and the browser then sends the page's `Origin`.
 * So the server checks it itself, with the rule mutating requests follow
 * (`AuthGuard`): cross-site fetch metadata is refused, and a supplied
 * `Origin` must be the configured public origin, or else the origin of the
 * direct request (the connection's scheme and its `Host`). A request without
 * `Origin` is not a browser's (browsers always send it on a WebSocket
 * handshake): it passes this check and still needs the login cookie.
 * Forwarded host and scheme headers are ignored.
 *
 * @param headers - Headers of the upgrade request.
 * @param encrypted - Whether the connection is TLS.
 * @param publicOrigin - `ORCH_PUBLIC_ORIGIN`, or null.
 * @returns True when the upgrade may proceed to authentication.
 */
export function isOwnOrigin(
  headers: IncomingHttpHeaders,
  encrypted: boolean,
  publicOrigin: string | null,
): boolean {
  if (headers['sec-fetch-site'] === 'cross-site') return false;
  const { origin } = headers;
  if (origin === undefined) return true;
  if (publicOrigin !== null) return origin === publicOrigin;
  const { host } = headers;
  if (host === undefined || /[/\\?#@,\s]/.test(host)) return false;
  return origin === URL.parse(`${encrypted ? 'https' : 'http'}://${host}`)?.origin;
}

/**
 * Reads one cookie from a `Cookie` header.
 *
 * @param header - The header's value.
 * @param name - Cookie name.
 * @returns The cookie's value, or null when absent or empty.
 */
export function cookieValue(header: string | undefined, name: string): string | null {
  for (const part of (header ?? '').split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1 || part.slice(0, separator).trim() !== name) continue;
    const raw = part.slice(separator + 1).trim();
    let value = raw;
    try {
      value = decodeURIComponent(raw);
    } catch {
      // Not percent-encoded: taken as written.
    }
    return value === '' ? null : value;
  }
  return null;
}
