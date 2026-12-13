// Revocation of GitLab sandbox tokens on real Postgres against the fake
// GitLab: scheduled at the announced expiry in the issuance's transaction,
// at once when the session ends or the connection goes, settled only when
// GitLab confirms the token unusable, and one rotation of a session at a time.
import { randomBytes, randomUUID } from 'node:crypto';
import type { SessionDetail } from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { EVENT_BUS, type EventBus } from '../src/bus/event-bus.js';
import type { Tx } from '../src/db/database.js';
import { settleIssuance } from '../src/git-credentials/git-credentials.service.js';
import type { ProviderTokenRef, RepositoryCredential } from '../src/git-host/git-host-provider.js';
import {
  GitLabTokenRevocations,
  SANDBOX_TOKEN_LOCK_HOLDERS,
} from '../src/gitlab/gitlab-token-revocations.service.js';
import { ACCESS, FakeGitLab, type FakeGitLabUser, type FakeProject } from './fake-gitlab.js';
import { type ConnectedGitLab, connectGitLab } from './gitlab-harness.js';
import { waitFor } from './harness.js';
import {
  createSession,
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

const KEY = randomBytes(32).toString('base64');
const repo = { owner: 'acme', name: 'widgets' };

let test: SettingsTestServer;
let fake: FakeGitLab;
let user: FakeGitLabUser;
let project: FakeProject;
let connected: ConnectedGitLab;
let session: SessionDetail;
let revocations: GitLabTokenRevocations;

beforeAll(async () => {
  test = await startSettingsServer({ ORCH_ENVIRONMENT_KEY: KEY });
  revocations = test.server.app.get(GitLabTokenRevocations);
});

afterAll(async () => {
  await stopSettingsServer(test);
});

afterEach(async () => {
  await fake.close();
  await test.db.deleteFrom('git_credential_issuances').execute();
  await test.db.deleteFrom('source_control_states').execute();
  await test.db.deleteFrom('source_control_connections').execute();
});

async function setUp(options: { pushThroughExternalBots?: boolean; admin?: boolean } = {}) {
  fake = await FakeGitLab.start();
  user = fake.addUser({ username: 'svc', isAdmin: options.admin ?? false });
  project = fake.addProject({ path: 'acme/widgets', members: [[user, ACCESS.maintainer]] });
  connected = await connectGitLab(test, fake, user, options);
  session = await createSession(test.api);
}

/** Writes a request's issuance row, as the credential route does before it asks GitLab. */
async function pending(
  operation: 'fetch' | 'push' = 'push',
  connectionId?: string,
): Promise<string> {
  const id = randomUUID();
  const owner = await test.db
    .selectFrom('sessions')
    .select('owner_id')
    .where('id', '=', session.id)
    .executeTakeFirstOrThrow();
  await test.db
    .insertInto('git_credential_issuances')
    .values({
      id,
      request_id: randomUUID(),
      session_id: session.id,
      sandbox_id: session.sandboxId ?? randomUUID(),
      owner_id: owner.owner_id,
      project_id: null,
      git_host: 'gitlab',
      repository: 'acme/widgets',
      operation,
      access: operation === 'push' ? 'write' : 'read',
      fresh: false,
      error_code: null,
      token_expires_at: null,
      connection_id: connectionId ?? connected.connection.id,
      completed_at: null,
    })
    .execute();
  return id;
}

/** Marks a request issued and records its credential, as the route's settlement does. */
async function settleIssued(id: string, credential: RepositoryCredential): Promise<void> {
  await test.db.transaction().execute(async (tx) => {
    await tx
      .updateTable('git_credential_issuances')
      .set({ outcome: 'issued', token_expires_at: credential.expiresAt, completed_at: new Date() })
      .where('id', '=', id)
      .execute();
    await revocations.recordIssued(tx, { issuanceId: id, credential });
  });
}

/** Records an issued credential as the credential route does: a request row, then its settlement. */
async function record(credential: RepositoryCredential): Promise<string> {
  const id = await pending(credential.permissions.contents === 'write' ? 'push' : 'fetch');
  await settleIssued(id, credential);
  return id;
}

async function issuance(id: string) {
  return test.db
    .selectFrom('git_credential_issuances')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
}

async function settled(id: string): Promise<void> {
  await waitFor(
    async () => ((await issuance(id)).revocation_settled_at !== null ? true : undefined),
    'the revocation to settle',
  );
}

describe('revoking GitLab sandbox tokens', () => {
  it('schedules the revocation at the announced expiry and records the id, never the value', async () => {
    await setUp();
    const credential = await connected.provider.issueRepositoryCredential({
      repository: repo,
      permissions: { contents: 'read' },
    });
    const id = await record(credential);
    const row = await issuance(id);
    expect(row).toMatchObject({
      provider_token_kind: 'deploy_token',
      provider_project_id: String(project.id),
      provider_token_id: credential.providerToken?.tokenId,
      revocation_settled_at: null,
    });
    expect(JSON.stringify(row)).not.toContain(credential.token);
    const { rows } = await sql<{ start_after: Date }>`
      select start_after from pgboss.job
      where name = 'sandbox_token.revoke' and data->>'issuanceId' = ${id}
    `.execute(test.db);
    expect(rows).toHaveLength(1);
    expect(
      Math.abs((rows[0]?.start_after.getTime() ?? 0) - credential.expiresAt.getTime()),
    ).toBeLessThan(2000);
  });

  it('revokes at once when the connection goes, and settles on GitLab confirmation', async () => {
    await setUp();
    const credential = await connected.provider.issueRepositoryCredential({
      repository: repo,
      permissions: { contents: 'read' },
    });
    const id = await record(credential);
    expect(fake.tokenWorks(credential.token)).toBe(true);
    await revocations.revokeOutstanding(test.db, { connectionId: connected.connection.id });
    await settled(id);
    expect(fake.tokenWorks(credential.token)).toBe(false);
  });

  it('revokes every token of a session when it ends', async () => {
    await setUp();
    const credential = await connected.provider.issueRepositoryCredential({
      repository: repo,
      permissions: { contents: 'read' },
    });
    const id = await record(credential);
    // A signal for a live session changes nothing.
    test.server.app.get<EventBus>(EVENT_BUS).publish('session.changed', { sessionId: session.id });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect((await issuance(id)).revocation_settled_at).toBeNull();
    await test.db
      .updateTable('sessions')
      .set({ status: 'stopped', ended_at: new Date() })
      .where('id', '=', session.id)
      .execute();
    test.server.app.get<EventBus>(EVENT_BUS).publish('session.changed', { sessionId: session.id });
    await settled(id);
    expect(fake.tokenWorks(credential.token)).toBe(false);
  });

  it('keeps a revocation pending when GitLab cannot confirm the token is gone', async () => {
    await setUp();
    const credential = await connected.provider.issueRepositoryCredential({
      repository: repo,
      permissions: { contents: 'read' },
    });
    const id = await record(credential);
    // The connection's user lost the project: GitLab answers 404 to the
    // revocation and to the project, and the token still works.
    project.members.delete(user.id);
    await revocations.revokeOutstanding(test.db, { connectionId: connected.connection.id });
    await waitFor(
      () =>
        fake.requestsTo('DELETE', /\/deploy_tokens\/\d+$/).length > 0 &&
        fake.requestsTo('GET', new RegExp(`/projects/${String(project.id)}$`)).length > 0
          ? true
          : undefined,
      'the revocation and its lookup',
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await issuance(id)).revocation_settled_at).toBeNull();
    expect(fake.tokenWorks(credential.token)).toBe(true);
  });

  it('settles a token past its GitLab expiry without asking GitLab', async () => {
    await setUp();
    const credential = await connected.provider.issueRepositoryCredential({
      repository: repo,
      permissions: { contents: 'read' },
    });
    const id = await record(credential);
    await test.db
      .updateTable('git_credential_issuances')
      .set({ provider_expires_at: new Date(Date.now() - 1000) })
      .where('id', '=', id)
      .execute();
    const deletes = fake.requestsTo('DELETE', /./).length;
    await revocations.revokeOutstanding(test.db, { connectionId: connected.connection.id });
    await settled(id);
    expect(fake.requestsTo('DELETE', /./).length).toBe(deletes);
  });

  /** A credential without a provider token, for issuances that only test the bound. */
  const plain = (): RepositoryCredential => ({
    username: 'x',
    token: 'not-a-token',
    expiresAt: new Date(Date.now() + 60_000),
    repository: repo,
    permissions: { contents: 'write' },
  });

  it('never exhausts the connection pool when many sessions issue at once', async () => {
    await setUp();
    // More issuances of distinct sessions than the pool (10) has connections,
    // each needing a connection of its own meanwhile, as an OAuth grant read
    // or refresh does.
    const issued = Promise.all(
      Array.from({ length: 14 }, () =>
        revocations.issueExclusive(
          {
            sessionId: randomUUID(),
            connectionId: connected.connection.id,
            issuanceId: randomUUID(),
          },
          async () => {
            await new Promise((resolve) => setTimeout(resolve, 50));
            await test.db.selectFrom('users').select('id').execute();
            return { credential: plain() };
          },
        ),
      ),
    );
    const outcome = await Promise.race([
      issued.then(() => 'done'),
      new Promise((resolve) => {
        setTimeout(() => {
          resolve('stuck');
        }, 10_000);
      }),
    ]);
    expect(outcome).toBe('done');
  });

  it('gives up waiting for a slot at the deadline, and lets the holders finish', async () => {
    await setUp();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const scope = () => ({
      sessionId: randomUUID(),
      connectionId: connected.connection.id,
      issuanceId: randomUUID(),
    });
    const holders = Array.from({ length: SANDBOX_TOKEN_LOCK_HOLDERS }, () =>
      revocations.issueExclusive(scope(), async () => {
        await held;
        return { credential: plain() };
      }),
    );
    await expect(
      revocations.issueExclusive({ ...scope(), deadline: Date.now() + 200 }, () =>
        Promise.resolve({ credential: plain() }),
      ),
    ).rejects.toMatchObject({ kind: 'timeout' });
    release();
    await Promise.all(holders);
    // A slot is free again.
    const again = await revocations.issueExclusive(scope(), () =>
      Promise.resolve({ credential: plain(), ok: true }),
    );
    expect(again.ok).toBe(true);
  });

  it("gives up waiting for the session's lock at the deadline, and frees its slot", async () => {
    await setUp();
    const sessionId = randomUUID();
    // A revocation of the session holds its lock while GitLab answers slowly.
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = (): void => undefined;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = test.db.transaction().execute(async (tx) => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${`orch.sandbox_tokens.${sessionId}`}, 0))`.execute(
        tx,
      );
      locked();
      await held;
    });
    await lockTaken;
    const started = Date.now();
    await expect(
      revocations.issueExclusive(
        {
          sessionId,
          connectionId: connected.connection.id,
          issuanceId: randomUUID(),
          deadline: Date.now() + 300,
        },
        () => Promise.resolve({ credential: plain() }),
      ),
    ).rejects.toMatchObject({ kind: 'timeout' });
    expect(Date.now() - started).toBeLessThan(3000);
    release();
    await holder;
    // Its slot was given back, and the lock is free again.
    const again = await revocations.issueExclusive(
      { sessionId, connectionId: connected.connection.id, issuanceId: randomUUID() },
      () => Promise.resolve({ credential: plain(), ok: true }),
    );
    expect(again.ok).toBe(true);
  });

  /** Holds a session's token lock in another transaction, as a rotation in flight does. */
  function holdSessionLock(sessionId: string, beforeRelease?: (tx: Tx) => Promise<void>) {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = (): void => undefined;
    const taken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const done = test.db.transaction().execute(async (tx) => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${`orch.sandbox_tokens.${sessionId}`}, 0))`.execute(
        tx,
      );
      locked();
      await held;
      await beforeRelease?.(tx);
    });
    return { taken, release, done };
  }

  async function issuedPush(): Promise<{ id: string; credential: RepositoryCredential }> {
    const id = await pending('push');
    const { credential } = await revocations.issueExclusive(
      { sessionId: session.id, connectionId: connected.connection.id, issuanceId: id },
      async () => ({
        credential: await connected.provider.issueRepositoryCredential({
          repository: repo,
          permissions: { contents: 'write' },
        }),
      }),
    );
    return { id, credential };
  }

  it('settles a push credential only after a rotation in flight has recorded itself', async () => {
    await setUp({ pushThroughExternalBots: true, admin: true });
    const { id, credential } = await issuedPush();
    // A newer request is rotating this token at GitLab: it holds the
    // session's lock, and settles this row when its bookkeeping commits.
    const rotation = holdSessionLock(session.id, async (tx) => {
      await tx
        .updateTable('git_credential_issuances')
        .set({ revocation_settled_at: new Date() })
        .where('id', '=', id)
        .execute();
    });
    await rotation.taken;
    let decided: string | null = null;
    const settling = settleIssuance(test.db, revocations, id, {
      outcome: 'issued',
      expiresAt: credential.expiresAt.toISOString(),
      connectionId: connected.connection.id,
      sessionId: session.id,
      access: 'write',
      credential,
    }).then((value) => {
      decided = value;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(decided).toBeNull();
    rotation.release();
    await rotation.done;
    expect(await settling).toBe('superseded');
  });

  it('withholds and revokes a push credential when the session lock stays taken', async () => {
    await setUp({ pushThroughExternalBots: true, admin: true });
    const { id, credential } = await issuedPush();
    const busy = holdSessionLock(session.id);
    await busy.taken;
    const decided = await settleIssuance(test.db, revocations, id, {
      outcome: 'issued',
      expiresAt: credential.expiresAt.toISOString(),
      connectionId: connected.connection.id,
      sessionId: session.id,
      access: 'write',
      credential,
    });
    expect(decided).toBe('busy');
    expect(await issuance(id)).toMatchObject({ outcome: 'failed', error_code: 'host_unavailable' });
    busy.release();
    await busy.done;
    await settled(id);
    expect(fake.tokenWorks(credential.token)).toBe(false);
  });

  it('records each rotation before the next one starts, even when settlement comes later', async () => {
    await setUp({ pushThroughExternalBots: true, admin: true });
    const scope = { sessionId: session.id, connectionId: connected.connection.id };
    /** One push request as the route makes it: a row, the locked issuance, settlement after. */
    const request = async (beforeSettling?: Promise<unknown>) => {
      const id = await pending('push');
      let rotate: ProviderTokenRef | null = null;
      const { credential } = await revocations.issueExclusive(
        { ...scope, issuanceId: id },
        async (previous) => {
          rotate = previous;
          return {
            credential: await connected.provider.issueRepositoryCredential({
              repository: repo,
              permissions: { contents: 'write' },
              ...(previous === null ? {} : { rotate: previous }),
            }),
          };
        },
      );
      await beforeSettling;
      await settleIssued(id, credential);
      return { id, credential, rotate: rotate as ProviderTokenRef | null };
    };
    const first = await request();
    expect(first.rotate).toBeNull();
    expect(fake.findUser(project.accessTokens.at(-1)?.userId ?? 0)?.external).toBe(true);
    // Two overlapping requests whose settlements both come after both
    // issuances: the later issuance still rotates the token the earlier made,
    // never the first one again (which would revoke the whole family).
    let release = (): void => undefined;
    const both = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = [request(both), request(both)];
    await waitFor(async () => {
      const recorded = await test.db
        .selectFrom('git_credential_issuances')
        .select('id')
        .where('session_id', '=', session.id)
        .where('provider_token_kind', '=', 'project_access_token')
        .execute();
      return recorded.length === 3 ? true : undefined;
    }, 'both issuances to record their token');
    release();
    const results = await Promise.all(running);
    const earlier = results.find(
      (result) => result.rotate?.tokenId === first.credential.providerToken?.tokenId,
    );
    const later = results.find((result) => result !== earlier);
    if (earlier === undefined || later === undefined) throw new Error('no rotation of the first');
    expect(later.rotate?.tokenId).toBe(earlier.credential.providerToken?.tokenId);
    expect(earlier.credential.rotated).toBe(true);
    expect(later.credential.rotated).toBe(true);
    expect(fake.tokenWorks(first.credential.token)).toBe(false);
    expect(fake.tokenWorks(earlier.credential.token)).toBe(false);
    expect(fake.tokenWorks(later.credential.token)).toBe(true);
    expect((await issuance(first.id)).revocation_settled_at).not.toBeNull();
    expect((await issuance(earlier.id)).revocation_settled_at).not.toBeNull();
    expect((await issuance(later.id)).revocation_settled_at).toBeNull();
    // One bot for the whole family.
    expect(new Set(project.accessTokens.map((token) => token.userId)).size).toBe(1);
  });

  it('settles only the rotated issuance, not a row of another GitLab with the same ids', async () => {
    await setUp({ pushThroughExternalBots: true, admin: true });
    const scope = { sessionId: session.id, connectionId: connected.connection.id };
    const issue = async () => {
      const id = await pending('push');
      const result = await revocations.issueExclusive(
        { ...scope, issuanceId: id },
        async (previous) => ({
          credential: await connected.provider.issueRepositoryCredential({
            repository: repo,
            permissions: { contents: 'write' },
            ...(previous === null ? {} : { rotate: previous }),
          }),
        }),
      );
      await settleIssued(id, result.credential);
      return { id, credential: result.credential };
    };
    const first = await issue();
    // Another GitLab instance whose project and token carry the same numbers.
    const elsewhere = await pending('push', randomUUID());
    await test.db
      .updateTable('git_credential_issuances')
      .set({
        outcome: 'issued',
        provider_token_kind: 'project_access_token',
        provider_project_id: first.credential.providerToken?.projectId ?? null,
        provider_token_id: first.credential.providerToken?.tokenId ?? null,
        provider_expires_at: first.credential.providerToken?.expiresAt ?? null,
      })
      .where('id', '=', elsewhere)
      .execute();
    const second = await issue();
    expect(second.credential.rotated).toBe(true);
    expect((await issuance(first.id)).revocation_settled_at).not.toBeNull();
    expect((await issuance(elsewhere)).revocation_settled_at).toBeNull();
  });

  it('records and revokes a push token GitLab issued and the server could not revoke at once', async () => {
    await setUp({ pushThroughExternalBots: true, admin: true });
    fake.externalSticksOnBots = false;
    // GitLab fails every revocation of that token for a while.
    fake.failNext({ method: 'DELETE', path: /\/access_tokens\/\d+$/, status: 503, times: 4 });
    const id = await pending('push');
    await expect(
      revocations.issueExclusive(
        { sessionId: session.id, connectionId: connected.connection.id, issuanceId: id },
        async () => ({
          credential: await connected.provider.issueRepositoryCredential({
            repository: repo,
            permissions: { contents: 'write' },
          }),
        }),
      ),
    ).rejects.toMatchObject({ name: 'UnsettledTokenError', kind: 'validation' });
    const orphaned = project.accessTokens.at(-1);
    expect(fake.tokenWorks(orphaned?.token ?? '')).toBe(true);
    const recorded = await test.db
      .selectFrom('git_credential_issuances')
      .selectAll()
      .where('session_id', '=', session.id)
      .where('provider_token_id', '=', String(orphaned?.id))
      .executeTakeFirstOrThrow();
    expect(recorded).toMatchObject({
      outcome: 'failed',
      connection_id: connected.connection.id,
      provider_token_kind: 'project_access_token',
    });
    // The request's own row is left for the credential that answers it.
    expect((await issuance(id)).provider_token_id).toBeNull();
    fake.clearFaults();
    await settled(recorded.id);
    expect(fake.tokenWorks(orphaned?.token ?? '')).toBe(false);
  });
});
