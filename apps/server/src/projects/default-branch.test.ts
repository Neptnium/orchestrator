import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { LookupAddress } from 'node:dns';
import {
  type AdvertisementGet,
  isPublicAddress,
  parseHeadSymref,
  publicOnlyLookup,
  readDefaultBranch,
} from './default-branch.js';

// The start of GitHub's answer for octocat/Hello-World (trimmed).
const ADVERTISEMENT =
  '001e# service=git-upload-pack\n0000015b7fd1a60b01f91b314f59955a4e4d4e80d8edf11d HEAD\0' +
  'multi_ack thin-pack side-band no-done symref=HEAD:refs/heads/master filter ' +
  'object-format=sha1 agent=git/github\n003f7fd1a60b01f91b314f59955a4e4d4e80d8edf11d refs/heads/master\n';

function getReturning(chunks: string[], status = 200): { get: AdvertisementGet; urls: string[] } {
  const urls: string[] = [];
  const encoder = new TextEncoder();
  const get: AdvertisementGet = (url) => {
    urls.push(url.toString());
    async function* body() {
      for (const chunk of chunks) {
        await Promise.resolve();
        yield encoder.encode(chunk);
      }
    }
    return Promise.resolve({ status, body: body() });
  };
  return { get, urls };
}

describe('parseHeadSymref', () => {
  it('reads the branch HEAD points to', () => {
    expect(parseHeadSymref(ADVERTISEMENT)).toBe('master');
  });

  it('returns null without a symref, for a truncated name, or for an invalid name', () => {
    expect(parseHeadSymref('001e# service=git-upload-pack\n0000')).toBeNull();
    expect(parseHeadSymref('… symref=HEAD:refs/heads/mai')).toBeNull();
    expect(parseHeadSymref('… symref=HEAD:refs/heads/../evil x')).toBeNull();
  });
});

describe('readDefaultBranch', () => {
  it('asks the smart HTTP endpoint and parses the answer across chunks', async () => {
    const half = ADVERTISEMENT.indexOf('symref=') + 20;
    const { get, urls } = getReturning([ADVERTISEMENT.slice(0, half), ADVERTISEMENT.slice(half)]);
    await expect(
      readDefaultBranch('https://github.com/octocat/Hello-World.git/?x=1#y', { get }),
    ).resolves.toBe('master');
    expect(urls).toEqual([
      'https://github.com/octocat/Hello-World.git/info/refs?service=git-upload-pack',
    ]);
  });

  it('returns null for an error status or an answer without HEAD', async () => {
    await expect(
      readDefaultBranch('https://example.com/r.git', getReturning(['nope'], 404)),
    ).resolves.toBeNull();
    await expect(
      readDefaultBranch('https://example.com/r.git', getReturning(['0000'])),
    ).resolves.toBeNull();
  });

  it('stops reading after 64 KiB', async () => {
    const filler = 'x'.repeat(16 * 1024);
    const { get } = getReturning([filler, filler, filler, filler, ' symref=HEAD:refs/heads/late ']);
    await expect(readDefaultBranch('https://example.com/r.git', { get })).resolves.toBeNull();
  });
});

describe('readDefaultBranch destinations', () => {
  let server: Server | undefined;
  let connections = 0;

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      if (server === undefined) resolve();
      else
        server.close(() => {
          resolve();
        });
    });
    server = undefined;
  });

  /** A TCP server on every local address that counts the connections it gets. */
  async function listen(): Promise<number> {
    connections = 0;
    const listening = createServer((socket) => {
      connections++;
      socket.destroy();
    });
    server = listening;
    await new Promise<void>((resolve) => listening.listen(0, '::', resolve));
    const address = listening.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    return address.port;
  }

  it.each(['localhost', '127.0.0.1', '[::1]'])('refuses %s before connecting', async (host) => {
    const port = await listen();
    await expect(
      readDefaultBranch(`https://${host}:${port.toString()}/r.git`, { timeoutMs: 2000 }),
    ).rejects.toThrow(/public/);
    expect(connections).toBe(0);
  });
});

describe('isPublicAddress', () => {
  it.each([
    '8.8.8.8',
    '140.82.112.3',
    '1.1.1.1',
    '2606:4700::1111',
    '2a01:4f8::1',
    '::ffff:8.8.8.8',
  ])('accepts %s', (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each([
    '127.0.0.1',
    '127.1.2.3',
    '10.1.2.3',
    '172.16.5.4',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '192.0.2.10',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::127.0.0.1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:169.254.169.254',
    'fd00::1',
    'fc12:3456::1',
    'fe80::1',
    'ff02::1',
    '64:ff9b::a00:1',
    '2002:a00:1::1',
    '2001:db8::1',
    '2001:0:4136:e378::1',
    'example.com',
    '',
  ])('refuses %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

describe('publicOnlyLookup', () => {
  const answer: LookupAddress[] = [
    { address: '10.0.0.5', family: 4 },
    { address: '140.82.112.3', family: 4 },
    { address: 'fd00::5', family: 6 },
    { address: '2606:4700::1111', family: 6 },
  ];

  function run(
    addresses: LookupAddress[],
    all: boolean,
  ): Promise<{ error: NodeJS.ErrnoException | null; result: unknown; family?: number }> {
    const lookup = publicOnlyLookup(() => Promise.resolve(addresses));
    return new Promise((resolve) => {
      lookup('repo.example', { all }, (error, result, family) => {
        resolve({ error, result, family });
      });
    });
  }

  it('keeps only the public addresses', async () => {
    expect(await run(answer, true)).toEqual({
      error: null,
      result: [
        { address: '140.82.112.3', family: 4 },
        { address: '2606:4700::1111', family: 6 },
      ],
      family: undefined,
    });
    expect(await run(answer, false)).toEqual({
      error: null,
      result: '140.82.112.3',
      family: 4,
    });
  });

  it('fails when no public address is left', async () => {
    const { error } = await run(
      [
        { address: '127.0.0.1', family: 4 },
        { address: '::1', family: 6 },
      ],
      true,
    );
    expect(error?.code).toBe('ENONPUBLIC');
  });

  it('passes resolver errors on', async () => {
    const lookup = publicOnlyLookup(() =>
      Promise.reject(Object.assign(new Error('nope'), { code: 'ENOTFOUND' })),
    );
    const error = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      lookup('missing.example', {}, (failure) => {
        resolve(failure);
      });
    });
    expect(error?.code).toBe('ENOTFOUND');
  });
});
