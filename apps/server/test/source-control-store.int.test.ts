// The generic source control store on real Postgres: sealed secrets (with
// their re-seal at start), and the single-use states of connection flows.
import { randomBytes, randomUUID } from 'node:crypto';
import { MAX_PENDING_SOURCE_CONTROL_STATES } from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { secrets } from '../src/common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../src/config/config.js';
import { DATABASE, type Db } from '../src/db/database.js';
import type { RunningServer } from '../src/server.js';
import { SourceControlSecrets } from '../src/source-control/source-control-secrets.js';
import {
  consumeSourceControlState,
  createSourceControlState,
  deleteSourceControlStates,
  SourceControlStateLimitError,
} from '../src/source-control/source-control-states.js';
import { createTestDatabase, startTestServer, StubSandboxProvider, testConfig } from './harness.js';

const KEY1 = randomBytes(32).toString('base64');
const KEY2 = randomBytes(32).toString('base64');

let database: { url: string; drop: () => Promise<void> };
let server: RunningServer;
let db: Db;
let adminId: string;

/** Inserts a bare connection row, for the secrets' foreign key. */
async function insertConnection(id = randomUUID()): Promise<string> {
  await db
    .insertInto('source_control_connections')
    .values({
      id,
      provider: 'github',
      vcs: 'git',
      base_url: 'https://github.com',
      display_name: 'test',
      status: 'action_required',
      status_reason: 'install_required',
      details: JSON.stringify({ appId: '1' }),
      capabilities: JSON.stringify([]),
      limitations: JSON.stringify([]),
      reach: JSON.stringify([]),
    })
    .execute();
  return id;
}

beforeAll(async () => {
  database = await createTestDatabase();
  server = await startTestServer(
    testConfig(database.url, { ORCH_ENVIRONMENT_KEY: KEY1 }),
    new StubSandboxProvider(),
  );
  db = server.app.get<Db>(DATABASE);
  adminId = (await db.selectFrom('users').select('id').executeTakeFirstOrThrow()).id;
});

afterAll(async () => {
  await server.close();
  await database.drop();
});

describe('source control secrets', () => {
  it('stores secrets sealed, opens them, and re-seals them with a new key at start', async () => {
    const store = server.app.get(SourceControlSecrets);
    const id = await insertConnection();
    const value = `-----BEGIN RSA PRIVATE KEY-----\nline-${randomUUID()}\n-----END RSA PRIVATE KEY-----\n`;
    await store.put(db, id, 'private_key', value);
    const row = await db
      .selectFrom('source_control_secrets')
      .selectAll()
      .where('connection_id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row.sealed.includes(Buffer.from('line-'))).toBe(false);
    expect(await store.get(db, id, 'private_key')).toBe(value);
    expect(await store.get(db, id, 'webhook_secret')).toBeNull();
    // Registered line by line.
    expect(secrets.redact(value.split('\n')[1] ?? '')).toBe('[redacted]');

    const before = row.key_id;
    await server.close();
    server = await startTestServer(
      testConfig(database.url, {
        ORCH_ENVIRONMENT_KEY: KEY2,
        ORCH_ENVIRONMENT_PREVIOUS_KEYS: KEY1,
      }),
      new StubSandboxProvider(),
    );
    db = server.app.get<Db>(DATABASE);
    const after = await db
      .selectFrom('source_control_secrets')
      .select('key_id')
      .where('connection_id', '=', id)
      .executeTakeFirstOrThrow();
    expect(after.key_id).not.toBe(before);
    expect(await server.app.get(SourceControlSecrets).get(db, id, 'private_key')).toBe(value);

    await server.app.get(SourceControlSecrets).remove(db, id);
    expect(await server.app.get(SourceControlSecrets).get(db, id, 'private_key')).toBeNull();
  });

  it('refuses to store a secret without a key', async () => {
    const other = await createTestDatabase();
    const keyless = await startTestServer(testConfig(other.url), new StubSandboxProvider());
    try {
      const store = keyless.app.get(SourceControlSecrets);
      expect(store.available).toBe(false);
      const keylessDb = keyless.app.get<Db>(DATABASE);
      await expect(store.put(keylessDb, randomUUID(), 'x', 'a-secret-value')).rejects.toThrow(
        'ORCH_ENVIRONMENT_KEY',
      );
    } finally {
      await keyless.close();
      await other.drop();
    }
  });
});

describe('source control states', () => {
  const keys = () => server.app.get<AppConfig>(APP_CONFIG).environmentKeys;
  const start = (connectionId: string, verifier?: string) =>
    db.transaction().execute((tx) =>
      createSourceControlState(tx, keys(), {
        userId: adminId,
        provider: 'gitlab',
        connectionId,
        baseUrl: 'https://gitlab.com',
        organization: null,
        ttlMs: 60_000,
        ...(verifier === undefined ? {} : { verifier }),
      }),
    );
  const consume = (
    state: string | undefined,
    userId: string | null = adminId,
    provider = 'gitlab',
  ) =>
    db
      .transaction()
      .execute((tx) => consumeSourceControlState(tx, keys(), { state, provider, userId }));

  it('stores only the hash, and is consumed once, by the admin who started it', async () => {
    const connectionId = randomUUID();
    const verifier = `verifier-${randomUUID()}`;
    const { state, expiresAt } = await start(connectionId, verifier);
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
    const stored = await db
      .selectFrom('source_control_states')
      .selectAll()
      .where('connection_id', '=', connectionId)
      .executeTakeFirstOrThrow();
    expect(stored.state_hash.toString('base64url')).not.toBe(state);
    expect(stored.verifier_sealed?.includes(Buffer.from(verifier))).toBe(false);

    expect(await consume(state, null)).toEqual({ kind: 'admin_required', connectionId });
    expect(await consume(state, randomUUID())).toEqual({ kind: 'admin_required', connectionId });
    expect(await consume(state, adminId, 'github')).toEqual({ kind: 'state_invalid' });
    expect(await consume(state)).toEqual({
      kind: 'ok',
      state: {
        userId: adminId,
        provider: 'gitlab',
        connectionId,
        baseUrl: 'https://gitlab.com',
        organization: null,
        verifier,
      },
    });
    expect(await consume(state)).toEqual({ kind: 'state_used', connectionId });
  });

  it('tells a state it never issued, a malformed one and an expired one apart', async () => {
    expect(await consume(undefined)).toEqual({ kind: 'state_invalid' });
    expect(await consume('not a state')).toEqual({ kind: 'state_invalid' });
    expect(await consume(randomBytes(32).toString('base64url'))).toEqual({
      kind: 'state_invalid',
    });
    const connectionId = randomUUID();
    const { state } = await start(connectionId);
    await sql`update source_control_states set expires_at = now() - interval '1 second' where connection_id = ${connectionId}`.execute(
      db,
    );
    expect(await consume(state)).toEqual({ kind: 'state_expired', connectionId });
  });

  it('limits the flows an admin may have started, and frees them with the connection', async () => {
    await db.deleteFrom('source_control_states').execute();
    const connectionId = randomUUID();
    for (let index = 0; index < MAX_PENDING_SOURCE_CONTROL_STATES; index += 1) {
      await start(connectionId);
    }
    await expect(start(randomUUID())).rejects.toBeInstanceOf(SourceControlStateLimitError);
    await deleteSourceControlStates(db, connectionId);
    expect((await start(randomUUID())).state).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
