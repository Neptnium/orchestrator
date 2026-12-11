import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertBlobKey } from './blob-store.js';
import { LocalDiskBlobStore } from './local-disk-blob-store.js';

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
});
