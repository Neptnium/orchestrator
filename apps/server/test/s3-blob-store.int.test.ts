// The S3 blob store against a real MinIO and Postgres. Two stores on one
// database stand for two servers: the byte limits hold across them.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  CreateBucketCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  type KyselyPlugin,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type QueryId,
  type QueryResult,
  type RootOperationNode,
  sql,
  type UnknownRow,
} from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { KEPT_LOCAL_BLOB_STORE_WARNING } from '../src/blob/blob-store-choice.js';
import { type BlobLimits, LocalDiskBlobStore } from '../src/blob/local-disk-blob-store.js';
import type { BlobStore } from '../src/blob/blob-store.js';
import { createBlobStore } from '../src/blob/create-blob-store.js';
import { S3BlobStore } from '../src/blob/s3-blob-store.js';
import { JsonLogger } from '../src/common/logger.js';
import type { AppConfig, S3BlobConfig } from '../src/config/config.js';
import { createDatabase, type Db, migrateToLatest } from '../src/db/database.js';
import { MINIO_PASSWORD, MINIO_USER, startMinio, type TestContainer } from './containers.js';
import { createTestDatabase, testConfig } from './harness.js';

let minio: TestContainer;
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
let s3: S3Client;
const stores: S3BlobStore[] = [];

const LIMITS: BlobLimits = { maxObjectBytes: 8, maxSessionBytes: 10, maxStoreBytes: 16 };

function settings(bucket: string, prefix = ''): S3BlobConfig {
  return {
    bucket,
    region: 'us-east-1',
    endpoint: `http://127.0.0.1:${String(minio.port)}`,
    accessKeyId: MINIO_USER,
    secretAccessKey: MINIO_PASSWORD,
    forcePathStyle: true,
    prefix,
  };
}

async function bucket(): Promise<string> {
  const name = `orch-${randomUUID().slice(0, 8)}`;
  await s3.send(new CreateBucketCommand({ Bucket: name }));
  return name;
}

async function store(name: string, limits: BlobLimits = LIMITS, prefix = ''): Promise<S3BlobStore> {
  const created = new S3BlobStore(settings(name, prefix), db, limits);
  stores.push(created);
  await created.start();
  return created;
}

/**
 * Pauses a query that sums stored bytes alone, after it ran, while the test
 * does something else: the window between two separate reads.
 */
class PauseAfterStoredSum implements KyselyPlugin {
  meanwhile: (() => Promise<void>) | null = null;
  private readonly targets = new Set<QueryId>();

  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    const text = JSON.stringify(args.node);
    if (
      args.node.kind === 'SelectQueryNode' &&
      text.includes('"blob_objects"') &&
      !text.includes('"blob_reservations"')
    ) {
      this.targets.add(args.queryId);
    }
    return args.node;
  }

  async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    const meanwhile = this.meanwhile;
    if (this.targets.delete(args.queryId) && meanwhile !== null) {
      this.meanwhile = null;
      await meanwhile();
    }
    return args.result;
  }
}

async function objectKeys(name: string): Promise<string[]> {
  const page = await s3.send(new ListObjectsV2Command({ Bucket: name }));
  return (page.Contents ?? []).flatMap((object) => (object.Key === undefined ? [] : [object.Key]));
}

beforeAll(async () => {
  minio = await startMinio();
  database = await createTestDatabase();
  db = createDatabase(database.url, 4, new JsonLogger('error'));
  await migrateToLatest(db);
  s3 = new S3Client({
    region: 'us-east-1',
    endpoint: `http://127.0.0.1:${String(minio.port)}`,
    forcePathStyle: true,
    credentials: { accessKeyId: MINIO_USER, secretAccessKey: MINIO_PASSWORD },
  });
});

beforeEach(async () => {
  // One database for every bucket of this file: each test starts with no usage.
  await db.deleteFrom('blob_objects').execute();
  await db.deleteFrom('blob_reservations').execute();
});

afterAll(async () => {
  for (const created of stores) await created.onModuleDestroy();
  s3.destroy();
  await db.destroy();
  await database.drop();
  minio.stop();
});

