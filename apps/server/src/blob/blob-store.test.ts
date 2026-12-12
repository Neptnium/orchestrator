import { mkdtempSync, readdirSync } from 'node:fs';
import { mkdir, opendir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { assertBlobKey } from './blob-store.js';
import { LocalDiskBlobStore } from './local-disk-blob-store.js';

vi.mock('node:fs/promises', { spy: true });

describe('blob store', () => {
  it('validates keys', () => {
    expect(assertBlobKey('sessions/a-b/events/3/output.txt')).toBe(
      'sessions/a-b/events/3/output.txt',
    );
    for (const bad of ['../x', 'a//b', '/abs', 'a/./b', 'a b', '']) {
      expect(() => assertBlobKey(bad)).toThrow();
    }
  });

  it('writes, reads and deletes by prefix', async () => {
    const store = new LocalDiskBlobStore(mkdtempSync(join(tmpdir(), 'orch-blob-test-')));
    await store.put('sessions/s1/a.txt', Buffer.from('one'));
    await store.put('sessions/s1/b/c.txt', Buffer.from('two'));
    expect((await store.get('sessions/s1/a.txt'))?.toString()).toBe('one');
    expect(await store.get('sessions/s1/missing')).toBeNull();
    await store.deletePrefix('sessions/s1');
    expect(await store.get('sessions/s1/b/c.txt')).toBeNull();
  });

  it('F02: concurrent writes to one key use their own temporary files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orch-blob-race-'));
    const store = new LocalDiskBlobStore(root);
    const values = Array.from({ length: 20 }, (_, i) => `value-${String(i)}-`.repeat(5000));
    const results = await Promise.allSettled(
      values.map((value) => store.put('sessions/s/out.txt', Buffer.from(value))),
    );
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(values).toContain((await store.get('sessions/s/out.txt'))?.toString());
    expect(readdirSync(join(root, 'sessions', 's'))).toEqual(['out.txt']);
  });

  it('does not hold the mutation queue while the stream waits for bytes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orch-blob-paused-'));
    const store = new LocalDiskBlobStore(root, {
      maxObjectBytes: 8,
      maxSessionBytes: 8,
      maxStoreBytes: 12,
    });
    let start: () => void = () => undefined;
    let resume: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    async function* bytes(): AsyncGenerator<Buffer> {
      yield Buffer.from('a');
      start();
      await paused;
      yield Buffer.from('b');
    }
    await store.put('sessions/s2/old', Buffer.from('old'));
    const uploading = store.putStream('sessions/s1/slow', 2, bytes());
    await started;
    const unrelated = Promise.all([
      store.put('sessions/s2/new', Buffer.from('new')),
      store.deletePrefix('sessions/s2/old'),
    ]);
    try {
      expect(
        await Promise.race([
          unrelated.then(() => 'completed'),
          sleep(1_000, 'blocked', { ref: false }),
        ]),
      ).toBe('completed');
      expect(await store.get('sessions/s1/slow')).toBeNull();
      expect(await store.get('sessions/s2/old')).toBeNull();
      await expect(store.put('sessions/s1/overflow', Buffer.alloc(7))).rejects.toThrow(
        /Session blob byte limit/,
      );
      await expect(store.put('sessions/s3/overflow', Buffer.alloc(8))).rejects.toThrow(
        /Blob store byte limit/,
      );
      await store.put('sessions/s3/remaining', Buffer.alloc(7));
      resume();
      await uploading;
      expect((await store.get('sessions/s1/slow'))?.toString()).toBe('ab');
    } finally {
      resume();
      await Promise.allSettled([uploading, unrelated]);
      await rm(root, { force: true, recursive: true });
    }
  });

  it('F21: counts legacy and pending files without rescanning the store for each write', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orch-blob-usage-'));
    const rollback = 'sessions/s1/events/rollback';
    const limits = { maxObjectBytes: 10, maxSessionBytes: 10, maxStoreBytes: 16 };
    const store = new LocalDiskBlobStore(root, limits);
    const directories = vi.mocked(opendir);
    try {
      await mkdir(join(root, rollback), { recursive: true });
      await mkdir(join(root, 'sessions/s2'), { recursive: true });
      await writeFile(join(root, rollback, 'output.txt'), Buffer.alloc(4));
      await writeFile(join(root, 'sessions/s2/pending.tmp'), Buffer.alloc(3));
      await writeFile(join(root, 'other.txt'), Buffer.alloc(2));

      await store.put('sessions/s1/current.txt', Buffer.alloc(3));
      expect(directories).toHaveBeenCalledWith(root);
      directories.mockClear();
      await store.put('sessions/s1/current.txt', Buffer.alloc(2));
      await expect(store.put('sessions/s1/overflow', Buffer.alloc(5))).rejects.toThrow(
        /Session blob byte limit/,
      );
      await store.put('sessions/s3/current.txt', Buffer.alloc(5));
      await expect(store.put('sessions/s4/overflow', Buffer.alloc(1))).rejects.toThrow(
        /Blob store byte limit/,
      );
      expect(directories).not.toHaveBeenCalled();

      await store.deletePrefix(rollback);
      await store.deletePrefix(rollback);
      expect(directories.mock.calls).toEqual([[join(root, rollback)]]);
      await store.put('sessions/s4/current.txt', Buffer.alloc(4));
      const restarted = new LocalDiskBlobStore(root, limits);
      await expect(restarted.put('sessions/s4/overflow', Buffer.alloc(1))).rejects.toThrow(
        /Blob store byte limit/,
      );

      directories.mockClear();
      await store.deletePrefix('sessions/s2');
      await store.put('sessions/s4/after-delete.txt', Buffer.alloc(3));
      await expect(store.put('sessions/s4/overflow', Buffer.alloc(1))).rejects.toThrow(
        /Blob store byte limit/,
      );
      expect(directories).not.toHaveBeenCalled();
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it('F21: recounts the remaining bytes after a partially failed prefix deletion', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orch-blob-partial-delete-'));
    const store = new LocalDiskBlobStore(root, {
      maxObjectBytes: 10,
      maxSessionBytes: 10,
      maxStoreBytes: 10,
    });
    const files = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    try {
      await store.put('sessions/s1/rollback/a', Buffer.alloc(2));
      await store.put('sessions/s1/rollback/b', Buffer.alloc(4));
      await store.put('sessions/s2/keep', Buffer.alloc(4));
      vi.mocked(rm).mockImplementationOnce(async () => {
        await files.rm(join(root, 'sessions/s1/rollback/a'));
        throw new Error('partial deletion');
      });
      await expect(store.deletePrefix('sessions/s1/rollback')).rejects.toThrow('partial deletion');
      await store.put('sessions/s2/new', Buffer.alloc(2));
      await expect(store.put('sessions/s2/overflow', Buffer.alloc(1))).rejects.toThrow(
        /Blob store byte limit/,
      );
    } finally {
      await files.rm(root, { force: true, recursive: true });
    }
  });
});
