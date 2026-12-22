import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  type CompletedPart,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import type { OnModuleDestroy } from '@nestjs/common';
import { sql } from 'kysely';
import type { S3BlobConfig } from '../config/config.js';
import type { Db, DbOrTx, Tx } from '../db/database.js';
import {
  assertBlobKey,
  BlobLimitError,
  blobKeySession,
  type BlobStore,
  exactSize,
} from './blob-store.js';
import type { BlobLimits, BlobQuotas } from './local-disk-blob-store.js';

/** One lock for every reservation of the installation: limits are checked one write at a time. */
const USAGE_LOCK = 'orch.blob.usage';
/**
 * How long a reservation counts when its server never releases it (it
 * stopped while writing). Longer than any upload can last.
 */
const RESERVATION_TTL = '6 hours';
/** Most keys one `DeleteObjects` request takes. */
const DELETE_BATCH = 1000;
/**
 * Size of the parts of a multipart upload, and the largest blob sent as one
 * `PutObject`: what one write in progress holds in memory.
 */
const PART_BYTES = 8 * 1024 ** 2;
/** Content type of every object: blobs are opaque bytes. */
const CONTENT_TYPE = 'application/octet-stream';

/** A multipart upload in progress. */
interface Multipart {
  /** Object key, prefix included. */
  key: string;
  /** Its upload id, once started. */
  id: string | null;
  /** The parts sent, in order. */
  parts: CompletedPart[];
}

/**
 * {@link BlobStore} on an S3-compatible service (AWS S3, MinIO, R2), shared
 * by every server of the installation.
 *
 * @remarks
 * - **Published only once verified.** A blob becomes visible only after its
 *   whole stream was read and checked: its size ({@link exactSize}) and what
 *   the caller's iterator checks at its end (an artifact's SHA-256). A blob
 *   up to 8 MiB is one `PutObject` sent then; a larger one is a multipart
 *   upload whose parts are sent as they fill and which is completed only
 *   then, or aborted. S3 completes a streamed `PutObject` as soon as its
 *   declared length arrived, before the caller could refuse the rest, so a
 *   stream is never sent as one. A reader sees the old object or the new one,
 *   never a part. One write holds at most one part in memory. A server that
 *   stops during a multipart upload leaves it incomplete and invisible: give
 *   the bucket a lifecycle rule that aborts incomplete uploads.
 * - **Limits across servers.** Usage lives in Postgres: `blob_objects` (what
 *   is stored, per key) and `blob_reservations` (what is being written). A
 *   write reserves its declared bytes under one advisory lock, after summing
 *   both for the store and for its session in one statement (one snapshot), and keeps them reserved while
 *   the old object at the key still exists, as the local store does. The
 *   reservation becomes the key's row when the object is stored, and is
 *   removed when the write fails; one its server never removed (a crash)
 *   stops counting after six hours. These rows go through a small pool of
 *   the store's own: the ingest writes a blob while it holds a connection of
 *   the server's pool, and must never wait for a second one from it.
 * - **Deletion** lists the prefix and deletes in batches, then removes the
 *   rows. Objects written outside this store (a copied bucket) are served
 *   but not counted.
 * - **Checksums.** Only those S3 requires are sent (`WHEN_REQUIRED`): the
 *   newer default (CRC32 trailers on every upload) is not supported by every
 *   S3-compatible service.
 */
export class S3BlobStore implements BlobStore, OnModuleDestroy {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;

