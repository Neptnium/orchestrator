import { grantTestRepository } from './repository-grant-fixtures.js';
// GitLab sandbox credentials through the runner's git credential route, on
// real Postgres against the fake GitLab: push under the External bots
// confinement, rotation of the session's token, read access when GitLab
// refuses a push token, and revocation when the session ends or the
// connection is removed.
import { randomBytes, randomUUID } from 'node:crypto';
import {
  gitLabAuthorizePath,
  type GitLabAuthorizationStart,
  type RepositoryGrant,
  runnerGitCredentialPath,
  type SessionDetail,
  sourceControlConnectionPath,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { EVENT_BUS, type EventBus } from '../src/bus/event-bus.js';
import { ACCESS, FakeGitLab, type FakeGitLabUser, type FakeProject } from './fake-gitlab.js';
import { type ConnectedGitLab, connectGitLab } from './gitlab-harness.js';
import { waitFor } from './harness.js';
import {
  createProject,
  createSession,
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

const KEY = randomBytes(32).toString('base64');

let test: SettingsTestServer;
let fake: FakeGitLab;
let root: FakeGitLabUser;
let project: FakeProject;
let connected: ConnectedGitLab;
let repoUrl: string;

beforeAll(async () => {
  test = await startSettingsServer({ ORCH_ENVIRONMENT_KEY: KEY });
});

afterAll(async () => {
  await stopSettingsServer(test);
});

afterEach(async () => {
  await fake.close();
  await test.db.deleteFrom('source_control_push_refusals').execute();
  await test.db.deleteFrom('source_control_states').execute();
  await test.db.deleteFrom('source_control_connections').execute();
});

/** A GitLab connection that may push (External bots, an administrator). */
async function setUp(): Promise<void> {
  fake = await FakeGitLab.start();
  root = fake.addUser({ username: 'root', isAdmin: true });
  project = fake.addProject({ path: 'acme/widgets', members: [[root, ACCESS.maintainer]] });
  connected = await connectGitLab(test, fake, root, { pushThroughExternalBots: true });
  expect(connected.connection.capabilities).toContain('repository_push');
  // Repository URLs are https on the GitLab's host; the fake serves its API
  // on plain http at the same host and port, which the connection calls.
  repoUrl = `https://${fake.host}/acme/widgets.git`;
}

/**
 * A worker session of a project, its repository on the fake GitLab. The
 * API takes public repository URLs only, and the fake is on a loopback
 * address, so the session row is pointed at it directly.
 */
async function worker(): Promise<{ session: SessionDetail; runnerToken: string }> {
  const created = await createProject(test.api, {
    repoUrl: 'https://example.com/acme/widgets.git',
  });
  const session = await createSession(test.api, { projectId: created.id });
  await waitFor(async () => {
    const row = await test.db
      .selectFrom('sandboxes')
      .select('status')
      .where('id', '=', session.sandboxId ?? '')
      .executeTakeFirst();
    return row?.status === 'starting' || row?.status === 'running' ? true : undefined;
  }, 'the sandbox to start');
  await test.db
    .updateTable('sessions')
    .set({ repo_url: repoUrl })
    .where('id', '=', session.id)
    .execute();
  return { session, runnerToken: test.provider.tokenOf(session.sandboxId ?? '') };
}

async function credential(
  from: { session: SessionDetail; runnerToken: string },
  operation: 'fetch' | 'push',
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${test.server.url}${runnerGitCredentialPath(from.session.id)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${from.runnerToken}` },
    body: JSON.stringify({ requestId: randomUUID(), operation, repoUrl, fresh: false }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function issuances(sessionId: string) {
  return test.db
    .selectFrom('git_credential_issuances')
    .selectAll()
    .where('session_id', '=', sessionId)
    .orderBy('created_at')
    .execute();
}

describe('GitLab credentials through the credential route', () => {
  it('pushes through a confined project access token, rotates it, and revokes it at session end', async () => {
    await setUp();
    const from = await worker();
    const push = await credential(from, 'push');
    expect(push.status).toBe(200);
    expect(push.body.username).toBe('project-access-token');
    const first = project.accessTokens.at(-1);
    expect(first?.token).toBe(push.body.token);
    expect(first).toMatchObject({ scopes: ['write_repository'], accessLevel: ACCESS.developer });
    expect(fake.findUser(first?.userId ?? 0)?.external).toBe(true);
    let rows = await issuances(from.session.id);
    expect(rows[0]).toMatchObject({
      outcome: 'issued',
      access: 'write',
      git_host: 'gitlab',
      connection_id: connected.connection.id,
      provider_token_kind: 'project_access_token',
      provider_token_id: String(first?.id),
      provider_project_id: String(project.id),
      revocation_settled_at: null,
    });
    const { rows: jobs } = await sql<{ id: string }>`
      select id from pgboss.job
      where name = 'sandbox_token.revoke' and data->>'issuanceId' = ${rows[0]?.id ?? ''}
    `.execute(test.db);
    expect(jobs).toHaveLength(1);

    // The next push rotates the session's token: same bot, the old one dead.
    const again = await credential(from, 'push');
    expect(again.status).toBe(200);
    expect(fake.tokenWorks(String(push.body.token))).toBe(false);
    expect(project.accessTokens.at(-1)?.userId).toBe(first?.userId);
    rows = await issuances(from.session.id);
    expect(rows[0]?.revocation_settled_at).not.toBeNull();
    expect(rows[1]?.revocation_settled_at).toBeNull();

    // A fetch gets a deploy token.
    const fetched = await credential(from, 'fetch');
    expect(fetched.status).toBe(200);
    expect(String(fetched.body.username)).toMatch(/^gitlab\+deploy-token-\d+$/);

    // The session ends: every token it holds is revoked.
    await test.db
      .updateTable('sessions')
      .set({ status: 'stopped', ended_at: new Date() })
      .where('id', '=', from.session.id)
      .execute();
    test.server.app
      .get<EventBus>(EVENT_BUS)
      .publish('session.changed', { sessionId: from.session.id });
    await waitFor(async () => {
      const pending = (await issuances(from.session.id)).filter(
        (row) => row.provider_token_id !== null && row.revocation_settled_at === null,
      );
      return pending.length === 0 ? true : undefined;
    }, 'every token of the session to be revoked');
    expect(fake.tokenWorks(String(again.body.token))).toBe(false);
    expect(fake.tokenWorks(String(fetched.body.token))).toBe(false);
  });

  it('answers a refused push token with read access, and remembers a refusal of the project', async () => {
    await setUp();
    project.accessTokenPolicy = { status: 403, message: '403 Forbidden' };
    const from = await worker();
    const push = await credential(from, 'push');
    expect(push.status).toBe(200);
    expect(String(push.body.username)).toMatch(/^gitlab\+deploy-token-\d+$/);
    const refusal = await test.db
      .selectFrom('source_control_push_refusals')
      .selectAll()
      .where('connection_id', '=', connected.connection.id)
      .executeTakeFirst();
    expect(refusal).toMatchObject({ repository: 'acme/widgets', reason: 'forbidden' });
    // Within the hour, GitLab is not asked for a push token again.
    const creations = fake.requestsTo('POST', /\/access_tokens$/).length;
    const next = await credential(from, 'push');
    expect(String(next.body.username)).toMatch(/^gitlab\+deploy-token-\d+$/);
    expect(fake.requestsTo('POST', /\/access_tokens$/).length).toBe(creations);
  });

  it('answers read access when the External flag does not stick, and records nothing', async () => {
    await setUp();
    fake.externalSticksOnBots = false;
    const from = await worker();
    const push = await credential(from, 'push');
    expect(push.status).toBe(200);
    expect(String(push.body.username)).toMatch(/^gitlab\+deploy-token-\d+$/);
    expect(project.accessTokens.at(-1)?.revoked).toBe(true);
    const refusals = await test.db.selectFrom('source_control_push_refusals').selectAll().execute();
    expect(refusals).toEqual([]);
  });

  it('revokes at once a token GitLab issued while its connection was being removed', async () => {
    await setUp();
    const from = await worker();
    // GitLab takes a while to answer the deploy token; the admin removes the
    // connection meanwhile.
    fake.failNext({ method: 'POST', path: /\/deploy_tokens$/, delayMs: 1500 });
    const asked = credential(from, 'fetch');
    await waitFor(
      () => (fake.requestsTo('POST', /\/deploy_tokens$/).length > 0 ? true : undefined),
      'GitLab to be asked for the token',
    );
    const removed = await test.api.request(
      'DELETE',
      sourceControlConnectionPath(connected.connection.id),
    );
    expect(removed.status).toBe(204);
    const answer = await asked;
    expect(answer.status).toBe(501);
    expect(answer.body).toMatchObject({ code: 'not_configured' });
    const issued = project.deployTokens.at(-1) ?? fake.revokedDeployTokens.at(-1);
    await waitFor(async () => {
      const pending = (await issuances(from.session.id)).filter(
        (row) => row.provider_token_id !== null && row.revocation_settled_at === null,
      );
      return pending.length === 0 ? true : undefined;
    }, 'the token issued after the removal to be revoked');
    expect(fake.tokenWorks(issued?.token ?? '')).toBe(false);
  });

  it('withholds and revokes at once a token GitLab issued while its session was ending', async () => {
    await setUp();
    const from = await worker();
    fake.failNext({ method: 'POST', path: /\/deploy_tokens$/, delayMs: 1500 });
    const asked = credential(from, 'fetch');
    await waitFor(
      () => (fake.requestsTo('POST', /\/deploy_tokens$/).length > 0 ? true : undefined),
      'GitLab to be asked for the token',
    );
    // The session ends meanwhile (what its terminal event does to the row).
    await test.db
      .updateTable('sessions')
      .set({ status: 'stopped', ended_at: new Date() })
      .where('id', '=', from.session.id)
      .execute();
    const answer = await asked;
    expect(answer.status).toBe(410);
    expect(answer.body).toMatchObject({ code: 'session_closed' });
    const issued = project.deployTokens.at(-1) ?? fake.revokedDeployTokens.at(-1);
    await waitFor(async () => {
      const pending = (await issuances(from.session.id)).filter(
        (row) => row.provider_token_id !== null && row.revocation_settled_at === null,
      );
      return pending.length === 0 ? true : undefined;
    }, 'the token issued at the session end to be revoked');
    expect(fake.tokenWorks(issued?.token ?? '')).toBe(false);
  });

  it('withholds a token a newer request of the session rotated before it was handed out', async () => {
    await setUp();
    const from = await worker();
    // Settlement waits for the session row, held here, while the token is
    // issued and recorded; a newer request then rotates it (settling its row).
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = (): void => undefined;
    const rowLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = test.db.transaction().execute(async (tx) => {
      await tx
        .selectFrom('sessions')
        .select('id')
        .where('id', '=', from.session.id)
        .forUpdate()
        .execute();
      locked();
      await held;
    });
    await rowLocked;
    const asked = credential(from, 'push');
    const recorded = await waitFor(async () => {
      const row = (await issuances(from.session.id)).find(
        (item) => item.provider_token_id !== null,
      );
      return row;
    }, 'the push token to be recorded');
    await test.db
      .updateTable('git_credential_issuances')
      .set({ revocation_settled_at: new Date() })
      .where('id', '=', recorded.id)
      .execute();
    release();
    await holder;
    const answer = await asked;
    expect(answer.status).toBe(502);
    expect(answer.body).toMatchObject({ code: 'host_unavailable' });
    expect(answer.body.token).toBeUndefined();
  });

  it('revokes every outstanding token when the connection is removed', async () => {
    await setUp();
    const from = await worker();
    const push = await credential(from, 'push');
    const fetched = await credential(from, 'fetch');
    const removed = await test.api.request(
      'DELETE',
      sourceControlConnectionPath(connected.connection.id),
    );
    expect(removed.status).toBe(204);
    await waitFor(async () => {
      const pending = (await issuances(from.session.id)).filter(
        (row) => row.provider_token_id !== null && row.revocation_settled_at === null,
      );
      return pending.length === 0 ? true : undefined;
    }, 'the removed connection tokens to be revoked');
    expect(fake.tokenWorks(String(push.body.token))).toBe(false);
    expect(fake.tokenWorks(String(fetched.body.token))).toBe(false);
  });
  it('refuses a moved repository when only its old path is granted', async () => {
    await setUp();
    const blanket = await test.db
      .selectFrom('repository_grants')
      .select('id')
      .where('connection_id', '=', connected.connection.id)
      .executeTakeFirstOrThrow();
    await test.api.json(
      'DELETE',
      `/api/instance/repository-grants/${blanket.id}`,
      undefined,
      [204],
    );
    await grantTestRepository(test.api, connected.connection.id, 'acme/widgets');
    const moved = fake.addProject({
      path: 'elsewhere/widgets',
      members: [[root, ACCESS.maintainer]],
    });
    fake.addProjectAlias('acme/old-widgets', moved);
    repoUrl = `https://${fake.host}/acme/old-widgets.git`;
    await grantTestRepository(test.api, connected.connection.id, 'acme/old-widgets');
    const from = await worker();
    const refused = await credential(from, 'fetch');
    expect(refused.body).toMatchObject({ code: 'not_configured' });
    expect(moved.deployTokens).toHaveLength(0);
    await grantTestRepository(test.api, connected.connection.id, 'elsewhere/widgets');
    expect((await credential(from, 'fetch')).status).toBe(200);
    expect(moved.deployTokens).toHaveLength(1);
  });

  it('revokes an outstanding token when the last of two overlapping grants is removed', async () => {
    await setUp();
    const first = await test.db
      .selectFrom('repository_grants')
      .select('id')
      .where('connection_id', '=', connected.connection.id)
      .executeTakeFirstOrThrow();
    const second = await grantTestRepository(test.api, connected.connection.id, 'acme/widgets');
    const from = await worker();
    const issued = await credential(from, 'fetch');
    expect(issued.status).toBe(200);
    await test.api.json('DELETE', `/api/instance/repository-grants/${first.id}`, undefined, [204]);
    expect(fake.tokenWorks(String(issued.body.token))).toBe(true);
    await test.api.json('DELETE', `/api/instance/repository-grants/${second.id}`, undefined, [204]);
    await waitFor(
      () => (fake.tokenWorks(String(issued.body.token)) ? undefined : true),
      'the uncovered token to be revoked',
    );
    expect((await credential(from, 'fetch')).body).toMatchObject({ code: 'not_configured' });
  });

  it('withholds and revokes a token issued after its last grant was removed', async () => {
    await setUp();
    const grant = await test.db
      .selectFrom('repository_grants')
      .select('id')
      .where('connection_id', '=', connected.connection.id)
      .executeTakeFirstOrThrow();
    const from = await worker();
    fake.failNext({ method: 'POST', path: /\/deploy_tokens$/, delayMs: 1500 });
    const issuing = credential(from, 'fetch');
    await waitFor(() => fake.requestsTo('POST', /\/deploy_tokens$/)[0], 'token issuance underway');
    await test.api.json('DELETE', `/api/instance/repository-grants/${grant.id}`, undefined, [204]);
    expect((await issuing).body).toMatchObject({ code: 'not_configured' });
    const issued = project.deployTokens.at(-1) ?? fake.revokedDeployTokens.at(-1);
    expect(issued).toBeDefined();
    await waitFor(
      () => (fake.tokenWorks(issued?.token ?? '') ? undefined : true),
      'the late token to be revoked',
    );
  });

  it('makes the previous OAuth account grants stale on reauthorization', async () => {
    await setUp();
    const from = await worker();
    expect((await credential(from, 'fetch')).status).toBe(200);
    const grant = await test.db
      .selectFrom('repository_grants')
      .selectAll()
      .where('connection_id', '=', connected.connection.id)
      .executeTakeFirstOrThrow();
    const replacement = fake.addUser({ username: 'replacement', isAdmin: true });
    const start = await test.api.json<GitLabAuthorizationStart>(
      'POST',
      gitLabAuthorizePath(connected.connection.id),
    );
    const callback = await fetch(fake.authorize(start.authorizeUrl, replacement), {
      redirect: 'manual',
      headers: { cookie: test.api.cookieHeader },
    });
    expect(callback.status).toBe(303);
    expect(new URL(callback.headers.get('location') ?? '').searchParams.get('outcome')).toBe(
      'authorized',
    );
    expect(
      await test.api.json<RepositoryGrant[]>(
        'GET',
        `/api/organizations/${grant.organization_id}/repository-grants`,
      ),
    ).toEqual(expect.arrayContaining([expect.objectContaining({ id: grant.id, stale: true })]));
    expect((await credential(from, 'fetch')).body).toMatchObject({ code: 'not_configured' });
    expect(await grantTestRepository(test.api, connected.connection.id)).toMatchObject({
      stale: false,
    });
  });
});
