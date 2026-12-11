import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assertBlobKey, type BlobStore } from './blob-store.js';

/**
 * {@link BlobStore} on a local directory (a Docker volume in compose).
 *
 * @remarks
 * Writes go to a temporary file renamed into place, so a reader never sees a
 * partial blob. Not shared between hosts: replace with S3 for several server
 * instances.
 */
export class LocalDiskBlobStore implements BlobStore {
  /**
   * Creates a store rooted at a directory.
   *
   * @param root - Directory holding the blobs; created on first write.
   */
  constructor(private readonly root: string) {}

  /**
   * Writes a blob atomically.
   *
   * @param key - Blob key.
   * @param data - Content.
   * @throws Error for an invalid key or a filesystem error.
   */
  async put(key: string, data: Buffer): Promise<void> {
    const path = this.pathOf(key);
    await mkdir(dirname(path), { recursive: true });
    // Unique per write: concurrent writes to one key never share a temporary file.
    const tmp = `${path}.${randomUUID()}.tmp`;
    await writeFile(tmp, data);
    await rename(tmp, path);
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
   * Deletes a key prefix (a directory).
   *
   * @param prefix - Key prefix ending at a segment boundary.
   * @throws Error for an invalid prefix.
   */
  async deletePrefix(prefix: string): Promise<void> {
    await rm(this.pathOf(prefix), { recursive: true, force: true });
  }

  private pathOf(key: string): string {
    return join(this.root, assertBlobKey(key));
  }
}
