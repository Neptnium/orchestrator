import { describe, expect, it } from 'vitest';
import { parseHeadSymref, readDefaultBranch } from './default-branch.js';

// The start of GitHub's answer for octocat/Hello-World (trimmed).
const ADVERTISEMENT =
  '001e# service=git-upload-pack\n0000015b7fd1a60b01f91b314f59955a4e4d4e80d8edf11d HEAD\0' +
  'multi_ack thin-pack side-band no-done symref=HEAD:refs/heads/master filter ' +
  'object-format=sha1 agent=git/github\n003f7fd1a60b01f91b314f59955a4e4d4e80d8edf11d refs/heads/master\n';

function fetchReturning(chunks: string[], status = 200): { fetch: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const fake = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    urls.push(input instanceof Request ? input.url : input.toString());
    expect(init?.redirect).toBe('manual');
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    return Promise.resolve(new Response(body, { status }));
  };
  return { fetch: fake, urls };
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
    const { fetch, urls } = fetchReturning([
      ADVERTISEMENT.slice(0, half),
      ADVERTISEMENT.slice(half),
    ]);
    await expect(
      readDefaultBranch('https://github.com/octocat/Hello-World.git/?x=1#y', { fetch }),
    ).resolves.toBe('master');
    expect(urls).toEqual([
      'https://github.com/octocat/Hello-World.git/info/refs?service=git-upload-pack',
    ]);
  });

  it('returns null for an error status or an answer without HEAD', async () => {
    await expect(
      readDefaultBranch('https://example.com/r.git', fetchReturning(['nope'], 404)),
    ).resolves.toBeNull();
    await expect(
      readDefaultBranch('https://example.com/r.git', fetchReturning(['0000'])),
    ).resolves.toBeNull();
  });

  it('stops reading after 64 KiB', async () => {
    const filler = 'x'.repeat(16 * 1024);
    const { fetch } = fetchReturning([
      filler,
      filler,
      filler,
      filler,
      ' symref=HEAD:refs/heads/late ',
    ]);
    await expect(readDefaultBranch('https://example.com/r.git', { fetch })).resolves.toBeNull();
  });
});
