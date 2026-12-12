import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import type { PushSubscriptionRequest } from '@app/protocol';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { encryptPushRecord, type VapidIdentity, vapidAuthorization } from './push-crypto.js';

const blocked = new BlockList();
for (const [prefix, bits] of [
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
  blocked.addSubnet(prefix, bits, 'ipv4');
}
for (const [prefix, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  blocked.addSubnet(prefix, bits, 'ipv6');
}
const globalUnicast = new BlockList();
globalUnicast.addSubnet('2000::', 3, 'ipv6');

/** Raised when the DNS answer is unsuitable for a push delivery. */
export class PushEndpointRejected extends Error {}

/**
 * Selects a public address for the HTTPS connection. Rejects mixed public/private DNS answers.
 * @param answers - Resolved addresses and families.
 * @returns The first validated answer, to pin to the socket.
 * @throws PushEndpointRejected for empty or non-public results.
 */
export function publicPushAddress<T extends { address: string; family: number }>(answers: T[]): T {
  const [first] = answers;
  if (
    first === undefined ||
    answers.some(({ address, family }) => {
      if (isIP(address) !== family) return true;
      if (family === 4) return blocked.check(address, 'ipv4');
      if (family === 6)
        return !globalUnicast.check(address, 'ipv6') || blocked.check(address, 'ipv6');
      return true;
    })
  ) {
    throw new PushEndpointRejected('Push endpoint must resolve only to public addresses');
  }
  return first;
}

/** HTTPS Web Push transport. It resolves, validates and pins DNS on every send. */
@Injectable()
export class PushTransport {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /**
   * Checks a subscription endpoint before persisting it.
   * @param endpoint - Schema-validated HTTPS URL.
   * @returns Once DNS resolution succeeds and every address is public.
   */
  async validate(endpoint: string): Promise<void> {
    await this.resolve(new URL(endpoint));
  }

  /**
   * Encrypts and sends a push request without following redirects.
   * @param subscription - Stored endpoint and receiver keys.
   * @param payload - Serialized push DTO within the protocol byte cap.
   * @param identity - VAPID signing key.
   * @param topic - Stable topic so the push service can collapse queued retries.
   * @param signal - Delivery attempt cancellation.
   * @returns HTTP status received from the push service.
   */
  async send(
    subscription: Pick<PushSubscriptionRequest, 'endpoint' | 'keys'>,
    payload: Buffer,
    identity: VapidIdentity,
    topic: string,
    signal: AbortSignal,
  ): Promise<number> {
    const endpoint = new URL(subscription.endpoint);
    const address = await this.resolve(endpoint);
    const body = encryptPushRecord(
      payload,
      Buffer.from(subscription.keys.p256dh, 'base64url'),
      Buffer.from(subscription.keys.auth, 'base64url'),
    );
    const { admin, publicOrigin } = this.config;
    const publicContact = publicOrigin?.startsWith('https://') === true ? publicOrigin : undefined;
    const subject = admin === null ? publicContact : `mailto:${admin.email}`;
    return new Promise<number>((resolve, reject) => {
      const delivery = request(
        endpoint,
        {
          method: 'POST',
          agent: false,
          family: address.family,
          // Preserve the URL hostname, Host header and TLS verification while
          // connecting to the exact IP checked above.
          lookup: (_host, _options, callback) => {
            callback(null, address.address, address.family);
          },
          signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
          headers: {
            Authorization: vapidAuthorization(identity, endpoint.origin, subject),
            'Content-Type': 'application/octet-stream',
            'Content-Encoding': 'aes128gcm',
            'Content-Length': body.length,
            TTL: '3600',
            Topic: topic,
          },
        },
        (response) => {
          resolve(response.statusCode ?? 500);
          response.destroy();
        },
      );
      delivery.once('error', reject);
      delivery.end(body);
    });
  }

  private async resolve(endpoint: URL) {
    return publicPushAddress(await lookup(endpoint.hostname, { all: true }));
  }
}
