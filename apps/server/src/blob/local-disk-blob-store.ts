import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, opendir, readFile, rename, rm, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { MAX_ARTIFACT_BYTES } from '@app/protocol';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  assertBlobKey,
  BlobLimitError,
  blobKeySession,
  type BlobStore,
  exactSize,
} from './blob-store.js';

/** Maximum logical bytes for objects, session namespaces and the local store. */
export interface BlobLimits {
  maxObjectBytes: number;
  maxSessionBytes: number;
  maxStoreBytes: number;
}

/**
 * The session and store byte limits, which an administrator changes in the
 * app (Data › Storage limits) while the server runs.
 */
export type BlobQuotas = Pick<BlobLimits, 'maxSessionBytes' | 'maxStoreBytes'>;

/** Options of a {@link LocalDiskBlobStore}. */
export interface LocalDiskBlobStoreOptions {
  /**
   * Reads the session and store limits at each write. Absent: the limits
   * given to the constructor hold.
   */
  quotas?: () => Promise<BlobQuotas>;
  /** Releases what `quotas` holds (its database pool) when the server stops. */
  onDestroy?: () => Promise<void>;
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
  private readonly pending: BlobUsage = { storeBytes: 0, sessions: new Map() };
  private readonly activeStagingKeys = new Set<string>();

  /**
   * Creates a store rooted at a directory.
   *
   * @param root - Directory holding the blobs; created on first write.
   * @param limits - Byte budgets for the local store.
   * @param options - Where the session and store limits are read at each write.
   */
  constructor(
    private readonly root: string,
    private readonly limits: BlobLimits = {
      maxObjectBytes: MAX_ARTIFACT_BYTES,
      maxSessionBytes: 512 * 1024 ** 2,
      maxStoreBytes: 8 * 1024 ** 3,
    },
    private readonly options: LocalDiskBlobStoreOptions = {},
  ) {}

  /** Releases the reader of the limits when the server stops. */
  async onModuleDestroy(): Promise<void> {
    await this.options.onDestroy?.();
  }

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
  async putStream(key: string, bytes: number, data: AsyncIterable<Buffer>): Promise<void> {
    const path = this.pathOf(key);
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new RangeError('Expected a non-negative integer blob size');
    }
    if (bytes > this.limits.maxObjectBytes) {
      throw new BlobLimitError('Blob object byte limit exceeded');
    }
    const sessionId = sessionOf(key);
    // Read before the serialized section: a slow read must not hold other writes.
    const quotas = this.options.quotas === undefined ? this.limits : await this.options.quotas();
    const stagedKey = `${STAGING}/${key}/${randomUUID()}`;
    const tmp = join(this.root, stagedKey);
    const file = await this.mutate(async () => {
      const usage = await this.loadUsage();
      // Reserve all declared bytes while the old blob and the staged file coexist.
      if (
        sessionId !== undefined &&
        (usage.sessions.get(sessionId) ?? 0) + (this.pending.sessions.get(sessionId) ?? 0) + bytes >
          quotas.maxSessionBytes
      ) {
        throw new BlobLimitError('Session blob byte limit exceeded');
      }
      if (usage.storeBytes + this.pending.storeBytes + bytes > quotas.maxStoreBytes) {
        throw new BlobLimitError('Blob store byte limit exceeded');
      }
      await mkdir(dirname(tmp), { recursive: true });
      const file = await open(tmp, 'wx');
      this.activeStagingKeys.add(stagedKey);
      this.pending.storeBytes += bytes;
      adjustSession(this.pending, sessionId, bytes);
      return file;
    });

    const release = async () => {
      this.activeStagingKeys.delete(stagedKey);
      this.pending.storeBytes -= bytes;
      adjustSession(this.pending, sessionId, -bytes);
      // A concurrent write to the same key can still own a file in this directory.
      await rmdir(dirname(tmp)).catch(() => undefined);
    };
    try {
      await pipeline(Readable.from(exactSize(data, bytes)), file.createWriteStream());
      await this.mutate(async () => {
        const usage = await this.loadUsage();
        const previous = await lstatIfPresent(path);
        await mkdir(dirname(path), { recursive: true });
        await rename(tmp, path);
        const change = bytes - (previous?.isFile() ? previous.size : 0);
        usage.storeBytes += change;
        adjustSession(usage, sessionId, change);
        await release();
      });
    } catch (error) {
      await this.mutate(async () => {
        try {
          await rm(tmp, { force: true });
        } catch {
          // A surviving staging file is counted on the next scan.
          this.usage = null;
        } finally {
          await release();
        }
      });
      throw error;
    }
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
          : await Promise.all([
              diskUsage(this.root, prefix, this.activeStagingKeys),
              diskUsage(this.root, staged, this.activeStagingKeys),
            ]);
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

  private async loadUsage(): Promise<BlobUsage> {
    return (this.usage ??= await diskUsage(this.root, '', this.activeStagingKeys));
  }

  private mutate<T>(task: () => Promise<T>): Promise<T> {
    const operation = this.mutations.then(task);
    this.mutations = operation.then(
      () => undefined,
      () => undefined,
    );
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
  return blobKeySession(key.startsWith(`${STAGING}/`) ? key.slice(STAGING.length + 1) : key);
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
 * @param activeStagingKeys - Files already covered by an outstanding reservation.
 * @returns The totals for the store and session namespaces in that subtree.
 */
async function diskUsage(
  root: string,
  prefix: string,
  activeStagingKeys: ReadonlySet<string>,
): Promise<BlobUsage> {
  const usage: BlobUsage = { storeBytes: 0, sessions: new Map() };
  await count(prefix);
  return usage;

  async function count(key: string): Promise<void> {
    if (activeStagingKeys.has(key)) return;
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