  /**
   * Creates the store; {@link S3BlobStore.start} checks the bucket.
   *
   * @param config - Bucket, endpoint, region, credentials and key prefix.
   * @param db - Database holding the usage rows: a pool of the store's own
   *   in the server (`createBlobStore`), never the one its callers hold.
   * @param limits - Byte budgets per object, per session and for the store.
   * @param ownsDatabase - Whether the store closes `db` when the server stops.
   * @param quotas - Reads the session and store limits in the transaction of
   *   each reservation. Absent: those of `limits` hold.
   */
  constructor(
    config: S3BlobConfig,
    private readonly db: Db,
    private readonly limits: BlobLimits,
    private readonly ownsDatabase = false,
    private readonly quotas?: (tx: Tx) => Promise<BlobQuotas>,
  ) {
    const options: S3ClientConfig = {
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      ...(config.endpoint === null ? {} : { endpoint: config.endpoint }),
      ...(config.accessKeyId === null || config.secretAccessKey === null
        ? {}
        : {
            credentials: {
              accessKeyId: config.accessKeyId,
              secretAccessKey: config.secretAccessKey,
            },
          }),
    };
    this.client = new S3Client(options);
    this.bucket = config.bucket;
    this.prefix = config.prefix;
  }

  /**
   * Checks that the bucket exists and the credentials reach it.
   *
   * @returns When the bucket answered.
   * @throws Error naming the bucket when it is absent or refused.
   */
  async start(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (error) {
      throw new Error(
        `The S3 bucket ${this.bucket} is not reachable (ORCH_S3_*): ${errorText(error)}`,
        { cause: error },
      );
    }
  }

  /**
   * Writes a blob.
   *
   * @param key - Blob key.
   * @param data - Content.
   * @returns Resolves after the blob is stored.
   * @throws Error for an invalid key or an S3 error, or {@link BlobLimitError} for a limit.
   */
  put(key: string, data: Buffer): Promise<void> {
    return this.putStream(key, data.length, Readable.from([data]));
  }

