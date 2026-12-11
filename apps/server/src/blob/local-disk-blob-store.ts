import { randomUUID } from 'node:crypto';
import { mkdir, open, opendir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { assertBlobKey, BlobLimitError, type BlobStore } from './blob-store.js';

/** Maximum logical bytes for objects, session namespaces and the local store. */
export interface BlobLimits {
  maxObjectBytes: number;
  maxSessionBytes: number;
  maxStoreBytes: number;
}

/**
 * {@link BlobStore} on a local directory (a Docker volume in compose).
 *
 * @remarks
 * Writes go to a temporary file renamed into place, so a reader never sees a
 * partial blob. Not shared between hosts: replace with S3 for several server
 * instances.
 */
export class LocalDiskBlobStore implements BlobStore {
  private mutations = Promise.resolve();

  /**
   * Creates a store rooted at a directory.
   *
   * @param root - Directory holding the blobs; created on first write.
   * @param limits - Byte budgets for the local store.
   */
  constructor(
    private readonly root: string,
    private readonly limits: BlobLimits = {
      maxObjectBytes: 32 * 1024 ** 2,
      maxSessionBytes: 512 * 1024 ** 2,
      maxStoreBytes: 8 * 1024 ** 3,
    },
  ) {}

  /**
   * Writes a blob atomically.
   *
   * @param key - Blob key.
   * @param data - Content.
   * @returns Resolves after the blob is published.
   * @throws Error for an invalid key or a filesystem error, or {@link BlobLimitError} for a quota.
   */
  put(key: string, data: Buffer): Promise<void> {
    return this.mutate(async () => {
      const path = this.pathOf(key);
      await this.checkLimits(key, data.length);
      await mkdir(dirname(path), { recursive: true });
      const tmp = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, data);
        await rename(tmp, path);
      } finally {
        await rm(tmp, { force: true }).catch(() => undefined);
      }
    });
  }

  /**
   * Reads a blob.
   *
   * @param key - Blob key.
   * @returns The content, or null when absent.
   * @throws Error for an invalid key or a filesystem error other than "not found".
   */
  async get(key: string): Promise<Buffer | null> {
    try {
      return await readFile(this.pathOf(key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /**
   * Opens an existing blob as a stream that closes its file when consumed or destroyed.
   * @param key - Blob key.
   * @returns The stream, or null when the key is absent.
   */
  async open(key: string): Promise<Readable | null> {
    try {
      return (await open(this.pathOf(key), 'r')).createReadStream();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /**
   * Deletes a key prefix (a directory).
   *
   * @param prefix - Key prefix ending at a segment boundary.
   * @returns Resolves after the prefix is absent.
   * @throws Error for an invalid prefix.
   */
  deletePrefix(prefix: string): Promise<void> {
    return this.mutate(() => rm(this.pathOf(prefix), { recursive: true, force: true }));
  }

  private mutate(task: () => Promise<void>): Promise<void> {
    const operation = this.mutations.then(task);
    this.mutations = operation.catch(() => undefined);
    return operation;
  }

  private pathOf(key: string): string {
    return join(this.root, assertBlobKey(key));
  }

  private async checkLimits(key: string, bytes: number): Promise<void> {
    if (bytes > this.limits.maxObjectBytes)
      throw new BlobLimitError('Blob object byte limit exceeded');
    const [namespace, sessionId] = key.split('/');
    if (namespace === 'sessions' && sessionId !== undefined) {
      const available = this.limits.maxSessionBytes - bytes;
      if (
        available < 0 ||
        (await diskBytes(this.pathOf(`sessions/${sessionId}`), available)) > available
      ) {
        throw new BlobLimitError('Session blob byte limit exceeded');
      }
    }
    const available = this.limits.maxStoreBytes - bytes;
    if (available < 0 || (await diskBytes(this.root, available)) > available) {
      throw new BlobLimitError('Blob store byte limit exceeded');
    }
  }
}

/**
 * Counts files already present, including legacy blobs and temporary files.
 * @param path - Directory to scan.
 * @param limit - Stop scanning once this many bytes are exceeded.
 * @returns The size or a value above the limit.
 */
async function diskBytes(path: string, limit: number): Promise<number> {
  let bytes = 0;
  try {
    for await (const entry of await opendir(path)) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) bytes += await diskBytes(child, limit - bytes);
      if (entry.isFile()) bytes += (await stat(child)).size;
      if (bytes > limit) break;
    }
  } catch (error) {
    // The store root or session directory may not exist yet.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return bytes;
}
