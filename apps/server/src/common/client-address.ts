import type { IncomingMessage } from 'node:http';
import { type BlockList, isIP, SocketAddress } from 'node:net';

/**
 * Returns the client address of a request: the socket's peer, or the
 * `X-Real-IP` header when that peer is a trusted proxy
 * (`ORCH_TRUSTED_PROXIES`).
 *
 * @remarks
 * Used for login quotas and for the audit log, so both name the same
 * address. Forwarded host and scheme headers are never read; a header value
 * that is not an IP address (or carries a zone) is ignored.
 *
 * @param request - The request, for its socket and headers.
 * @param trustedProxies - Peers whose `X-Real-IP` is believed.
 * @returns The address, or `unknown` when the socket has none.
 */
export function clientAddress(
  request: Pick<IncomingMessage, 'headers' | 'socket'>,
  trustedProxies: BlockList,
): string {
  const peer = request.socket.remoteAddress;
  const type = peer !== undefined && isIP(peer) === 6 ? 'ipv6' : 'ipv4';
  const forwarded =
    peer !== undefined && trustedProxies.check(peer, type)
      ? request.headers['x-real-ip']
      : undefined;
  return typeof forwarded === 'string' && !forwarded.includes('%') && isIP(forwarded) !== 0
    ? forwarded
    : (peer ?? 'unknown');
}

/**
 * The bucket of a client address that login quotas count, and that the
 * audit log uses to record a repeatable refusal once per window: an IPv4
 * address (an IPv4-mapped IPv6 one included) as it is, an IPv6 address as
 * its /64 prefix (one client usually holds a whole /64).
 *
 * @param address - A client address (`clientAddress`), or any other text.
 * @returns The bucket: the IPv4 address, `<first four groups>::/64`, or
 *   the text itself when it is not an IP address.
 */
export function clientAddressBucket(address: string): string {
  if (isIP(address) !== 6) return address;
  const canonical = new SocketAddress({ address, family: 'ipv6' }).address;
  const mappedPrefix = '::ffff:';
  const mapped = canonical.startsWith(mappedPrefix) ? canonical.slice(mappedPrefix.length) : '';
  if (isIP(mapped) === 4) return mapped;

  const [start = '', end = ''] = canonical.split('::');
  const leading = start.split(':').filter(Boolean);
  const trailing = end.split(':').filter(Boolean);
  // The final two groups can be rendered as a single dotted IPv4 address.
  const zeros = 8 - leading.length - trailing.length - Number(end.includes('.'));
  const groups = [...leading, ...Array<string>(zeros).fill('0'), ...trailing];
  return `${groups.slice(0, 4).join(':')}::/64`;
}
