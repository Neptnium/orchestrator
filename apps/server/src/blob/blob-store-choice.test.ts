import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { localStoreHasBlobs } from './blob-store-choice.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orch-blob-choice-'));
  dirs.push(dir);
  return dir;
}

describe('localStoreHasBlobs', () => {
  it('finds no blob in a missing, empty or staging-only directory', async () => {
    const dir = directory();
    expect(await localStoreHasBlobs(join(dir, 'missing'))).toBe(false);
    expect(await localStoreHasBlobs(dir)).toBe(false);
    mkdirSync(join(dir, '.staging'));
    writeFileSync(join(dir, '.staging', 'partial'), 'x');
    mkdirSync(join(dir, 'sessions', 'empty'), { recursive: true });
    expect(await localStoreHasBlobs(dir)).toBe(false);
  });

  it('finds a blob nested under its key path', async () => {
    const dir = directory();
    mkdirSync(join(dir, 'sessions', 's1'), { recursive: true });
    writeFileSync(join(dir, 'sessions', 's1', 'tool-output'), 'x');
    expect(await localStoreHasBlobs(dir)).toBe(true);
  });
});