describe('S3BlobStore', () => {
  it('writes, reads, streams and deletes by prefix', async () => {
    const blobs = await store(await bucket(), {
      maxObjectBytes: 1024,
      maxSessionBytes: 4096,
      maxStoreBytes: 4096,
    });
    await blobs.put('sessions/s1/a.txt', Buffer.from('one'));
    await blobs.put('sessions/s1/b/c.txt', Buffer.from('two'));
    await blobs.put('attachments/u/legacy', Buffer.from('old layout'));
    expect((await blobs.get('sessions/s1/a.txt'))?.toString()).toBe('one');
    expect(await blobs.get('sessions/s1/missing')).toBeNull();
    expect(await blobs.open('sessions/s1/missing')).toBeNull();
    const stream = await blobs.open('sessions/s1/b/c.txt');
    const chunks: Buffer[] = [];
    for await (const chunk of stream ?? []) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe('two');

    await blobs.deletePrefix('sessions/s1');
    expect(await blobs.get('sessions/s1/a.txt')).toBeNull();
    expect(await blobs.get('sessions/s1/b/c.txt')).toBeNull();
    // A prefix that is itself a blob (attachments stored before their directory layout).
    await blobs.deletePrefix('attachments/u/legacy');
    expect(await blobs.get('attachments/u/legacy')).toBeNull();
    // Deleting nothing is not an error.
    await blobs.deletePrefix('sessions/none');
    const rows = await db.selectFrom('blob_objects').select('key').execute();
    expect(rows.map(({ key }) => key)).not.toContain('sessions/s1/a.txt');
  });

  it('refuses invalid keys and sizes', async () => {
    const blobs = await store(await bucket());
    await expect(blobs.put('../escape', Buffer.from('x'))).rejects.toThrow(/Invalid blob key/);
    await expect(blobs.get('a//b')).rejects.toThrow(/Invalid blob key/);
    await expect(blobs.deletePrefix('a/../b')).rejects.toThrow(/Invalid blob key/);
    await expect(blobs.putStream('k', -1, (async function* () {})())).rejects.toThrow(RangeError);
    await expect(blobs.put('k', Buffer.alloc(9))).rejects.toThrow(/object byte limit/);
  });

  it('stores nothing, and gives the bytes back, for a stream longer or shorter than declared', async () => {
    const name = await bucket();
    const blobs = await store(name);
    async function* bytes(...parts: string[]): AsyncGenerator<Buffer> {
      for (const part of parts) {
        await sleep(0);
        yield Buffer.from(part);
      }
    }
    await expect(blobs.putStream('sessions/m/long', 2, bytes('ab', 'c'))).rejects.toThrow();
    await expect(blobs.putStream('sessions/m/short', 3, bytes('ab'))).rejects.toThrow();
    expect(await blobs.get('sessions/m/long')).toBeNull();
    expect(await blobs.get('sessions/m/short')).toBeNull();
    expect(await objectKeys(name)).toEqual([]);
    expect(await db.selectFrom('blob_reservations').selectAll().execute()).toEqual([]);
  });

  it('publishes a blob only once the caller verified its end, small or multipart', async () => {
    const name = await bucket();
    const large = 20 * 1024 ** 2;
    const blobs = await store(name, {
      maxObjectBytes: 32 * 1024 ** 2,
      maxSessionBytes: 64 * 1024 ** 2,
      maxStoreBytes: 64 * 1024 ** 2,
    });
    /** Yields `size` bytes in 1 MiB chunks, then fails like a SHA-256 mismatch when told to. */
    async function* checked(size: number, fail: boolean): AsyncGenerator<Buffer> {
      for (let sent = 0; sent < size; sent += 1024 ** 2) {
        await sleep(0);
        yield Buffer.alloc(Math.min(1024 ** 2, size - sent), sent / 1024 ** 2);
      }
      if (fail) throw new Error('SHA-256 mismatch');
    }
    await expect(blobs.putStream('sessions/v/small', 1000, checked(1000, true))).rejects.toThrow(
      'SHA-256 mismatch',
    );
    await expect(blobs.putStream('sessions/v/large', large, checked(large, true))).rejects.toThrow(
      'SHA-256 mismatch',
    );
    expect(await objectKeys(name)).toEqual([]);
    const uploads = await s3.send(new ListMultipartUploadsCommand({ Bucket: name }));
    expect(uploads.Uploads ?? []).toEqual([]);
    expect(await db.selectFrom('blob_reservations').selectAll().execute()).toEqual([]);

    await blobs.putStream('sessions/v/large', large, checked(large, false));
    const stored = await blobs.get('sessions/v/large');
    expect(stored?.length).toBe(large);
    expect(stored?.[0]).toBe(0);
    expect(stored?.[large - 1]).toBe(19);
    const row = await db
      .selectFrom('blob_objects')
      .select('bytes')
      .where('key', '=', 'sessions/v/large')
      .executeTakeFirstOrThrow();
    expect(Number(row.bytes)).toBe(large);
    // Exactly two parts, the last one empty: nothing more is sent.
    await blobs.putStream('sessions/v/even', 16 * 1024 ** 2, checked(16 * 1024 ** 2, false));
    expect((await blobs.get('sessions/v/even'))?.length).toBe(16 * 1024 ** 2);
  });

  it('holds the session and store limits across servers, writes in progress included', async () => {
    const name = await bucket();
    const a = await store(name);
    const b = await store(name);
    let start: () => void = () => undefined;
    let resume: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    async function* slow(): AsyncGenerator<Buffer> {
      yield Buffer.from('aaaa');
      start();
      await paused;
      yield Buffer.from('aaaa');
    }
    // Server A writes 8 bytes of session s1, slowly.
    const uploading = a.putStream('sessions/s1/slow', 8, slow());
    try {
      await started;
      // Server B sees them reserved: 3 more bytes would pass the session's 10.
      await expect(b.put('sessions/s1/more', Buffer.alloc(3))).rejects.toThrow(
        /Session blob byte limit/,
      );
      await b.put('sessions/s1/more', Buffer.alloc(2));
      await b.put('sessions/s2/x', Buffer.alloc(6));
      // 8 + 2 + 6 = 16: the store is full for everybody.
      await expect(a.put('sessions/s3/y', Buffer.alloc(1))).rejects.toThrow(
        /Blob store byte limit/,
      );
      resume();
      await uploading;
      expect((await b.get('sessions/s1/slow'))?.toString()).toBe('aaaaaaaa');
      // Published: counted once, as the key's row.
      await expect(b.put('sessions/s3/y', Buffer.alloc(1))).rejects.toThrow(
        /Blob store byte limit/,
      );
      // An overwrite reserves its bytes while the old object exists, as the
      // local store does: the session (8 + 2) has no room for one more byte.
      await expect(a.put('sessions/s1/slow', Buffer.alloc(1))).rejects.toThrow(
        /Session blob byte limit/,
      );
      // A deletion gives the bytes back, on every server.
      await b.deletePrefix('sessions/s1/more');
      await a.put('sessions/s1/slow', Buffer.alloc(1));
      // Then the old size no longer counts: 1 + 6 + 8 = 15.
      await b.put('sessions/s3/y', Buffer.alloc(8));
      await expect(a.put('sessions/s4/z', Buffer.alloc(2))).rejects.toThrow(
        /Blob store byte limit/,
      );
      await a.deletePrefix('sessions/s3');
      await b.put('sessions/s4/z', Buffer.alloc(8));
    } finally {
      resume();
      await uploading.catch(() => undefined);
    }
  });

  it('reads stored and reserved bytes in one snapshot', async () => {
    const name = await bucket();
    const limits = { maxObjectBytes: 8, maxSessionBytes: 64, maxStoreBytes: 15 };
    const writer = await store(name, limits);
    const pause = new PauseAfterStoredSum();
    const checker = new S3BlobStore(settings(name), db.withPlugin(pause), limits);
    stores.push(checker);
    let resume: () => void = () => undefined;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    async function* slow(): AsyncGenerator<Buffer> {
      await paused;
      yield Buffer.alloc(8);
    }
    // 8 bytes reserved by a write in progress on another server.
    const writing = writer.putStream('attachments/u/first', 8, slow());
    await sleep(200);
    // Between a read of the stored bytes and a read of the reserved ones, the
    // write finishes: its bytes move from one table to the other.
    pause.meanwhile = async () => {
      resume();
      await writing;
    };
    try {
      await expect(checker.put('attachments/u/second', Buffer.alloc(8))).rejects.toThrow(
        /Blob store byte limit/,
      );
    } finally {
      resume();
      await writing;
    }
  });

  it('never needs a second connection from a pool its caller holds', async () => {
    // The ingest writes a tool output's blob inside its own transaction.
    const name = await bucket();
    const config = testConfig(database.url, {
      ORCH_BLOB_STORE: 's3',
      ORCH_S3_BUCKET: name,
      ORCH_S3_ENDPOINT: `http://127.0.0.1:${String(minio.port)}`,
      ORCH_S3_ACCESS_KEY_ID: MINIO_USER,
      ORCH_S3_SECRET_ACCESS_KEY: MINIO_PASSWORD,
    });
    const pool = createDatabase(database.url, 2, new JsonLogger('error'));
    const blobs: BlobStore = await createBlobStore(config, new JsonLogger('error'));
    try {
      const writes = Promise.all(
        [0, 1].map((index) =>
          pool.transaction().execute(async (tx) => {
            await sql`select 1`.execute(tx);
            await blobs.put(`sessions/pool/${String(index)}`, Buffer.from('x'));
          }),
        ),
      );
      expect(await Promise.race([writes.then(() => 'written'), sleep(10_000, 'stalled')])).toBe(
        'written',
      );
    } finally {
      await (blobs as S3BlobStore).onModuleDestroy();
      await pool.destroy();
    }
  });

  it('keeps one object and one row when writes to a key race', async () => {
    const name = await bucket();
    const blobs = await store(name, {
      maxObjectBytes: 1024,
      maxSessionBytes: 1024 * 64,
      maxStoreBytes: 1024 * 64,
    });
    const values = Array.from({ length: 10 }, (_, i) => `value-${String(i)}`);
    await Promise.all(values.map((value) => blobs.put('sessions/r/out', Buffer.from(value))));
    expect(values).toContain((await blobs.get('sessions/r/out'))?.toString());
    const rows = await db
      .selectFrom('blob_objects')
      .select(['key', 'bytes'])
      .where('key', '=', 'sessions/r/out')
      .execute();
    expect(rows).toHaveLength(1);
    expect(await db.selectFrom('blob_reservations').selectAll().execute()).toEqual([]);
  });

  it('stops counting a reservation its server never released', async () => {
    const name = await bucket();
    const blobs = await store(name);
    await db
      .insertInto('blob_reservations')
      .values({
        id: randomUUID(),
        key: 'sessions/crashed/out',
        session_id: 'crashed',
        bytes: 16,
        expires_at: sql<Date>`now() - interval '1 second'`,
      })
      .execute();
    await blobs.put('sessions/live/out', Buffer.alloc(8));
    expect(await db.selectFrom('blob_reservations').select('key').execute()).toEqual([]);
  });

  it('stores under the configured key prefix', async () => {
    const name = await bucket();
    const blobs = await store(
      name,
      { maxObjectBytes: 64, maxSessionBytes: 64, maxStoreBytes: 1024 },
      'install-a/',
    );
    await blobs.put('sessions/p/out', Buffer.from('x'));
    expect(await objectKeys(name)).toEqual(['install-a/sessions/p/out']);
    await blobs.deletePrefix('sessions/p');
    expect(await objectKeys(name)).toEqual([]);
  });

  it('refuses to start without its bucket', async () => {
    const missing = new S3BlobStore(settings('orch-missing-bucket'), db, LIMITS);
    stores.push(missing);
    await expect(missing.start()).rejects.toThrow(/orch-missing-bucket is not reachable/);
    await sleep(0);
  });
});