  /**
   * Writes a stream of a declared size, stored only once all of it arrived.
   *
   * @param key - Blob key.
   * @param bytes - Exact size.
   * @param data - The bytes.
   * @returns Resolves after the blob is stored.
   * @throws RangeError for an invalid size, {@link BlobLimitError} for a
   *   limit, or the stream's or S3's error.
   */
  async putStream(key: string, bytes: number, data: AsyncIterable<Buffer>): Promise<void> {
    assertBlobKey(key);
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new RangeError('Expected a non-negative integer blob size');
    }
    if (bytes > this.limits.maxObjectBytes) {
      throw new BlobLimitError('Blob object byte limit exceeded');
    }
    const sessionId = blobKeySession(key) ?? null;
    const reservation = await this.reserve(key, sessionId, bytes);
    try {
      await this.upload(this.objectKey(key), exactSize(data, bytes));
    } catch (error) {
      await this.release(reservation).catch(() => undefined);
      throw error;
    }
    await this.db.transaction().execute(async (tx) => {
      await tx.deleteFrom('blob_reservations').where('id', '=', reservation).execute();
      await tx
        .insertInto('blob_objects')
        .values({ key, session_id: sessionId, bytes })
        .onConflict((conflict) =>
          conflict.column('key').doUpdateSet({
            session_id: sessionId,
            bytes,
            updated_at: sql<Date>`now()`,
          }),
        )
        .execute();
    });
  }

  /**
   * Reads a blob.
   *
   * @param key - Blob key.
   * @returns The content, or null when absent.
   * @throws Error for an invalid key or an S3 error other than "not found".
   */
  async get(key: string): Promise<Buffer | null> {
    const body = await this.body(key);
    if (body === null) return null;
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }

  /**
   * Opens a blob as a stream; destroying it ends the request.
   *
   * @param key - Blob key.
   * @returns The stream, or null when absent.
   * @throws Error for an invalid key or an S3 error other than "not found".
   */
  open(key: string): Promise<Readable | null> {
    return this.body(key);
  }

  /**
   * Deletes every blob under a prefix, and the prefix itself when it is a
   * blob (the former attachment layout).
   *
   * @param prefix - Key prefix ending at a segment boundary.
   * @returns Resolves after the objects and their rows are gone.
   * @throws Error for an invalid prefix or an S3 error; nothing is
   *   uncounted until S3 deleted it.
   */
  async deletePrefix(prefix: string): Promise<void> {
    assertBlobKey(prefix);
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: `${this.objectKey(prefix)}/`,
          MaxKeys: DELETE_BATCH,
          ...(token === undefined ? {} : { ContinuationToken: token }),
        }),
      );
      const keys = (page.Contents ?? []).flatMap((object) =>
        object.Key === undefined ? [] : [{ Key: object.Key }],
      );
      if (keys.length > 0) {
        const deleted = await this.client.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: { Objects: keys, Quiet: true },
          }),
        );
        const failed = deleted.Errors ?? [];
        if (failed.length > 0) {
          throw new Error(
            `S3 refused to delete ${failed.length.toString()} objects: ${failed[0]?.Code ?? 'error'}`,
          );
        }
      }
      token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
    } while (token !== undefined);
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: this.objectKey(prefix) }),
    );
    await this.db
      .deleteFrom('blob_objects')
      .where((eb) =>
        eb.or([
          eb('key', '=', prefix),
          eb(sql<boolean>`starts_with(key, ${`${prefix}/`})`, '=', true),
        ]),
      )
      .execute();
  }

  /** Closes the client's connections, and its own pool, when the server stops. */
  async onModuleDestroy(): Promise<void> {
    this.client.destroy();
    if (this.ownsDatabase) await this.db.destroy();
  }

  /**
   * Sends a verified stream, visible only once all of it was read: one
   * `PutObject` when it fits in a part, else a multipart upload completed at
   * the end and aborted on any error.
   *
   * @param objectKey - Object key, prefix included.
   * @param data - The stream; its iteration throws when it is not valid.
   * @returns When the object is stored.
   * @throws The stream's error or S3's; nothing is stored then.
   */
  private async upload(objectKey: string, data: AsyncIterable<Buffer>): Promise<void> {
    const multipart: Multipart = { key: objectKey, id: null, parts: [] };
    let pending: Buffer[] = [];
    let buffered = 0;
    try {
      for await (const chunk of data) {
        pending.push(chunk);
        buffered += chunk.length;
        while (buffered >= PART_BYTES) {
          const all = Buffer.concat(pending);
          pending = all.length > PART_BYTES ? [all.subarray(PART_BYTES)] : [];
          buffered = all.length - PART_BYTES;
          await this.sendPart(multipart, all.subarray(0, PART_BYTES));
        }
      }
      const last = Buffer.concat(pending);
      if (multipart.id === null) {
        await this.client.send(
          new PutObjectCommand({
            Bucket: this.bucket,
            Key: objectKey,
            Body: last,
            ContentLength: last.length,
            ContentType: CONTENT_TYPE,
          }),
        );
        return;
      }
      if (last.length > 0) await this.sendPart(multipart, last);
      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: objectKey,
          UploadId: multipart.id,
          MultipartUpload: { Parts: multipart.parts },
        }),
      );
    } catch (error) {
      if (multipart.id !== null) {
        await this.client
          .send(
            new AbortMultipartUploadCommand({
              Bucket: this.bucket,
              Key: objectKey,
              UploadId: multipart.id,
            }),
          )
          .catch(() => undefined);
      }
      throw error;
    }
  }

  /**
   * Sends the next part of a multipart upload, starting the upload first.
   *
   * @param multipart - The upload; its id and parts are updated.
   * @param body - The part's bytes.
   * @returns When S3 stored the part.
   */
  private async sendPart(multipart: Multipart, body: Buffer): Promise<void> {
    if (multipart.id === null) {
      const created = await this.client.send(
        new CreateMultipartUploadCommand({
          Bucket: this.bucket,
          Key: multipart.key,
          ContentType: CONTENT_TYPE,
        }),
      );
      if (created.UploadId === undefined) throw new Error('S3 did not start a multipart upload');
      multipart.id = created.UploadId;
    }
    const partNumber = multipart.parts.length + 1;
    const sent = await this.client.send(
      new UploadPartCommand({
        Bucket: this.bucket,
        Key: multipart.key,
        UploadId: multipart.id,
        PartNumber: partNumber,
        Body: body,
        ContentLength: body.length,
      }),
    );
    multipart.parts.push({ ETag: sent.ETag, PartNumber: partNumber });
  }

  /**
   * Reserves the bytes of a write, after checking the limits with everything
   * stored and reserved on every server.
   *
   * @param key - Blob key.
   * @param sessionId - Its session namespace, or null.
   * @param bytes - Declared size.
   * @returns The reservation's id.
   * @throws BlobLimitError when the session's or the store's limit would be exceeded.
   */
  private reserve(key: string, sessionId: string | null, bytes: number): Promise<string> {
    return this.db.transaction().execute(async (tx) => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${USAGE_LOCK}, 0))`.execute(tx);
      await tx
        .deleteFrom('blob_reservations')
        .where('expires_at', '<=', sql<Date>`now()`)
        .execute();
      const used = await usedBytes(tx, sessionId);
      const limits = this.quotas === undefined ? this.limits : await this.quotas(tx);
      if (sessionId !== null && used.session + bytes > limits.maxSessionBytes) {
        throw new BlobLimitError('Session blob byte limit exceeded');
      }
      if (used.store + bytes > limits.maxStoreBytes) {
        throw new BlobLimitError('Blob store byte limit exceeded');
      }
      const id = randomUUID();
      await tx
        .insertInto('blob_reservations')
        .values({
          id,
          key,
          session_id: sessionId,
          bytes,
          expires_at: sql<Date>`now() + ${RESERVATION_TTL}::interval`,
        })
        .execute();
      return id;
    });
  }

  /**
   * Gives back the bytes of a write that stored nothing.
   *
   * @param reservation - Its id.
   */
  private async release(reservation: string): Promise<void> {
    await this.db.deleteFrom('blob_reservations').where('id', '=', reservation).execute();
  }

  /**
   * Starts reading an object.
   *
   * @param key - Blob key.
   * @returns Its body, or null when the object does not exist.
   */
  private async body(key: string): Promise<Readable | null> {
    assertBlobKey(key);
    try {
      const object = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: this.objectKey(key) }),
      );
      return (object.Body as Readable | undefined) ?? Readable.from([]);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  /**
   * The object key of a blob key.
   *
   * @param key - A validated blob key.
   * @returns The key with the configured prefix.
   */
  private objectKey(key: string): string {
    return `${this.prefix}${key}`;
  }
}

/**
 * Sums the bytes stored and reserved, for the store and for one session, in
 * one statement: one snapshot, so a write that moves its bytes from its
 * reservation to its object meanwhile is counted once, never missed.
 *
 * @param db - The transaction holding the usage lock.
 * @param sessionId - The session, or null for none.
 * @returns The bytes of the store and of the session.
 */
async function usedBytes(
  db: DbOrTx,
  sessionId: string | null,
): Promise<{ store: number; session: number }> {
  const { rows } = await sql<{ store: string; session: string }>`
    select
      ((select coalesce(sum(bytes), 0) from blob_objects)
        + (select coalesce(sum(bytes), 0) from blob_reservations))::text as store,
      ((select coalesce(sum(bytes), 0) from blob_objects where session_id = ${sessionId})
        + (select coalesce(sum(bytes), 0) from blob_reservations where session_id = ${sessionId}))::text
        as session
  `.execute(db);
  const row = rows[0];
  return { store: Number(row?.store ?? 0), session: Number(row?.session ?? 0) };
}

/**
 * Tells whether S3 answered that an object does not exist.
 *
 * @param error - What the client threw.
 * @returns True for `NoSuchKey` or a 404.
 */
function isNotFound(error: unknown): boolean {
  const named = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return (
    named.name === 'NoSuchKey' ||
    named.name === 'NotFound' ||
    named.$metadata?.httpStatusCode === 404
  );
}

/**
 * A short description of an S3 error, without request details.
 *
 * @param error - What the client threw.
 * @returns Its name and message.
 */
function errorText(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  return error.message === '' ? error.name : `${error.name}: ${error.message}`;
}
