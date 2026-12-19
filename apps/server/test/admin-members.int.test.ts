import { randomUUID } from 'node:crypto';
import {
  DirectoryStatusSchema,
  MemberDetailSchema,
  OrganizationMemberListSchema,
  organizationDirectoryStatusPath,
  organizationMembersPath,
  organizationTeamsPath,
  type Me,
  type TeamIdentity,
} from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createProject,
  createSession,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

let test: Awaited<ReturnType<typeof startSettingsServer>>;
let owner: Me;
let member: Me;
let organizationId: string;

beforeAll(async () => {
  test = await startSettingsServer();
  owner = await test.api.json<Me>('GET', '/api/auth/me');
  member = await test.other.json<Me>('GET', '/api/auth/me');
  organizationId = owner.currentOrganization!.id;
  await test.db
    .insertInto('organization_members')
    .values({ organization_id: organizationId, user_id: member.id, role: 'member' })
    .onConflict((conflict) =>
      conflict.columns(['organization_id', 'user_id']).doUpdateSet({ role: 'member' }),
    )
    .execute();
});

afterAll(async () => {
  await stopSettingsServer(test);
});

it('lists teams, running sessions, agent accounts and last activity for each member', async () => {
  const team = await test.api.json<TeamIdentity>('POST', organizationTeamsPath(organizationId), {
    name: `payments ${randomUUID().slice(0, 6)}`,
  });
  const join = `${organizationTeamsPath(organizationId)}/${team.id}/members/${owner.id}`;
  expect((await test.api.request('PUT', join)).status).toBe(204);
  const project = await createProject(test.api);
  await createSession(test.api, { projectId: project.id });
  await test.db
    .insertInto('agent_accounts')
    .values({
      id: randomUUID(),
      user_id: owner.id,
      agent: 'codex',
      kind: 'cli_login',
      label: 'Personal sign-in',
      key_id: null,
      sealed: null,
      hint: null,
    })
    .execute();

  const response = await test.other.request('GET', organizationMembersPath(organizationId));
  expect(response.status).toBe(200);
  const members = OrganizationMemberListSchema.parse(await response.json());
  const row = members.find((entry) => entry.userId === owner.id);
  expect(row?.teams).toEqual([{ id: team.id, name: team.name }]);
  expect(row?.runningSessions).toBe(1);
  expect(row?.agentAccounts).toBe(1);
  expect(row?.lastActiveAt).not.toBeNull();
  expect(row?.sso).toBe(false);
  expect(row?.scim).toBe(false);
  const other = members.find((entry) => entry.userId === member.id);
  expect(other).toMatchObject({ teams: [], runningSessions: 0, agentAccounts: 0 });
});

it('shows one member to administrators only, without agent secrets', async () => {
  const path = organizationMembersPath(organizationId, owner.id);
  const response = await test.api.request('GET', path);
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).not.toContain('"hint"');
  const detail = MemberDetailSchema.parse(JSON.parse(text));
  expect(detail.member.userId).toBe(owner.id);
  expect(detail.projects.some((project) => project.relation === 'owner')).toBe(true);
  expect(detail.sessions.length).toBeGreaterThan(0);
  expect(detail.agentAccounts.map((account) => account.label)).toContain('Personal sign-in');
  expect(detail.activity.some((event) => event.action.startsWith('team.'))).toBe(true);

  expect((await test.other.request('GET', path)).status).toBe(403);
  const missing = organizationMembersPath(organizationId, randomUUID());
  expect((await test.api.request('GET', missing)).status).toBe(404);
});

it('reports the directory status to every member', async () => {
  const path = organizationDirectoryStatusPath(organizationId);
  const before = DirectoryStatusSchema.parse(await test.other.json('GET', path));
  expect(before).toEqual({ sso: false, scim: false, lastSyncAt: null });

  await test.db
    .insertInto('audit_events')
    .values({
      organization_id: organizationId,
      actor_kind: 'system',
      action: 'scim.user_update',
      target_kind: 'user',
      outcome: 'success',
      metadata: '{}',
    })
    .execute();
  const after = DirectoryStatusSchema.parse(await test.other.json('GET', path));
  expect(after.lastSyncAt).not.toBeNull();
});

it("hides a member's orchestrator conversation from another administrator", async () => {
  const project = await createProject(test.api);
  const conversation = await createSession(test.other, { projectId: project.id, name: 'mine' });
  await test.db
    .updateTable('sessions')
    .set({ role: 'orchestrator' })
    .where('id', '=', conversation.id)
    .execute();
  const visible = await createSession(test.other, { projectId: project.id, name: 'shared' });

  const path = organizationMembersPath(organizationId, member.id);
  const detail = MemberDetailSchema.parse(await test.api.json('GET', path));
  const ids = detail.sessions.map((session) => session.id);
  expect(ids).toContain(visible.id);
  expect(ids).not.toContain(conversation.id);
});
