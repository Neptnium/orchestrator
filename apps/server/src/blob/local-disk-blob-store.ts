import { lstat, mkdir, open, opendir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { MAX_ARTIFACT_BYTES } from '@app/protocol';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { assertBlobKey, BlobLimitError, type BlobStore } from './blob-store.js';

/** Maximum logical bytes for objects, session namespaces and the local store. */
export interface BlobLimits {
  maxObjectBytes: number;
  maxSessionBytes: number;
  maxStoreBytes: number;
}

const STAGING = '.staging';

interface BlobUsage {
  storeBytes: number;
  sessions: Map<string, number>;
}

/**
 * {@link BlobStore} on a local directory (a Docker volume in compose).
 *
 * @remarks
 * Writes go to a temporary file renamed into place, so a reader never sees a
 * partial blob. One server owns the directory. Its usage index is derived
 * from the files on disk and kept current by serialized mutations.
 */
export class LocalDiskBlobStore implements BlobStore {
  private mutations = Promise.resolve();
  private usage: BlobUsage | null = null;

  /**
   * Creates a store rooted at a directory.
   *
   * @param root - Directory holding the blobs; created on first write.
   * @param limits - Byte budgets for the local store.
   */
  constructor(
    private readonly root: string,
    private readonly limits: BlobLimits = {
      maxObjectBytes: MAX_ARTIFACT_BYTES,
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
    return this.putStream(key, data.length, Readable.from([data]));
  }

  /**
   * Writes a bounded stream, publishing it only after the iterator verifies the content.
   * @param key - Blob key.
   * @param bytes - Expected byte count.
   * @param data - Validated byte stream.
   * @returns Resolves after the blob is published.
   */
  putStream(key: string, bytes: number, data: AsyncIterable<Buffer>): Promise<void> {
    return this.mutate(async () => {
      const path = this.pathOf(key);
      if (bytes > this.limits.maxObjectBytes)
        throw new BlobLimitError('Blob object byte limit exceeded');
      const usage = (this.usage ??= await diskUsage(this.root));
      const sessionId = sessionOf(key);
      // The old blob and the temporary replacement coexist until rename.
      if (
        sessionId !== undefined &&
        (usage.sessions.get(sessionId) ?? 0) + bytes > this.limits.maxSessionBytes
      ) {
        throw new BlobLimitError('Session blob byte limit exceeded');
      }
      if (usage.storeBytes + bytes > this.limits.maxStoreBytes) {
        throw new BlobLimitError('Blob store byte limit exceeded');
      }
      const tmp = join(this.root, STAGING, key);
      const [previous, interrupted] = await Promise.all([
        lstatIfPresent(path),
        lstatIfPresent(tmp),
      ]);
      await mkdir(dirname(path), { recursive: true });
      await mkdir(dirname(tmp), { recursive: true });
      try {
        const file = await open(tmp, 'w');
        await pipeline(Readable.from(exactSize(data, bytes)), file.createWriteStream());
        await rename(tmp, path);
      } catch (error) {
        // A failed write or failed temporary-file cleanup can leave bytes on disk.
        this.usage = null;
        await rm(tmp, { force: true }).catch(() => undefined);
        throw error;
      }
      const change =
        bytes -
        (previous?.isFile() ? previous.size : 0) -
        (interrupted?.isFile() ? interrupted.size : 0);
      usage.storeBytes += change;
      adjustSession(usage, sessionId, change);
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
    return this.mutate(async () => {
      const path = this.pathOf(prefix);
      const usage = this.usage;
      const sessionId = sessionOf(prefix);
      const wholeSession = sessionId !== undefined && prefix === `sessions/${sessionId}`;
      const staged = `${STAGING}/${prefix}`;
      const removed =
        usage === null || wholeSession
          ? []
          : await Promise.all([diskUsage(this.root, prefix), diskUsage(this.root, staged)]);
      try {
        await rm(path, { recursive: true, force: true });
        await rm(join(this.root, staged), { recursive: true, force: true });
      } catch (error) {
        // Recursive deletion can succeed for some paths before it fails.
        this.usage = null;
        throw error;
      }
      if (usage === null) return;
      if (wholeSession) {
        usage.storeBytes -= usage.sessions.get(sessionId) ?? 0;
        usage.sessions.delete(sessionId);
      } else {
        for (const subtree of removed) {
          usage.storeBytes -= subtree.storeBytes;
          for (const [id, bytes] of subtree.sessions) adjustSession(usage, id, -bytes);
        }
      }
    });
  }

  private mutate(task: () => Promise<void>): Promise<void> {
    const operation = this.mutations.then(task);
    this.mutations = operation.catch(() => undefined);
    return operation;
  }

  private pathOf(key: string): string {
    if (key === STAGING || key.startsWith(`${STAGING}/`)) {
      throw new Error('Blob key points into the staging directory');
    }
    return join(this.root, assertBlobKey(key));
  }
}

/**
 * Finds the session namespace for a slash-separated key, if any.
 * @param key - Path relative to the blob store.
 * @returns The owning session id, if the path is in a session namespace.
 */
function sessionOf(key: string): string | undefined {
  const logical = key.startsWith(`${STAGING}/`) ? key.slice(STAGING.length + 1) : key;
  const [namespace, sessionId] = logical.split('/', 2);
  return namespace === 'sessions' ? sessionId : undefined;
}

/**
 * Applies a byte change to the owning session and drops empty entries.
 * @param usage - Usage index to update.
 * @param sessionId - Session namespace, if any.
 * @param change - Signed change in stored bytes.
 */
function adjustSession(usage: BlobUsage, sessionId: string | undefined, change: number): void {
  if (sessionId === undefined) return;
  const bytes = (usage.sessions.get(sessionId) ?? 0) + change;
  if (bytes === 0) usage.sessions.delete(sessionId);
  else usage.sessions.set(sessionId, bytes);
}

/**
 * Counts regular files on disk, including legacy blobs and temporary files.
 * @param root - Store root.
 * @param prefix - Relative subtree to measure, or empty for the entire store.
 * @returns The totals for the store and session namespaces in that subtree.
 */
async function diskUsage(root: string, prefix = ''): Promise<BlobUsage> {
  const usage: BlobUsage = { storeBytes: 0, sessions: new Map() };
  await count(prefix);
  return usage;

  async function count(key: string): Promise<void> {
    const path = join(root, key);
    const entry = await lstatIfPresent(path);
    if (entry?.isFile()) {
      usage.storeBytes += entry.size;
      adjustSession(usage, sessionOf(key), entry.size);
    } else if (entry?.isDirectory()) {
      for await (const child of await opendir(path)) {
        if (child.isFile() || child.isDirectory()) {
          await count(key === '' ? child.name : `${key}/${child.name}`);
        }
      }
    }
  }
}

/**
 * Stats a path without following a symbolic link.
 * @param path - Path to check.
 * @returns File information, or undefined if the path is absent.
 */
async function lstatIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/**
 * Checks the actual stream size before publishing it.
 * @param data - Chunks from the writer.
 * @param bytes - Exact expected size.
 * @returns The stream of verified chunks.
 */
async function* exactSize(data: AsyncIterable<Buffer>, bytes: number): AsyncGenerator<Buffer> {
  let remaining = bytes;
  for await (const chunk of data) {
    remaining -= chunk.length;
    if (remaining < 0) throw new Error('Blob exceeds its expected size');
    yield chunk;
  }
  if (remaining !== 0) throw new Error('Blob is shorter than its expected size');
}
