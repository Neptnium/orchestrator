import { randomUUID } from 'node:crypto';
import type {
  CommandAccepted,
  CreatedPersonalToken,
  Me,
  OrganizationRole,
  SessionDetail,
  SessionPeople,
} from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { ApiClient } from './harness.js';
import {
  attach,
  createProject,
  createSession,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

let test: Awaited<ReturnType<typeof startSettingsServer>>;

beforeAll(async () => {
  test = await startSettingsServer();
});

afterAll(async () => {
  await stopSettingsServer(test);
});

async function account(role: OrganizationRole, organizationId: string, name: string) {
  const id = randomUUID();
  const email = `${id}@example.test`;
  const password = 'sample collaborator password';
  await test.db
    .insertInto('users')
    .values({
      id,
      email,
      password_hash: await hashPassword(password),
      current_organization_id: organizationId,
      display_name: name,
    })
    .execute();
  await test.db
    .insertInto('organization_members')
    .values({
      organization_id: organizationId,
      user_id: id,
      role,
    })
    .onConflict((conflict) =>
      conflict.columns(['organization_id', 'user_id']).doUpdateSet({ role }),
    )
    .execute();
  await test.db.deleteFrom('login_attempts').execute();
  const api = new ApiClient(test.server.url);
  expect((await api.login(email, password)).status).toBe(200);
  return { id, api };
}

it('keeps project reads and authorizes session mutations only for the owner, invitees, and organization owners', async () => {
  const organizationOwner = await test.api.json<Me>('GET', '/api/auth/me');
  const organizationId = organizationOwner.currentOrganization!.id;
  const owner = await account('member', organizationId, 'Session owner');
  const collaborator = await account('viewer', organizationId, 'Invited viewer');
  const admin = await account('admin', organizationId, 'Uninvited administrator');
  const member = await account('member', organizationId, 'Uninvited member');
  const project = await createProject(test.api, { visibility: 'public' });
  const session = await createSession(owner.api, { projectId: project.id });
  const path = `/api/sessions/${session.id}`;
  const { runner } = await attach(test, session);
  const review = randomUUID();
  await test.db
    .insertInto('review_runs')
    .values({
      id: review,
      session_id: session.id,
      pull_request_number: 1,
      pull_request_title: 'Review',
      head_commit: 'a'.repeat(40),
      agent: JSON.stringify({ driver: 'fake' }),
      trigger: 'manual',
      status: 'cancelled',
      delivered_at: null,
      started_at: null,
      ended_at: new Date(),
      archived_at: null,
      effects_at: new Date(),
    })
    .execute();

  const artifacts = [randomUUID(), randomUUID(), randomUUID()];
  await test.db
    .insertInto('artifacts')
    .values(
      artifacts.map((id) => ({
        id,
        session_id: session.id,
        request_id: randomUUID(),
        name: 'result.txt',
        media_type: 'text/plain',
        size: 1,
        sha256: 'a'.repeat(64),
      })),
    )
    .execute();

  const mutations = [
    ['PATCH', path, { title: 'Forbidden' }],
    ['PATCH', path, { automation: { fixCiFailures: true } }],
    ['PATCH', path, { archived: true }],
    ['PUT', `${path}/agent-account`, { accountId: null }],
    ['POST', `${path}/prompts`, { text: 'Forbidden' }],
    ['DELETE', `${path}/prompts/${randomUUID()}`, undefined],
    ['POST', `${path}/tasks/task/stop`, undefined],
    ['POST', `${path}/cancel`, undefined],
    ['POST', `${path}/config`, { model: null }],
    ['POST', `${path}/permissions/permission`, { decision: 'deny' }],
    ['POST', `${path}/resource-requests/${randomUUID()}`, { decision: 'deny' }],
    ['POST', `${path}/cues/${randomUUID()}/run`, undefined],
    ['POST', `${path}/scripts/${randomUUID()}/stop`, undefined],
    ['POST', `${path}/browser/commands`, { op: 'reload' }],
    ['POST', `${path}/preview/grants`, { port: 3000 }],
    ['POST', `${path}/pull-request`, {}],
    ['POST', `${path}/reviews`, {}],
    ['POST', `/api/reviews/${review}/deliver`, undefined],
    ['POST', `/api/reviews/${review}/cancel`, undefined],
    ['PATCH', `/api/reviews/${review}`, { archived: true }],
    ['DELETE', `/api/artifacts/${artifacts[0]}`, undefined],
    ['POST', `${path}/stop`, undefined],
    ['DELETE', path, undefined],
  ] as const;
  for (const { api } of [admin, member, collaborator]) {
    expect(await api.json<SessionDetail>('GET', path)).toMatchObject({
      canWrite: false,
      writeDeniedReason: 'not_collaborator',
    });
    for (const [method, target, body] of mutations) {
      const response = await api.request(method, target, body);
      // Organization admins may decide resource requests; this one does not exist.
      if (api === admin.api && target.includes('/resource-requests/')) {
        expect(response.status, `${method} ${target}`).toBe(404);
        continue;
      }
      expect(response.status, `${method} ${target}`).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'session_write_forbidden' });
    }
  }

  await owner.api.json<SessionDetail>('PATCH', path, { archived: true });
  const deniedRestore = await member.api.request('PATCH', path, { archived: false });
  expect(deniedRestore.status).toBe(403);
  expect(await deniedRestore.json()).toMatchObject({ code: 'session_write_forbidden' });
  expect((await member.api.json<SessionDetail>('GET', path)).archivedAt).not.toBeNull();
  expect((await member.api.request('GET', `/api/artifacts/${artifacts[0]}`)).status).toBe(200);
  expect(
    (await owner.api.json<SessionDetail>('PATCH', path, { archived: false })).archivedAt,
  ).toBeNull();

  expect(
    (await admin.api.request('POST', `${path}/collaborators`, { userId: collaborator.id })).status,
  ).toBe(403);
  const candidates = await owner.api.json<{ id: string }[]>(
    'GET',
    `${path}/collaborators/candidates?q=invited%20viewer`,
  );
  expect(candidates.map(({ id }) => id)).toEqual([collaborator.id]);
  expect(
    (await test.api.request('POST', `${path}/collaborators`, { userId: collaborator.id })).status,
  ).toBe(204);
  expect(
    (await admin.api.request('DELETE', `${path}/collaborators/${collaborator.id}`)).status,
  ).toBe(403);
  expect(await collaborator.api.json<SessionPeople>('GET', `${path}/collaborators`)).toMatchObject({
    owner: { id: owner.id },
    collaborators: [{ id: collaborator.id }],
    canManage: false,
  });
  expect(await collaborator.api.json<SessionDetail>('GET', path)).toMatchObject({ canWrite: true });

  for (const [index, actor] of [
    owner,
    collaborator,
    { id: organizationOwner.id, api: test.api },
  ].entries()) {
    await owner.api.json<SessionDetail>('PATCH', path, { archived: true });
    expect(
      (await actor.api.json<SessionDetail>('PATCH', path, { archived: false })).archivedAt,
    ).toBeNull();
    expect((await actor.api.request('DELETE', `/api/artifacts/${artifacts[index]}`)).status).toBe(
      204,
    );
    expect((await actor.api.request('PATCH', path, { title: 'New title' })).status).toBe(200);
    const { commandId } = await actor.api.json<CommandAccepted>('POST', `${path}/prompts`, {
      text: 'A private draft',
    });
    expect(await runner.nextCommand('session.prompt')).toMatchObject({
      commandId,
      authorId: actor.id,
    });
  }

  const client = new ApiClient(test.server.url);
  const token = await collaborator.api.json<CreatedPersonalToken>('POST', '/api/auth/tokens', {
    name: 'Session prompt test',
    scopes: ['session.prompt'],
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const tokenPrompt = await client.request(
    'POST',
    `${path}/prompts`,
    { text: 'Sent with a token' },
    {
      authorization: `Bearer ${token.token}`,
    },
  );
  expect(tokenPrompt.status).toBe(202);
  const { commandId } = (await tokenPrompt.json()) as CommandAccepted;
  expect(await runner.nextCommand('session.prompt')).toMatchObject({
    commandId,
    authorId: collaborator.id,
  });
  expect(
    (await collaborator.api.request('DELETE', `${path}/collaborators/${collaborator.id}`)).status,
  ).toBe(204);
  const revoked = await client.request(
    'POST',
    `${path}/prompts`,
    { text: 'After revocation' },
    {
      authorization: `Bearer ${token.token}`,
    },
  );
  expect(revoked.status).toBe(403);
  expect(await revoked.json()).toMatchObject({ code: 'session_write_forbidden' });

  const audit = await test.db
    .selectFrom('audit_events')
    .selectAll()
    .where('target_id', '=', session.id)
    .where('action', 'in', [
      'session.prompt',
      'session.collaborator_add',
      'session.collaborator_remove',
    ])
    .execute();
  expect(audit.filter(({ action }) => action === 'session.prompt')).toHaveLength(4);
  const invitations = audit.filter(({ action }) => action !== 'session.prompt');
  expect(invitations).toHaveLength(4);
  const denied = { status: 403, code: 'session_collaborator_manage_forbidden' };
  const expectedInvitations = [
    ['session.collaborator_add', 'success', organizationOwner.id, {}],
    ['session.collaborator_remove', 'success', collaborator.id, {}],
    ['session.collaborator_add', 'denied', admin.id, denied],
    ['session.collaborator_remove', 'denied', admin.id, denied],
  ] as const;
  for (const [action, outcome, actorId, details] of expectedInvitations) {
    const event = invitations.find((row) => row.action === action && row.outcome === outcome);
    expect(event).toMatchObject({
      actor_user_id: actorId,
      target_kind: 'session',
      target_id: session.id,
      organization_id: organizationId,
      metadata: { userId: collaborator.id, role: 'collaborator', ...details },
    });
  }
  expect(JSON.stringify(audit)).not.toContain('A private draft');
});
