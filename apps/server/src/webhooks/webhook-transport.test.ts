import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { isPublicWebhookAddress, parseWebhookUrl, WebhookTransport } from './webhook-transport.js';

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup }));
afterEach(() => lookup.mockReset());

it.each([
  '127.0.0.1',
  '10.0.0.1',
  '100.64.0.1',
  '169.254.169.254',
  '192.168.1.1',
  '224.0.0.1',
  '::1',
  '::',
  '::ffff:127.0.0.1',
  '::ffff:7f00:1',
  'fe80::1',
  'fd12::1',
  '64:ff9b::a00:1',
])('rejects special-use address %s for public delivery', (address) => {
  expect(isPublicWebhookAddress(address)).toBe(false);
});

it('accepts regular public IPv4 and IPv6 and canonicalizes literals before checking them', () => {
  expect(isPublicWebhookAddress('8.8.4.4')).toBe(true);
  expect(isPublicWebhookAddress('2606:4700::1111')).toBe(true);
  expect(parseWebhookUrl('http://2130706433/', false)).toBeNull();
  expect(parseWebhookUrl('http://[::ffff:7f00:1]/', true)?.hostname).toBe('[::ffff:7f00:1]');
  expect(parseWebhookUrl('http://example.test/a#fragment', true)).toBeNull();
  expect(parseWebhookUrl('http://someone@example.test/a', true)).toBeNull();
  expect(parseWebhookUrl('file:///tmp/test', true)).toBeNull();
});

it('refuses a hostname when any DNS result is private', async () => {
  lookup.mockResolvedValue([
    { address: '8.8.4.4', family: 4 },
    { address: 'fd12::1', family: 6 },
  ]);
  expect(
    await new WebhookTransport().send('https://receiver.example.test/', false, '{}', {}),
  ).toEqual({ statusCode: null, failure: 'unsafe_destination' });
  expect(lookup).toHaveBeenCalledExactlyOnceWith('receiver.example.test', { all: true });
});

it('connects to the checked address with the original Host and refuses to follow redirects', async () => {
  const received: (string | undefined)[] = [];
  const fake = createServer((request, response) => {
    received.push(request.headers.host);
    response.writeHead(307, { location: '/second' }).end();
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = fake.address() as AddressInfo;
    lookup.mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
    expect(
      await new WebhookTransport().send(
        `http://receiver.example.test:${port}/first`,
        true,
        '{}',
        {},
      ),
    ).toEqual({ statusCode: 307, failure: 'http_status' });
    expect(received).toEqual([`receiver.example.test:${port}`]);
    expect(lookup).toHaveBeenCalledTimes(1);
  } finally {
    await new Promise<void>((resolve, reject) => {
      fake.close((error) => {
        if (error === undefined) resolve();
        else reject(error);
      });
    });
  }
});
