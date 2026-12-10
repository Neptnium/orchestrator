import { mkdtempSync } from 'node:fs';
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
});
