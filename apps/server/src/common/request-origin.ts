import type { IncomingHttpHeaders } from 'node:http';
import { hostnameFromHost } from './http-host.js';

/**
 * Finds the browser origin directly from the request scheme and Host.
 * @param host - Validated Host header.
 * @param encrypted - Whether this listener received the request over TLS.
 * @returns Direct HTTP(S) origin, or undefined for a missing or invalid host.
 */
export function directOrigin(host: string | undefined, encrypted: boolean): string | undefined {
  if (host === undefined || hostnameFromHost(host) === null) return undefined;
  return URL.parse(`${encrypted ? 'https' : 'http'}://${host}`)?.origin;
}

/**
 * Checks the Origin and fetch metadata on an upgrade or raw HTTP mutation.
 * Requests without a browser Origin still need the endpoint's credential.
 * @param headers - Request headers.
 * @param encrypted - Whether the connection is TLS.
 * @param publicOrigin - Configured browser-facing origin, if any.
 * @returns True when the request may proceed to authentication.
 */
export function isOwnOrigin(
  headers: IncomingHttpHeaders,
  encrypted: boolean,
  publicOrigin: string | null,
): boolean {
  if (headers['sec-fetch-site'] === 'cross-site') return false;
  const { origin } = headers;
  return origin === undefined || origin === (publicOrigin ?? directOrigin(headers.host, encrypted));
}
