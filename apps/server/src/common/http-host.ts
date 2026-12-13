import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';

const DNS_LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;

/**
 * Normalizes a DNS name or IP literal for an exact comparison.
 * @param hostname - Bare hostname or bracketed IPv6 address.
 * @returns Canonical name, or null if malformed.
 */
export function canonicalHostname(hostname: string): string | null {
  const name = hostname.toLowerCase();
  if (name.startsWith('[')) {
    if (!name.endsWith(']') || isIP(name.slice(1, -1)) !== 6) return null;
    return URL.parse(`http://${name}`)?.hostname ?? null;
  }
  if (isIP(name) === 4) return name;
  const normalized = name.replace(/\.$/, '');
  if (normalized.length > 253 || !normalized.split('.').every((label) => DNS_LABEL.test(label)))
    return null;
  // Do not accept alternate numeric address spellings as DNS names.
  return URL.parse(`http://${normalized}`)?.hostname === normalized ? normalized : null;
}

/**
 * Parses the hostname in an HTTP Host field after checking the optional port.
 * @param authority - Host header field, including optional port.
 * @returns Canonical hostname, or null for a malformed field.
 */
export function hostnameFromHost(authority: string | undefined): string | null {
  const match = /^(\[[^\]]+\]|[^:]+)(?::([0-9]{1,5}))?$/.exec(authority ?? '');
  if (match === null || match[0] !== authority) return null;
  const [, hostname, port] = match;
  if (hostname === undefined) return null;
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return null;
  return canonicalHostname(hostname);
}

/**
 * Reads one Host field. Node's merged header view could hide duplicate values.
 * @param request - Incoming HTTP or upgrade request.
 * @returns The single Host header, or undefined if absent or repeated.
 */
export function singleHost(request: IncomingMessage): string | undefined {
  const hosts = request.headersDistinct.host;
  return hosts?.length === 1 ? hosts[0] : undefined;
}