describe('blob store choice without ORCH_BLOB_STORE', () => {
  /** S3 stores built in the case: each holds a pool on its own database. */
  const owned: S3BlobStore[] = [];
  /**
   * A configuration with a bucket and its own database, migrated or not, as
   * an installation before (or at) its first upgraded start.
   */
  async function installation(
    name: string,
    options: { migrated?: boolean; env?: Record<string, string> } = {},
  ) {
    const isolated = await createTestDatabase();
    if (options.migrated !== false) {
      const own = createDatabase(isolated.url, 1, new JsonLogger('error'));
      await migrateToLatest(own);
      await own.destroy();
    }
    const config = testConfig(isolated.url, {
      ORCH_S3_BUCKET: name,
      ORCH_S3_ENDPOINT: `http://127.0.0.1:${String(minio.port)}`,
      ORCH_S3_ACCESS_KEY_ID: MINIO_USER,
      ORCH_S3_SECRET_ACCESS_KEY: MINIO_PASSWORD,
      ...options.env,
    });
    return {
      config,
      cleanup: async () => {
        for (const built of owned.splice(0)) await built.onModuleDestroy();
        await rm(config.blob.dir, { recursive: true, force: true });
        await isolated.drop();
      },
    };
  }

  /** Builds the store, records its warnings and closes an S3 store at the end. */
  async function build(config: AppConfig) {
    const logger = new JsonLogger('error');
    const warnings: string[] = [];
    logger.warn = (message: unknown) => {
      warnings.push(String(message));
    };
    const built = await createBlobStore(config, logger);
    if (built instanceof S3BlobStore) owned.push(built);
    return { built, warnings };
  }

  it('keeps an upgraded installation that holds local blobs on the local store, readable', async () => {
    const { config, cleanup } = await installation(`orch-unused-${randomUUID().slice(0, 8)}`);
    try {
      await new LocalDiskBlobStore(config.blob.dir, config.blob).put(
        'sessions/s1/output',
        Buffer.from('before the upgrade'),
      );
      for (let start = 0; start < 2; start++) {
        const { built, warnings } = await build(config);
        expect(built).toBeInstanceOf(LocalDiskBlobStore);
        expect((await built.get('sessions/s1/output'))?.toString()).toBe('before the upgrade');
        expect(warnings).toEqual([KEPT_LOCAL_BLOB_STORE_WARNING]);
        await built.put(`sessions/s1/after-${String(start)}`, Buffer.from('x'));
      }
    } finally {
      await cleanup();
    }
  });

  it('uses S3 on a fresh installation with a bucket, before its first migration too', async () => {
    for (const migrated of [true, false]) {
      const { config, cleanup } = await installation(await bucket(), { migrated });
      try {
        const { built, warnings } = await build(config);
        expect(built).toBeInstanceOf(S3BlobStore);
        expect(warnings).toEqual([]);
      } finally {
        await cleanup();
      }
    }
  });

  it('stays on S3 once S3 holds objects, even with leftover local files', async () => {
    const name = await bucket();
    const { config, cleanup } = await installation(name);
    try {
      const first = (await build(config)).built;
      await first.put('sessions/s1/output', Buffer.from('in s3'));
      await new LocalDiskBlobStore(config.blob.dir, config.blob).put(
        'sessions/old/output',
        Buffer.from('left over'),
      );
      const { built, warnings } = await build(config);
      expect(built).toBeInstanceOf(S3BlobStore);
      expect((await built.get('sessions/s1/output'))?.toString()).toBe('in s3');
      expect(warnings).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  it('lets an explicit ORCH_BLOB_STORE decide whatever the stores hold', async () => {
    const name = await bucket();
    const { config, cleanup } = await installation(name, { env: { ORCH_BLOB_STORE: 's3' } });
    try {
      await new LocalDiskBlobStore(config.blob.dir, config.blob).put(
        'sessions/s1/output',
        Buffer.from('local'),
      );
      expect((await build(config)).built).toBeInstanceOf(S3BlobStore);
      const local = { ...config, blob: { ...config.blob, store: 'local' as const, s3: null } };
      expect((await build(local)).built).toBeInstanceOf(LocalDiskBlobStore);
    } finally {
      await cleanup();
    }
  });
});
