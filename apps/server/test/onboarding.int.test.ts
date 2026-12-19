import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  type CreatedInvitation,
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  type Me,
  ONBOARDING_DISMISS_PATH,
  ONBOARDING_PATH,
  OnboardingReadinessSchema,
  type SessionDetail,
  SessionTransferredPayloadSchema,
  type Project,
  sourceControlCheckPath,
} from '@app/protocol';
import { expect, it } from 'vitest';
import { DATABASE, type Db } from '../src/db/database.js';
import { FakeGitHub } from './fake-github.js';
import {
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
} from './harness.js';
import { grantTestRepository } from './repository-grant-fixtures.js';

it('derives onboarding from the caller’s accessible projects, grants, credentials and sessions', async () => {
  const origin = 'https://github.example';
  const gitHub = await FakeGitHub.start({ webOrigin: origin });
  gitHub.addInstallation({ account: 'acme' });
  gitHub.addRepository({ owner: 'acme', name: 'first-task' });
  const database = await createTestDatabase();
  const config = testConfig(database.url, {
    ORCH_GITHUB_APP_ID: gitHub.appId,
    ORCH_GITHUB_APP_PRIVATE_KEY: gitHub.privateKeyPem.trim().replaceAll('\n', '\\n'),
    ORCH_GITHUB_API_URL: gitHub.url,
    ORCH_GITHUB_HOST: 'github.example',
  });
  const server = await startTestServer(config, new StubSandboxProvider());
  const db = server.app.get<Db>(DATABASE);
  try {
    const owner = new ApiClient(server.url);
    const member = new ApiClient(server.url);
    const read = async (client: ApiClient) =>
      OnboardingReadinessSchema.parse(await client.json('GET', ONBOARDING_PATH));
    const steps = async (client: ApiClient) => {
      const state = await read(client);
      if (state.dismissed) throw new Error('Expected active onboarding');
      return state.steps;
    };

    expect((await member.request('GET', ONBOARDING_PATH)).status).toBe(401);
    expect((await member.request('POST', ONBOARDING_DISMISS_PATH, {})).status).toBe(401);
    await owner.login();
    const me = await owner.json<Me>('GET', '/api/auth/me');
    const organizationId = me.currentOrganization!.id;
    const fresh = await read(owner);
    expect(fresh).toMatchObject({
      dismissed: false,
      steps: {
        project: { status: 'next', action: 'create_project' },
        repository: { status: 'blocked' },
        agent: { status: 'blocked' },
        task: { status: 'blocked' },
      },
    });

    const invitation = await owner.json<CreatedInvitation>(
      'POST',
      `/api/organizations/${organizationId}/invitations`,
      { email: 'new-member@example.test', role: 'member' },
    );
    const password = 'invited-test-password';
    const invited = await member.json<Me>('POST', '/api/invitations/register', {
      token: invitation.token,
      password,
    });
    expect((await member.login(invitation.email, password)).status).toBe(200);

    const project = await owner.json<Project>('POST', '/api/projects', {
      name: 'Private project',
      repoUrl: `${origin}/acme/first-task`,
      defaultBranch: 'main',
    });
    const projectAccess = `/api/projects/${project.id}/access`;
    await owner.json('PATCH', projectAccess, { visibility: 'private' });
    const inaccessible = (await steps(member)).project;
    expect(inaccessible).toMatchObject({ status: 'blocked' });
    expect(inaccessible).not.toHaveProperty('action');
    expect(inaccessible).toHaveProperty(
      'reason',
      'Ask an organization owner or admin to give you access to a project.',
    );
    const unverified = {
      status: 'blocked',
      reason:
        'Public repositories need no connection. Private repositories need a grant from an instance admin.',
    };
    expect((await steps(owner)).repository).toEqual(unverified);

    await owner.json('PATCH', projectAccess, { visibility: 'private', memberIds: [invited.id] });
    expect(await steps(member)).toMatchObject({
      project: { status: 'done' },
      repository: unverified,
      agent: { status: 'blocked', action: 'agent_accounts' },
      task: { status: 'blocked' },
    });

    await db
      .updateTable('organizations')
      .set({ allow_sandbox_account_sharing: true })
      .where('id', '=', organizationId)
      .execute();
    const accountId = randomUUID();
    await db
      .insertInto('agent_accounts')
      .values({
        id: accountId,
        user_id: null,
        organization_id: organizationId,
        available_to_all: false,
        agent: 'codex',
        kind: 'cli_login',
        label: 'Shared Codex sign-in fixture',
        sealed: null,
        key_id: null,
        hint: null,
        signed_in: false,
      })
      .execute();
    await db
      .insertInto('agent_account_grants')
      .values({ account_id: accountId, organization_id: organizationId, user_id: invited.id })
      .execute();
    expect((await steps(member)).agent.status).toBe('blocked');
    await db
      .updateTable('agent_accounts')
      .set({ signed_in: true })
      .where('id', '=', accountId)
      .execute();
    expect(await steps(member)).toMatchObject({
      repository: unverified,
      agent: { status: 'done' },
      task: { status: 'next', action: 'start_task' },
    });
    const connectionId = ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID;
    await owner.json('POST', sourceControlCheckPath(connectionId), {});
    const grant = await grantTestRepository(owner, connectionId, 'acme/first-task');
    expect((await steps(member)).repository).toEqual({ status: 'done' });
    expect((await steps(member)).task).toEqual({ status: 'next', action: 'start_task' });
    expect((await steps(owner)).agent.status).toBe('blocked');

    const session = await member.json<SessionDetail>('POST', '/api/sessions', {
      name: 'First task',
      driver: 'fake',
    });
    expect(await steps(member)).toEqual({
      project: { status: 'done' },
      repository: { status: 'done' },
      agent: { status: 'done' },
      task: { status: 'done' },
    });
    expect((await steps(owner)).task.status).toBe('blocked');

    const transfer = async (from: Me, to: Me, seq: number) => {
      const payload = SessionTransferredPayloadSchema.parse({
        commandId: randomUUID(),
        actorId: from.id,
        fromUserId: from.id,
        toUserId: to.id,
        fromEmail: from.email,
        toEmail: to.email,
        actorEmail: from.email,
        note: null,
      });
      await db.transaction().execute(async (tx) => {
        await tx
          .insertInto('session_events')
          .values({
            session_id: session.id,
            seq,
            type: 'session.transferred',
            payload: JSON.stringify(payload),
            created_at: new Date(),
          })
          .execute();
        await tx
          .updateTable('sessions')
          .set({ owner_id: to.id, last_seq: seq })
          .where('id', '=', session.id)
          .execute();
      });
    };
    await transfer(invited, me, 2);
    expect((await steps(member)).task.status).toBe('done');
    expect((await steps(owner)).task.status).toBe('blocked');
    await transfer(me, invited, 3);
    expect((await steps(member)).task.status).toBe('done');
    expect((await steps(owner)).task.status).toBe('blocked');

    await owner.json('DELETE', `/api/instance/repository-grants/${grant.id}`, undefined, [204]);
    expect((await steps(member)).repository.status).toBe('blocked');
    expect((await steps(member)).task.status).toBe('done');

    expect(await member.json('POST', ONBOARDING_DISMISS_PATH, {})).toEqual({ dismissed: true });
    const saved = await db.selectFrom('user_onboarding').selectAll().executeTakeFirstOrThrow();
    expect(saved).toMatchObject({ user_id: invited.id, organization_id: organizationId });
    expect(await member.json('POST', ONBOARDING_DISMISS_PATH, {})).toEqual({ dismissed: true });
    expect(await db.selectFrom('user_onboarding').selectAll().execute()).toEqual([saved]);
    expect(await read(member)).toEqual({ dismissed: true });
    expect((await read(owner)).dismissed).toBe(false);
  } finally {
    await server.close();
    await database.drop();
    await gitHub.close();
    await rm(config.blob.dir, { recursive: true, force: true });
  }
});
