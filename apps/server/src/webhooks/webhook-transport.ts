import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, SocketAddress } from 'node:net';
import { Injectable } from '@nestjs/common';
import type { WebhookFailure } from '@app/protocol';

const reserved = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const) {
  reserved.addSubnet(network, bits, 'ipv4');
}
for (const [network, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  reserved.addSubnet(network, bits, 'ipv6');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function hostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '');
}

/**
 * Checks whether a resolved or literal address is eligible for public delivery.
 * @param address - An IPv4 or IPv6 address.
 * @returns True for a globally routed address outside special-use ranges.
 */
export function isPublicWebhookAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !reserved.check(address, 'ipv4');
  if (family !== 6 || address.includes('%')) return false;
  const canonical = new SocketAddress({ address, family: 'ipv6' }).address;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(canonical)?.[1];
  if (mapped !== undefined) return !reserved.check(mapped, 'ipv4');
  return globalV6.check(address, 'ipv6') && !reserved.check(address, 'ipv6');
}

/**
 * Validates URL syntax and any literal IP address without a network request.
 * @param value - Configured destination.
 * @param allowPrivate - Whether an admin approved private destinations for this hook.
 * @returns A normalized HTTP(S) URL, or null when refused.
 */
export function parseWebhookUrl(value: string, allowPrivate: boolean): URL | null {
  const url = URL.parse(value);
  if (
    url === null ||
    !['https:', 'http:'].includes(url.protocol) ||
    url.username !== '' ||
    url.password !== '' ||
    value.includes('#')
  )
    return null;
  const host = hostname(url);
  if (
    !allowPrivate &&
    (host.replace(/\.$/, '').toLowerCase().split('.').at(-1) === 'localhost' ||
      (isIP(host) !== 0 && !isPublicWebhookAddress(host)))
  )
    return null;
  return url;
}

/** Fixed transport outcome, never containing raw network diagnostics or a response body. */
export interface WebhookTransportResult {
  statusCode: number | null;
  failure: Extract<
    WebhookFailure,
    'unsafe_destination' | 'network_error' | 'timeout' | 'http_status'
  > | null;
}

function resolveAddresses(host: string, signal: AbortSignal) {
  return new Promise<LookupAddress[]>((resolve, reject) => {
    const abort = () => {
      reject(new Error('Webhook DNS resolution timed out'));
    };
    signal.addEventListener('abort', abort, { once: true });
    void lookup(host, { all: true })
      .then(resolve, reject)
      .finally(() => {
        signal.removeEventListener('abort', abort);
      });
  });
}

/** Sends to one DNS-validated address with the original HTTP Host and TLS name. */
@Injectable()
export class WebhookTransport {
  /**
   * Makes one bounded HTTP POST, refusing redirects and checking DNS on every attempt.
   * @param destination - Configured HTTP(S) URL.
   * @param allowPrivate - Whether the hook was permitted to reach private networks.
   * @param body - Serialized, signed payload.
   * @param headers - Signature and delivery headers.
   * @returns HTTP status or a fixed failure code.
   */
  async send(
    destination: string,
    allowPrivate: boolean,
    body: string,
    headers: Record<string, string>,
  ): Promise<WebhookTransportResult> {
    const url = parseWebhookUrl(destination, allowPrivate);
    if (url === null) return { statusCode: null, failure: 'unsafe_destination' };
    const host = hostname(url);
    const family = isIP(host);
    const signal = AbortSignal.timeout(10_000);
    try {
      const addresses =
        family === 0 ? await resolveAddresses(host, signal) : [{ address: host, family }];
      const chosen = addresses[0];
      if (chosen === undefined) return { statusCode: null, failure: 'network_error' };
      if (!allowPrivate && addresses.some(({ address }) => !isPublicWebhookAddress(address))) {
        return { statusCode: null, failure: 'unsafe_destination' };
      }
      const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
      return await new Promise((resolve, reject) => {
        const outgoing = request(
          url,
          {
            method: 'POST',
            agent: false,
            signal,
            family: chosen.family,
            lookup: (_host, _options, callback) => {
              callback(null, chosen.address, chosen.family);
            },
            headers: {
              ...headers,
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
            },
          },
          (response) => {
            const statusCode = response.statusCode ?? null;
            resolve({
              statusCode,
              failure:
                statusCode !== null && statusCode >= 200 && statusCode < 300 ? null : 'http_status',
            });
            // Only the status is needed. A receiver can send arbitrarily large or slow bodies.
            response.destroy();
          },
        );
        outgoing.once('error', reject);
        outgoing.end(body);
      });
    } catch {
      return { statusCode: null, failure: signal.aborted ? 'timeout' : 'network_error' };
    }
  }
}
