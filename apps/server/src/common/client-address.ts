import type { IncomingMessage } from 'node:http';
import { type BlockList, isIP } from 'node:net';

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
