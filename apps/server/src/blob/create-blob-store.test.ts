import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonLogger } from '../common/logger.js';
import { loadConfig } from '../config/config.js';
import { createBlobStore } from './create-blob-store.js';
import { LocalDiskBlobStore } from './local-disk-blob-store.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function config(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-blob-factory-'));
  dirs.push(dir);
  return loadConfig({
    ORCH_DATABASE_URL: 'postgres://x',
    ORCH_ADMIN_EMAIL: 'admin@example.com',
    ORCH_ADMIN_PASSWORD: 'long-enough',
    ORCH_BLOB_DIR: dir,
    ...env,
  });
}

describe('createBlobStore', () => {
  it('warns once when the deprecated ORCH_BLOB_STORE contradicts ORCH_S3_BUCKET', async () => {
    const logger = new JsonLogger('error');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const store = await createBlobStore(
      config({ ORCH_BLOB_STORE: 'local', ORCH_S3_BUCKET: 'blobs' }),
      logger,
    );
    expect(store).toBeInstanceOf(LocalDiskBlobStore);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/ORCH_BLOB_STORE=local/);
  });

  it('stays silent without a contradiction', async () => {
    const logger = new JsonLogger('error');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    expect(await createBlobStore(config({}), logger)).toBeInstanceOf(LocalDiskBlobStore);
    expect(warn).not.toHaveBeenCalled();
  });
});
