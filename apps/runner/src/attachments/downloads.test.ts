import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AttachmentRef } from '@app/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AttachmentDownloads, removeStaleAttachments } from './downloads.js';

let server: Server;
let url: string;
let sessionDir: string;
/** Bytes served for each attachment id, and the ids requested, in order. */
const served = new Map<string, Buffer>();
const requested: string[] = [];
/** Ids whose 404 comes late, after the other files of the prompt are stored. */
const late = new Set<string>();

beforeEach(async () => {
  served.clear();
  late.clear();
  requested.length = 0;
  sessionDir = await mkdtemp(join(tmpdir(), 'orch-attachments-'));
  server = createServer((request, response) => {
    const id = request.url?.split('/').at(-1) ?? '';
    requested.push(id);
    const bytes = served.get(id);
    if (bytes === undefined) {
      setTimeout(() => response.writeHead(404).end(), late.has(id) ? 500 : 0);
      return;
    }
    response.setHeader('content-length', bytes.length);
    response.end(bytes);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  await rm(sessionDir, { recursive: true, force: true });
});

function attachment(text: string): AttachmentRef {
  const bytes = Buffer.from(text);
  const ref = {
    id: randomUUID(),
    name: `${text}.txt`,
    mediaType: 'text/plain',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  served.set(ref.id, bytes);
  return ref;
}

const staging = () => join(sessionDir, 'attachments');

async function staged(): Promise<string[]> {
  return (await readdir(staging())).sort();
}

/** Marks staged files as last used in this order, one second apart. */
async function usedInOrder(...refs: AttachmentRef[]): Promise<void> {
  const start = Date.now() / 1000 - refs.length - 10;
  for (const [index, ref] of refs.entries())
    await utimes(join(staging(), ref.id), start + index, start + index);
}

describe('AttachmentDownloads', () => {
  it('reuses verified files and evicts the least recently used ones beyond the session bound', async () => {
    const downloads = new AttachmentDownloads(url, 'token', { maxStagedBytes: 10 });
    const prepare = (refs: AttachmentRef[]) =>
      downloads.prepare(randomUUID(), sessionDir, refs, new AbortController().signal);
    const [a, b, c, d] = ['aaaa', 'bbbb', 'cccc', 'dddd'].map(attachment) as [
      AttachmentRef,
      AttachmentRef,
      AttachmentRef,
      AttachmentRef,
    ];

    const first = await prepare([a, b]);
    expect(first.map(({ path }) => path)).toEqual([join(staging(), a.id), join(staging(), b.id)]);
    await usedInOrder(a, b);
    // 12 bytes would not fit in 10: the oldest file the prompt does not name goes.
    await prepare([c]);
    expect(await staged()).toEqual([b.id, c.id].sort());
    // Named again: no download, and it becomes the most recently used.
    await usedInOrder(b, c);
    const again = await prepare([b]);
    expect(again).toEqual([{ ...b, path: join(staging(), b.id) }]);
    await prepare([d]);
    expect(await staged()).toEqual([b.id, d.id].sort());
    expect(requested).toEqual([a.id, b.id, c.id, d.id]);
    expect(await readFile(join(staging(), b.id), 'utf8')).toBe('bbbb');
  });

  it('downloads again a staged file that no longer matches its reference', async () => {
    const downloads = new AttachmentDownloads(url, 'token');
    const ref = attachment('original');
    const signal = new AbortController().signal;
    const [file] = await downloads.prepare(randomUUID(), sessionDir, [ref], signal);
    // Same size, other bytes: an agent edited the linked file.
    await writeFile(file!.path, 'ORIGINAL');
    await downloads.prepare(randomUUID(), sessionDir, [ref], signal);
    expect(await readFile(file!.path, 'utf8')).toBe('original');
    expect(requested).toEqual([ref.id, ref.id]);
  });

  // Root reads the file whatever its mode, so the case cannot happen there.
  it.skipIf(process.getuid?.() === 0)(
    'downloads again a staged file it can no longer read (review: unreadable cache)',
    async () => {
      const downloads = new AttachmentDownloads(url, 'token');
      const ref = attachment('readable');
      const signal = new AbortController().signal;
      const [file] = await downloads.prepare(randomUUID(), sessionDir, [ref], signal);
      // Same size, no read permission: an agent ran chmod on the linked file.
      await chmod(file!.path, 0o000);
      const [again] = await downloads.prepare(randomUUID(), sessionDir, [ref], signal);
      expect(again?.path).toBe(file!.path);
      expect(await readFile(file!.path, 'utf8')).toBe('readable');
      expect(requested).toEqual([ref.id, ref.id]);
    },
  );

  it('keeps every file of a prompt larger than the bound', async () => {
    const downloads = new AttachmentDownloads(url, 'token', { maxStagedBytes: 6 });
    const signal = new AbortController().signal;
    const old = attachment('old!');
    await downloads.prepare(randomUUID(), sessionDir, [old], signal);
    const refs = ['eeee', 'ffff'].map(attachment);
    await downloads.prepare(randomUUID(), sessionDir, refs, signal);
    expect(await staged()).toEqual(refs.map(({ id }) => id).sort());
  });

  it('leaves no partial file and keeps the completed files when a prompt fails', async () => {
    const downloads = new AttachmentDownloads(url, 'token');
    const signal = new AbortController().signal;
    const good = attachment('good');
    const missing = { ...attachment('gone'), name: 'gone.txt' };
    served.delete(missing.id);
    late.add(missing.id);
    await expect(
      downloads.prepare(randomUUID(), sessionDir, [good, missing], signal),
    ).rejects.toThrow('Could not prepare attachment "gone.txt"');
    expect(await staged()).toEqual([good.id]);
  });
});

describe('removeStaleAttachments', () => {
  it('removes interrupted writes and earlier per-prompt directories, and keeps staged files', async () => {
    await mkdir(join(sessionDir, 'attachments-AbC123'), { recursive: true });
    await writeFile(join(sessionDir, 'attachments-AbC123', `0-${randomUUID()}`), 'half');
    await mkdir(staging());
    const kept = randomUUID();
    await writeFile(join(staging(), kept), 'complete');
    await writeFile(join(staging(), `.partial-${randomUUID()}`), 'half');
    await writeFile(join(sessionDir, 'state.json'), '{}');

    await removeStaleAttachments(sessionDir);

    expect((await readdir(sessionDir)).sort()).toEqual(['attachments', 'state.json']);
    expect(await staged()).toEqual([kept]);
  });

  it('accepts a session without attachments', async () => {
    await expect(removeStaleAttachments(sessionDir)).resolves.toBeUndefined();
    await expect(removeStaleAttachments(join(sessionDir, 'gone'))).resolves.toBeUndefined();
  });
});
