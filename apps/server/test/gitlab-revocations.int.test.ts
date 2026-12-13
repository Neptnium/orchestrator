// Revocation of GitLab sandbox tokens on real Postgres against the fake
// GitLab: scheduled at the announced expiry in the issuance's transaction,
// at once when the session ends or the connection goes, settled only when
// GitLab confirms the token unusable, and one rotation of a session at a time.
import { randomBytes, randomUUID } from 'node:crypto';
import type { SessionDetail } from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { EVENT_BUS, type EventBus } from '../src/bus/event-bus.js';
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

/** Records an issued credential as the credential route does, in one transaction. */
async function record(
  credential: RepositoryCredential,
  rotated: ProviderTokenRef | null = null,
): Promise<string> {
  const id = randomUUID();
  const owner = await test.db
    .selectFrom('sessions')
    .select('owner_id')
    .where('id', '=', session.id)
    .executeTakeFirstOrThrow();
  await test.db.transaction().execute(async (tx) => {
    await tx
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
        operation: credential.permissions.contents === 'write' ? 'push' : 'fetch',
        access: credential.permissions.contents ?? 'read',
        fresh: false,
        outcome: 'issued',
        error_code: null,
        token_expires_at: credential.expiresAt,
        connection_id: connected.connection.id,
        completed_at: new Date(),
      })
      .execute();
    await revocations.recordIssued(tx, { issuanceId: id, credential, rotated });
  });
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

  it('never exhausts the connection pool when many sessions issue at once', async () => {
    await setUp();
    // More issuances of distinct sessions than the pool (10) has connections,
    // each needing a connection of its own meanwhile, as an OAuth grant read
    // or refresh does.
    const issued = Promise.all(
      Array.from({ length: 14 }, () =>
        revocations.issueExclusive(
          { sessionId: randomUUID(), connectionId: connected.connection.id },
          async () => {
            await new Promise((resolve) => setTimeout(resolve, 50));
            return (await test.db.selectFrom('users').select('id').execute()).length;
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
    const holders = Array.from({ length: SANDBOX_TOKEN_LOCK_HOLDERS }, () =>
      revocations.issueExclusive(
        { sessionId: randomUUID(), connectionId: connected.connection.id },
        () => held,
      ),
    );
    await expect(
      revocations.issueExclusive(
        {
          sessionId: randomUUID(),
          connectionId: connected.connection.id,
          signal: AbortSignal.timeout(200),
        },
        () => Promise.resolve(),
      ),
    ).rejects.toMatchObject({ kind: 'timeout' });
    release();
    await Promise.all(holders);
    // A slot is free again.
    expect(
      await revocations.issueExclusive(
        { sessionId: randomUUID(), connectionId: connected.connection.id },
        () => Promise.resolve('ok'),
      ),
    ).toBe('ok');
  });

  it('rotates the session push token one request at a time, and settles the rotated one', async () => {
    await setUp({ pushThroughExternalBots: true, admin: true });
    const push = (rotate: ProviderTokenRef | null) =>
      connected.provider.issueRepositoryCredential({
        repository: repo,
        permissions: { contents: 'write' },
        ...(rotate === null ? {} : { rotate }),
      });
    const scope = { sessionId: session.id, connectionId: connected.connection.id };
    const first = await revocations.issueExclusive(scope, async (rotate) => {
      expect(rotate).toBeNull();
      const credential = await push(rotate);
      return { credential, id: await record(credential, rotate) };
    });
    expect(fake.findUser(project.accessTokens.at(-1)?.userId ?? 0)?.external).toBe(true);
    // Two requests at once: they run one after the other, whichever starts
    // first, and the later one rotates the token the earlier one made.
    const results = await Promise.all(
      [1, 2].map(() =>
        revocations.issueExclusive(scope, async (rotate) => {
          const credential = await push(rotate);
          return { credential, id: await record(credential, rotate), rotate };
        }),
      ),
    );
    const earlier = results.find(
      (result) => result.rotate?.tokenId === first.credential.providerToken?.tokenId,
    );
    const later = results.find((result) => result !== earlier);
    if (earlier === undefined || later === undefined) throw new Error('no rotation of the first');
    expect(earlier.credential.rotated).toBe(true);
    expect(later.credential.rotated).toBe(true);
    expect(later.rotate?.tokenId).toBe(earlier.credential.providerToken?.tokenId);
    expect(fake.tokenWorks(first.credential.token)).toBe(false);
    expect(fake.tokenWorks(earlier.credential.token)).toBe(false);
    expect(fake.tokenWorks(later.credential.token)).toBe(true);
    expect((await issuance(first.id)).revocation_settled_at).not.toBeNull();
    expect((await issuance(earlier.id)).revocation_settled_at).not.toBeNull();
    expect((await issuance(later.id)).revocation_settled_at).toBeNull();
    // One bot for the whole family.
    const bots = new Set(project.accessTokens.map((token) => token.userId));
    expect(bots.size).toBe(1);
  });
});
