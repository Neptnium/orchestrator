import { randomUUID } from 'node:crypto';
import {
  OrganizationMemberListSchema,
  RemoveMemberResultSchema,
  organizationInvitationsPath,
  organizationMembersPath,
  organizationTeamsPath,
  type CreatedPersonalToken,
  type Me,
  type OrganizationRole,
  type Project,
  type TeamIdentity,
} from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { ApiClient } from './harness.js';
import {
  attach,
  createProject,
  READY,
  createSession,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

let test: Awaited<ReturnType<typeof startSettingsServer>>;
let owner: Me;
let organizationId: string;

beforeAll(async () => {
  test = await startSettingsServer();
  owner = await test.api.json<Me>('GET', '/api/auth/me');
  organizationId = owner.currentOrganization!.id;
});

afterAll(async () => {
  await stopSettingsServer(test);
});

async function addAccount(role: OrganizationRole) {
  const id = randomUUID();
  const email = `${id}@example.test`;
  const password = 'sample removal test password';
  await test.db
    .insertInto('users')
    .values({
      id,
      email,
      password_hash: await hashPassword(password),
      current_organization_id: organizationId,
    })
    .execute();
  await test.db
    .updateTable('organization_members')
    .set({ role })
    .where('organization_id', '=', organizationId)
    .where('user_id', '=', id)
    .execute();
  const api = new ApiClient(test.server.url);
  expect((await api.login(email, password)).status).toBe(200);
  const account = await api.json<Me>('GET', '/api/auth/me');
  return { api, account };
}

function remove(api: ApiClient, userId: string) {
  return api.request('DELETE', organizationMembersPath(organizationId, userId));
}

it('removes a member: access ends, sessions stop, projects move, grants go, audited', async () => {
  const { api, account } = await addAccount('admin');
  const project = await createProject(api);
  const session = await createSession(api, { projectId: project.id });
  const { runner, command } = await attach(test, session);
  await runner.emit(session.id, command.nextSeq, READY);
  const team = await test.api.json<TeamIdentity>('POST', organizationTeamsPath(organizationId), {
    name: `removal ${randomUUID().slice(0, 6)}`,
  });
  const join = `${organizationTeamsPath(organizationId)}/${team.id}/members/${account.id}`;
  expect((await test.api.request('PUT', join)).status).toBe(204);
  const token = await api.json<CreatedPersonalToken>('POST', '/api/auth/tokens', {
    name: 'Removal fixture',
    scopes: ['session.read', 'project.read'],
    expiresInDays: 1,
  });
  const invitation = await api.request('POST', organizationInvitationsPath(organizationId), {
    email: `${randomUUID()}@example.test`,
    role: 'member',
    expiresInHours: 24,
  });
  expect(invitation.status).toBe(201);

  const response = await remove(test.api, account.id);
  expect(response.status).toBe(200);
  const result = RemoveMemberResultSchema.parse(await response.json());
  expect(result.transferredProjects).toEqual([{ id: project.id, name: project.name }]);
  expect(result.newOwnerId).toBe(owner.id);
  expect(result.removedTeams).toBe(1);
  expect(result.revokedInvitations).toBe(1);

  // Every way in is closed: the cookie, and the personal API token.
  expect((await api.request('GET', '/api/auth/me')).status).toBe(401);
  expect((await api.request('GET', `/api/projects/${project.id}`)).status).toBe(401);
  expect((await api.request('GET', `/api/sessions/${session.id}`)).status).toBe(401);
  const bearer = await fetch(`${test.server.url}/api/sessions/${session.id}`, {
    headers: { authorization: `Bearer ${token.token}` },
  });
  expect(bearer.status).toBe(401);

  // The running session was stopped (its runner is told to detach); the session and the project stay.
  await runner.nextCommand('session.detach');
  const stopped = await test.db
    .selectFrom('sessions')
    .select('owner_id')
    .where('id', '=', session.id)
    .executeTakeFirstOrThrow();
  expect(stopped.owner_id).toBe(account.id);
  expect(result.stoppedSessions).toBe(1);
  const moved = await test.api.json<Project>('GET', `/api/projects/${project.id}`);
  expect(moved.id).toBe(project.id);
  const row = await test.db
    .selectFrom('projects')
    .select('owner_id')
    .where('id', '=', project.id)
    .executeTakeFirstOrThrow();
  expect(row.owner_id).toBe(owner.id);

  const members = OrganizationMemberListSchema.parse(
    await test.api.json('GET', organizationMembersPath(organizationId)),
  );
  const removed = members.find((member) => member.userId === account.id);
  expect(removed).toMatchObject({ disabled: true, teams: [] });

  const audit = await test.db
    .selectFrom('audit_events')
    .select(['actor_user_id', 'target_id', 'outcome'])
    .where('action', '=', 'organization.member_remove')
    .where('target_id', '=', account.id)
    .execute();
  expect(audit).toEqual([{ actor_user_id: owner.id, target_id: account.id, outcome: 'success' }]);
});

it('refuses an admin removing an owner, and records the refusal', async () => {
  const { api } = await addAccount('admin');
  const target = await addAccount('owner');
  expect((await remove(api, target.account.id)).status).toBe(403);
  expect((await target.api.request('GET', '/api/auth/me')).status).toBe(200);
  const audit = await test.db
    .selectFrom('audit_events')
    .select('outcome')
    .where('action', '=', 'organization.member_remove')
    .where('target_id', '=', target.account.id)
    .execute();
  expect(audit.map((event) => event.outcome)).toEqual(['denied']);
});

it('protects the last owner and instance administrators', async () => {
  const owners = await test.db
    .selectFrom('organization_members as membership')
    .innerJoin('users', 'users.id', 'membership.user_id')
    .select('membership.user_id')
    .where('membership.role', '=', 'owner')
    .where('users.disabled_at', 'is', null)
    .execute();
  // Owners added by the previous test are the only others; demote them.
  for (const { user_id } of owners) {
    if (user_id !== owner.id)
      await test.db
        .updateTable('organization_members')
        .set({ role: 'admin' })
        .where('user_id', '=', user_id)
        .execute();
  }
  const last = await remove(test.api, owner.id);
  expect(last.status).toBe(409);
  expect(await last.json()).toMatchObject({ code: 'last_owner' });

  const second = await addAccount('owner');
  const admin = await remove(second.api, owner.id);
  expect(admin.status).toBe(409);
  expect(await admin.json()).toMatchObject({ code: 'instance_admin_member' });
});

it('lets a member remove themselves and hands their projects to an owner', async () => {
  const { api, account } = await addAccount('admin');
  const project = await createProject(api);
  const response = await remove(api, account.id);
  expect(response.status).toBe(200);
  const result = RemoveMemberResultSchema.parse(await response.json());
  expect(result.transferredProjects.map((moved) => moved.id)).toEqual([project.id]);
  expect(result.newOwnerId).not.toBeNull();
  expect(result.newOwnerId).not.toBe(account.id);
  expect((await api.request('GET', '/api/auth/me')).status).toBe(401);
});

it('keeps a transferred private project readable by its new owner', async () => {
  const caller = await addAccount('member');
  await test.db
    .updateTable('users')
    .set({ instance_admin: true })
    .where('id', '=', caller.account.id)
    .execute();
  const target = await addAccount('admin');
  const project = await createProject(target.api, { visibility: 'private' });
  expect((await caller.api.request('GET', `/api/projects/${project.id}`)).status).toBe(404);

  const response = await remove(caller.api, target.account.id);
  expect(response.status).toBe(200);
  const result = RemoveMemberResultSchema.parse(await response.json());
  expect(result.newOwnerId).toBe(caller.account.id);
  expect((await caller.api.request('GET', `/api/projects/${project.id}`)).status).toBe(200);
});
