import { grantTestRepository } from './repository-grant-fixtures.js';
// GitLab sandbox credentials through the runner's git credential route, on
// real Postgres against the fake GitLab: push under the External bots
// confinement, rotation of the session's token, read access when GitLab
// refuses a push token, and revocation when the session ends or the
// connection is removed.
import { randomBytes, randomUUID } from 'node:crypto';
import {
  gitLabAuthorizePath,
  type CreatedInvitation,
  type GitLabAuthorizationStart,
  type Me,
  type Project,
  type RepositoryGrant,
  runnerGitCredentialPath,
  type SessionDetail,
  sourceControlConnectionPath,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { EventLogService } from '../src/events/event-log.service.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import { ACCESS, FakeGitLab, type FakeGitLabUser, type FakeProject } from './fake-gitlab.js';
import { type ConnectedGitLab, connectGitLab } from './gitlab-harness.js';
import { ApiClient, startTestServer, waitFor } from './harness.js';
import {
  attach,
  createProject,
  createSession,
  READY,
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
  test = await startSettingsServer({
    ORCH_ENVIRONMENT_KEY: KEY,
    ORCH_SANDBOX_IDLE_STOP_MINUTES: '1',
  });
});

afterAll(async () => {
  await stopSettingsServer(test);
});

afterEach(async () => {
  for (const close of test.cleanups.splice(0).reverse()) await close();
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
 * address. Point the project's primary at it before the new session snapshots it.
 */
async function worker(
  owner = test.api,
  target?: Project,
): Promise<{ session: SessionDetail; runnerToken: string; project: Project }> {
  const created =
    target ??
    (await createProject(test.api, {
      repoUrl: 'https://example.com/acme/widgets.git',
    }));
  await test.db.transaction().execute(async (tx) => {
    await tx
      .updateTable('projects')
      .set({ repo_url: repoUrl })
      .where('id', '=', created.id)
      .execute();
    await tx
      .updateTable('project_repositories')
      .set({
        repo_url: repoUrl,
        full_name: new URL(repoUrl).pathname.slice(1).replace(/\.git$/, ''),
      })
      .where('project_id', '=', created.id)
      .where('is_primary', '=', true)
      .execute();
  });
  const session = await createSession(owner, { projectId: created.id });
  await waitFor(async () => {
    const row = await test.db
      .selectFrom('sandboxes')
      .select('status')
      .where('id', '=', session.sandboxId ?? '')
      .executeTakeFirst();
    return row?.status === 'starting' || row?.status === 'running' ? true : undefined;
  }, 'the sandbox to start');
  return { session, runnerToken: test.provider.tokenOf(session.sandboxId ?? ''), project: created };
}

async function credential(
  from: { session: SessionDetail; runnerToken: string },
  operation: 'fetch' | 'push',
  repository: { repoUrl?: string; repositoryId?: string; cli?: 'gitlab' } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${test.server.url}${runnerGitCredentialPath(from.session.id)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${from.runnerToken}` },
    body: JSON.stringify({
      requestId: randomUUID(),
      operation,
      repoUrl,
      fresh: false,
      ...repository,
    }),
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

async function projectMember(organizationId: string): Promise<{ api: ApiClient; me: Me }> {
  const invitation = await test.api.json<CreatedInvitation>(
    'POST',
    `/api/organizations/${organizationId}/invitations`,
    { email: `${randomUUID()}@example.test`, role: 'member' },
  );
  const api = new ApiClient(test.server.url);
  const password = 'git-lifecycle-fixture-password';
  const me = await api.json<Me>('POST', '/api/invitations/register', {
    token: invitation.token,
    password,
  });
  expect((await api.login(invitation.email, password)).status).toBe(200);
  return { api, me };
}

async function expectRevoked(sessionId: string, token: unknown, reason: string): Promise<void> {
  const row = await waitFor(async () => {
    const issuance = (await issuances(sessionId)).at(-1);
    return issuance?.revocation_settled_at == null ? undefined : issuance;
  }, 'the GitLab revocation to settle');
  expect(row.revocation_reason).toBe(reason);
  expect(fake.tokenWorks(String(token))).toBe(false);
  const result = await test.db
    .selectFrom('audit_events')
    .select(['outcome', 'metadata'])
    .where('action', '=', 'git_credential.revoke')
    .where('target_id', '=', sessionId)
    .execute();
  expect(result).toHaveLength(1);
  expect(result[0]?.outcome).toBe('success');
  expect(result[0]?.metadata).toMatchObject({ issuanceId: row.id, reason });
  expect(JSON.stringify(result)).not.toContain(String(token));
}

describe('GitLab credentials through the credential route', () => {
  it.each(['stop', 'failure'] as const)('revokes on a session %s', async (ending) => {
    await setUp();
    const from = await worker();
    const { runner, command } = await attach(test, from.session);
    await runner.emit(from.session.id, command.nextSeq, READY);
    let seq = command.nextSeq + READY.length;
    const fetched = await credential(from, 'fetch');
    expect(fetched.status).toBe(200);
    if (ending === 'stop') {
      expect((await test.api.request('POST', `/api/sessions/${from.session.id}/stop`)).status).toBe(
        202,
      );
    } else {
      await runner.emit(from.session.id, seq, [
        {
          type: 'agent.error',
          payload: {
            turnId: null,
            code: 'driver_unavailable',
            message: 'Driver exited',
            fatal: true,
          },
        },
      ]);
      seq += 1;
    }
    const detach = await runner.nextCommand('session.detach');
    await runner.emit(from.session.id, seq, [
      { type: 'session.detached', payload: { reason: detach.reason } },
    ]);
    await expectRevoked(from.session.id, fetched.body.token, 'session_ended');
  });

  it('revokes a remaining token when the session is deleted', async () => {
    await setUp();
    const from = await worker();
    const fetched = await credential(from, 'fetch');
    expect(fetched.status).toBe(200);
    await test.db
      .updateTable('sessions')
      .set({ status: 'stopped', ended_at: new Date() })
      .where('id', '=', from.session.id)
      .execute();
    await test.api.json('DELETE', `/api/sessions/${from.session.id}`, undefined, [204]);
    await expectRevoked(from.session.id, fetched.body.token, 'session_deleted');
  });

  it('revokes on sleep through the durable sandbox job', async () => {
    await setUp();
    const from = await worker();
    const id = from.session.id;
    const sandboxId = from.session.sandboxId ?? '';
    const { runner, command } = await attach(test, from.session, ['sandbox.sleep']);
    await runner.emit(id, command.nextSeq, READY);
    const fetched = await credential(from, 'fetch');
    expect(fetched.status).toBe(200);
    const past = sql<Date>`clock_timestamp() - interval '2 minutes'`;
    await test.db.updateTable('sessions').set({ updated_at: past }).where('id', '=', id).execute();
    await test.db
      .updateTable('sandboxes')
      .set({ idle_activity_at: past })
      .where('id', '=', sandboxId)
      .execute();
    await test.db
      .updateTable('runner_commands')
      .set({ created_at: past })
      .where('sandbox_id', '=', sandboxId)
      .execute();
    const sandboxes = test.server.app.get(SandboxesService);
    await sandboxes.monitorTick();
    const sleep = await runner.nextCommand('sandbox.sleep');
    await runner.emit(id, command.nextSeq + READY.length, [
      { type: 'session.sleeping', payload: { commandId: sleep.commandId } },
    ]);
    await sandboxes.monitorTick();
    await expectRevoked(id, fetched.body.token, 'sandbox_sleeping');
    expect((await credential(from, 'fetch')).status).toBe(401);
  });

  it('revokes on handoff without rotating the previous owner’s push token', async () => {
    await setUp();
    const from = await worker();
    const receiver = await projectMember(from.project.organizationId ?? '');
    // The repository grant lets the sender use the recipient's connection before handoff.
    await test.db
      .updateTable('source_control_connections')
      .set({ created_by: receiver.me.id })
      .where('id', '=', connected.connection.id)
      .execute();
    const { runner, command } = await attach(test, from.session, [
      'session.handoff',
      'git.branches',
    ]);
    const id = from.session.id;
    const path = `/api/sessions/${id}/handoff`;
    await runner.emit(id, command.nextSeq, READY);
    const pushed = await credential(from, 'push');
    expect(pushed.status).toBe(200);
    const previous = project.accessTokens.at(-1);
    expect(previous).toMatchObject({ token: pushed.body.token });
    const { handoffId } = await test.api.json<{ handoffId: string }>('POST', `${path}/transfer`, {
      receiverId: receiver.me.id,
    });
    await expectRevoked(id, pushed.body.token, 'session_transferred');
    expect((await credential(from, 'push')).body).toMatchObject({ code: 'forbidden' });

    const pause = await runner.nextCommand('session.handoff');
    await runner.emit(id, command.nextSeq + READY.length, [
      { type: 'session.handoff', payload: { ...pause.transition, commandId: pause.commandId } },
    ]);
    await receiver.api.json('POST', `${path}/accept`, { handoffId });
    const accept = await runner.nextCommand('session.handoff');
    await runner.emit(id, command.nextSeq + READY.length + 1, [
      { type: 'session.handoff', payload: { ...accept.transition, commandId: accept.commandId } },
    ]);

    const after = await credential(from, 'push');
    expect(after.status).toBe(200);
    const next = project.accessTokens.at(-1);
    expect(next).toMatchObject({ token: after.body.token });
    expect(next?.userId).not.toBe(previous?.userId);
    expect(next?.familyId).not.toBe(previous?.familyId);
    expect(fake.requestsTo('POST', /\/access_tokens\/\d+\/rotate$/)).toHaveLength(0);
    expect(fake.tokenWorks(String(pushed.body.token))).toBe(false);
  });

  it('revokes after project access loss and retries a failed attempt with two servers', async () => {
    await setUp();
    const target = await createProject(test.api);
    const member = await projectMember(target.organizationId ?? '');
    const from = await worker(member.api, target);
    const fetched = await credential(from, 'fetch');
    expect(fetched.status).toBe(200);
    const replica = await startTestServer(test.config, test.provider);
    test.cleanups.push(() => replica.close());
    // A provider 404 followed by an active token lookup is inconclusive.
    const deletes = /\/deploy_tokens\/\d+$/;
    fake.failNext({ method: 'DELETE', path: deletes, status: 404 });
    await test.api.json('PATCH', `/api/projects/${target.id}/access`, {
      visibility: 'private',
    });
    expect((await credential(from, 'fetch')).body).toMatchObject({ code: 'not_found' });
    const issuance = (await issuances(from.session.id))[0];
    expect(issuance?.revocation_reason).toBe('project_access_lost');
    await waitFor(async () => {
      const { rows } = await sql<{ id: string }>`
        select id from pgboss.job where name = 'sandbox_token.revoke'
        and data->>'issuanceId' = ${issuance?.id} and state = 'retry'
      `.execute(test.db);
      return rows[0];
    }, 'pg-boss to persist the failed revocation for retry');
    expect(fake.tokenWorks(String(fetched.body.token))).toBe(true);
    // Advance the persisted retry's start instead of waiting for the backoff.
    await sql`
      update pgboss.job set start_after = now() where name = 'sandbox_token.revoke'
        and data->>'issuanceId' = ${issuance?.id} and state = 'retry'
    `.execute(test.db);
    await expectRevoked(from.session.id, fetched.body.token, 'project_access_lost');
    expect(fake.requestsTo('DELETE', deletes)).toHaveLength(2);
  });

  it('withholds an in-flight token even when project access has already been restored', async () => {
    await setUp();
    const target = await createProject(test.api);
    const member = await projectMember(target.organizationId ?? '');
    const from = await worker(member.api, target);
    fake.failNext({ method: 'POST', path: /\/deploy_tokens$/, delayResponseMs: 2000 });
    const issuing = credential(from, 'fetch');
    await waitFor(() => project.deployTokens.at(-1), 'GitLab to issue the token');
    await test.api.json('PATCH', `/api/projects/${target.id}/access`, { visibility: 'private' });
    await test.api.json('PATCH', `/api/projects/${target.id}/access`, { visibility: 'public' });
    const answer = await issuing;
    expect(answer.status).toBe(502);
    expect(answer.body).toMatchObject({ code: 'host_unavailable' });
    expect(answer.body).not.toHaveProperty('token');
    const issued = project.deployTokens.at(-1) ?? fake.revokedDeployTokens.at(-1);
    expect(issued).toBeDefined();
    await expectRevoked(from.session.id, issued?.token, 'project_access_lost');
  });

  it('rotates tokens only within one checkout and keeps glab read-only', async () => {
    await setUp();
    const secondary = fake.addProject({
      path: 'acme/secondary',
      members: [[root, ACCESS.maintainer]],
    });
    const target = await createProject(test.api);
    const repositoryId = randomUUID();
    const secondaryUrl = `https://${fake.host}/acme/secondary.git`;
    await test.db
      .insertInto('project_repositories')
      .values({
        id: repositoryId,
        project_id: target.id,
        connection_id: connected.connection.id,
        repo_url: secondaryUrl,
        full_name: 'acme/secondary',
        default_branch: 'main',
        default_branch_auto: true,
        folder_name: 'secondary',
        is_primary: false,
      })
      .execute();
    const from = await worker(test.api, target);
    const first = await credential(from, 'push');
    const second = await credential(from, 'push', { repoUrl: secondaryUrl, repositoryId });
    const third = await credential(from, 'push');
    expect([first.status, second.status, third.status]).toEqual([200, 200, 200]);
    expect(fake.tokenWorks(String(first.body.token))).toBe(false);
    expect(fake.tokenWorks(String(second.body.token))).toBe(true);
    expect(fake.tokenWorks(String(third.body.token))).toBe(true);
    const cli = await credential(from, 'fetch', {
      repoUrl: secondaryUrl,
      repositoryId,
      cli: 'gitlab',
    });
    expect(cli.status).toBe(200);
    const token = secondary.accessTokens.find((entry) => entry.token === cli.body.token);
    expect(token).toMatchObject({
      scopes: ['read_api', 'read_repository'],
      accessLevel: ACCESS.reporter,
    });
    expect(fake.findUser(token?.userId ?? 0)?.external).toBe(true);
    expect(fake.tokenWorks(String(second.body.token))).toBe(true);
    expect(
      (await issuances(from.session.id)).map(({ provider_project_id }) => provider_project_id),
    ).toEqual([String(project.id), String(secondary.id), String(project.id), String(secondary.id)]);
    fake.projectAccessTokensAcceptOAuth = false;
    const refused = await credential(from, 'fetch', {
      repoUrl: secondaryUrl,
      repositoryId,
      cli: 'gitlab',
    });
    expect(refused.status).toBe(403);
    expect(refused.body).not.toHaveProperty('token');
    const transport = await credential(from, 'fetch', { repoUrl: secondaryUrl, repositoryId });
    expect(transport.status).toBe(200);
    expect(String(transport.body.username)).toMatch(/^gitlab\+deploy-token-\d+$/);
  });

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
    const events = test.server.app.get(EventLogService);
    await test.db.transaction().execute((tx) =>
      events.appendServerEvent(tx, from.session.id, {
        type: 'session.stopped',
        payload: { reason: 'user' },
      }),
    );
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
    fake.failNext({ method: 'POST', path: /\/access_tokens$/, delayMs: 1500 });
    const asked = credential(from, 'push');
    await waitFor(() => fake.requestsTo('POST', /\/access_tokens$/)[0], 'push token requested');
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
