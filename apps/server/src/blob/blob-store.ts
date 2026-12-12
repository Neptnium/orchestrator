import type { Readable } from 'node:stream';

/** Injection token of the configured {@link BlobStore}. */
export const BLOB_STORE = Symbol('BLOB_STORE');

/**
 * Stores opaque byte blobs by key.
 *
 * @remarks
 * One of the four pluggable interfaces: local disk tonight, S3 later. Used for
 * content too large to keep inline in an event payload (full tool outputs).
 * Keys are slash-separated paths made of `[A-Za-z0-9._-]` segments. Only the
 * server creates them (`sessions/<session>/events/<attempt>/<seq>/...`), only for an
 * event it is inserting for the first time; a runner can never supply one,
 * and an output is served only from its own session's namespace.
 */
export interface BlobStore {
  /** Writes (or overwrites) a blob. */
  put(key: string, data: Buffer): Promise<void>;

  /** Writes a verified stream atomically, reserving its declared size against quotas. */
  putStream(key: string, size: number, data: AsyncIterable<Buffer>): Promise<void>;

  /** Reads a blob, or returns null when it does not exist. */
  get(key: string): Promise<Buffer | null>;

  /** Opens a bounded-memory read stream, or returns null when the blob is absent. */
  open(key: string): Promise<Readable | null>;

  /** Deletes every blob whose key starts with `prefix`. */
  deletePrefix(prefix: string): Promise<void>;
}

/** A blob write would exceed an object, session or store byte limit. */
export class BlobLimitError extends Error {}

/**
 * Validates a blob key.
 *
 * @param key - Key to check.
 * @returns The key, unchanged.
 * @throws Error when the key has an empty, `.` or `..` segment or a character outside `[A-Za-z0-9._-]`.
 */
export function assertBlobKey(key: string): string {
  const segments = key.split('/');
  const valid = segments.every(
    (segment) => /^[A-Za-z0-9._-]+$/.test(segment) && segment !== '.' && segment !== '..',
  );
  if (!valid) throw new Error(`Invalid blob key: ${key}`);
  return key;
}
