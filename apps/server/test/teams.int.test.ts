import { randomUUID } from 'node:crypto';
import {
  organizationTeamsPath,
  resourceTeamsPath,
  type CommandAccepted,
  type Me,
  type OrganizationRole,
  type ResourceTeams,
  type SessionDetail,
  type TeamIdentity,
  type TeamImpact,
  type TeamList,
} from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { ApiClient, ProjectSseReader, SseReader, waitFor } from './harness.js';
import {
  attach,
  createProject,
  createSession,
  history,
  READY,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

let test: Awaited<ReturnType<typeof startSettingsServer>>;
let owner: Me;
let member: Me;
let organizationId: string;
let directory: string;

beforeAll(async () => {
  test = await startSettingsServer();
  owner = await test.api.json<Me>('GET', '/api/auth/me');
  member = await test.other.json<Me>('GET', '/api/auth/me');
  organizationId = owner.currentOrganization!.id;
  directory = organizationTeamsPath(organizationId);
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

async function addTeam(name: string) {
  return test.api.json<TeamIdentity>('POST', directory, { name });
}

async function addMember(team: TeamIdentity, user: Me) {
  const path = `${directory}/${team.id}/members/${user.id}`;
  expect((await test.api.request('PUT', path)).status).toBe(204);
  return path;
}

async function addAccount(role: OrganizationRole, displayName: string) {
  const id = randomUUID();
  const email = `${id}@example.test`;
  const password = 'sample teams test password';
  await test.db
    .insertInto('users')
    .values({
      id,
      email,
      password_hash: await hashPassword(password),
      current_organization_id: organizationId,
      display_name: displayName,
    })
    .execute();
  await test.db
    .insertInto('organization_members')
    .values({ organization_id: organizationId, user_id: id, role })
    .onConflict((conflict) =>
      conflict.columns(['organization_id', 'user_id']).doUpdateSet({ role }),
    )
    .execute();
  const api = new ApiClient(test.server.url);
  expect((await api.login(email, password)).status).toBe(200);
  const account = await api.json<Me>('GET', '/api/auth/me');
  expect(account.currentOrganization?.role).toBe(role);
  expect(account.admin).not.toBe(true);
  return { api, account };
}

it('shares a private project through a team and closes both open streams on membership removal', async () => {
  const project = await createProject(test.api, { visibility: 'private' });
  const session = await createSession(test.api, { projectId: project.id });
  await attach(test, session);
  const design = await addTeam('Design');
  const membership = await addMember(design, member);
  await addMember(design, owner);
  const projectPath = `/api/projects/${project.id}`;
  const sessionPath = `/api/sessions/${session.id}`;
  const sharing = resourceTeamsPath('project', project.id);
  expect((await test.other.request('GET', projectPath)).status).toBe(404);
  expect((await test.api.request('PUT', sharing, { teamId: design.id })).status).toBe(204);
  expect(await test.other.json<TeamList>('GET', directory)).toMatchObject({
    canManage: false,
    teams: [{ id: design.id, grants: [{ resourceId: project.id }] }],
  });
  expect(await test.other.json<ResourceTeams>('GET', sharing)).toMatchObject({
    via: [{ id: design.id, name: 'Design', access: 'member' }],
  });
  expect(await test.other.json('GET', '/api/projects')).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: project.id })]),
  );
  expect((await test.other.request('GET', sessionPath)).status).toBe(200);
  expect((await test.other.request('PATCH', sessionPath, { title: 'Denied' })).status).toBe(403);

  expect(
    await test.api.json<TeamImpact>('GET', `${directory}/${design.id}/impact?change=team`),
  ).toEqual({
    people: [
      {
        id: member.id,
        name: member.email.split('@')[0],
        resources: [
          {
            kind: 'project',
            resourceId: project.id,
            name: project.name,
            before: 'write',
            after: null,
          },
          {
            kind: 'session',
            resourceId: session.id,
            name: session.name,
            before: 'watch',
            after: null,
          },
        ],
      },
    ],
  });
  const projectStream = new ProjectSseReader();
  const sessionStream = new SseReader();
  try {
    await projectStream.open(`${test.server.url}${projectPath}/stream`, test.other.cookieHeader);
    await sessionStream.open(`${test.server.url}${sessionPath}/stream`, test.other.cookieHeader);
    expect((await test.api.request('DELETE', membership)).status).toBe(204);
    await waitFor(
      () => (projectStream.ended && sessionStream.ended ? true : undefined),
      'team removal closes both streams',
    );
    expect((await test.other.request('GET', projectPath)).status).toBe(404);
    expect((await test.other.request('GET', sessionPath)).status).toBe(404);
    expect(await test.other.json<TeamList>('GET', directory)).toEqual({
      canManage: false,
      teams: [],
    });
  } finally {
    await projectStream.close();
    await sessionStream.close();
  }
  expect(
    (await test.api.request('PATCH', `${directory}/${design.id}`, { name: 'Product design' }))
      .status,
  ).toBe(200);
  expect((await test.api.request('DELETE', `${directory}/${design.id}`)).status).toBe(204);
  const audit = await test.db
    .selectFrom('audit_events')
    .select(['action', 'actor_user_id', 'metadata'])
    .where('target_id', '=', design.id)
    .orderBy('id')
    .execute();
  expect(audit.map(({ action }) => action)).toEqual([
    'team.created',
    'team.member_added',
    'team.member_added',
    'team.grant_added',
    'team.member_removed',
    'team.renamed',
    'team.deleted',
  ]);
  expect(audit.every(({ actor_user_id }) => actor_user_id === owner.id)).toBe(true);
  expect(audit.find(({ action }) => action === 'team.member_removed')?.metadata).toMatchObject({
    userId: member.id,
  });
});

it('preserves independent access when a write grant is removed and revokes a session-only watch grant', async () => {
  const project = await createProject(test.api, { visibility: 'private' });
  const session = await createSession(test.api, { projectId: project.id });
  await attach(test, session);
  const watch = await addTeam('Watchers');
  const write = await addTeam('Editors');
  await addMember(watch, member);
  await addMember(write, member);
  const sessionPath = `/api/sessions/${session.id}`;
  const path = resourceTeamsPath('session', session.id);
  expect((await test.api.request('PUT', path, { teamId: watch.id, access: 'watch' })).status).toBe(
    204,
  );
  expect(await test.other.json<SessionDetail>('GET', sessionPath)).toMatchObject({
    canWrite: false,
    multipleWriters: false,
    people: {
      readAccess: ['session.workspace.read', 'session.browser.view', 'session.artifacts.download'],
    },
  });
  expect((await test.other.request('GET', `/api/projects/${project.id}`)).status).toBe(404);
  expect((await test.other.request('GET', '/api/sessions')).status).toBe(200);
  expect((await test.other.request('PATCH', sessionPath, { title: 'Denied' })).status).toBe(403);
  expect(
    (await test.other.request('POST', `${sessionPath}/prompts`, { text: 'Denied' })).status,
  ).toBe(403);
  expect((await test.api.request('PUT', path, { teamId: write.id, access: 'write' })).status).toBe(
    204,
  );
  expect(await test.other.json<SessionDetail>('GET', sessionPath)).toMatchObject({
    canWrite: true,
    multipleWriters: true,
  });
  expect((await test.other.request('PATCH', sessionPath, { title: 'Allowed' })).status).toBe(200);
  expect(
    (await test.other.request('POST', `${sessionPath}/prompts`, { text: 'Allowed' })).status,
  ).toBe(202);
  expect(await test.other.json<ResourceTeams>('GET', path)).toMatchObject({
    canManage: false,
    candidates: [],
    via: [
      { id: write.id, access: 'write' },
      { id: watch.id, access: 'watch' },
    ],
  });
  expect(await test.api.json<TeamImpact>('GET', `${path}/${write.id}/impact`)).toEqual({
    people: [
      {
        id: member.id,
        name: member.email.split('@')[0],
        resources: [
          {
            kind: 'session',
            resourceId: session.id,
            name: session.name,
            before: 'write',
            after: 'watch',
          },
        ],
      },
    ],
  });
  const stream = new SseReader();
  try {
    await stream.open(`${test.server.url}${sessionPath}/stream`, test.other.cookieHeader);
    expect((await test.api.request('DELETE', `${path}/${write.id}`)).status).toBe(204);
    expect((await test.other.request('GET', sessionPath)).status).toBe(200);
    expect(
      (await test.other.request('POST', `${sessionPath}/prompts`, { text: 'Now denied' })).status,
    ).toBe(403);
    expect(stream.ended).toBe(false);
    expect((await test.api.request('DELETE', `${path}/${watch.id}`)).status).toBe(204);
    await waitFor(
      () => (stream.ended ? true : undefined),
      'session grant removal closes the stream',
    );
    expect((await test.other.request('GET', sessionPath)).status).toBe(404);
  } finally {
    await stream.close();
  }
  expect(
    await test.db
      .selectFrom('audit_events')
      .select(['action', 'metadata'])
      .where('target_id', '=', write.id)
      .where('action', '=', 'team.grant_removed')
      .executeTakeFirst(),
  ).toMatchObject({ metadata: { resourceId: session.id, resourceKind: 'session' } });
});

it('refuses non-admin directory mutations and preserves the last organization owner', async () => {
  const team = await addTeam('Maintainers');
  const teamPath = `${directory}/${team.id}`;
  expect((await test.other.request('POST', directory, { name: 'Denied' })).status).toBe(403);
  expect((await test.other.request('PATCH', teamPath, { name: 'Denied' })).status).toBe(403);
  expect((await test.other.request('GET', `${teamPath}/impact?change=team`)).status).toBe(403);
  expect((await test.other.request('DELETE', teamPath)).status).toBe(403);
  expect((await test.api.request('POST', directory, { name: ' maintainers ' })).status).toBe(409);
  expect(
    (
      await test.api.request('PATCH', `/api/organizations/${organizationId}/members/${owner.id}`, {
        role: 'admin',
      })
    ).status,
  ).toBe(409);

  // Simulate an installation with no active owner (the membership API refuses this state).
  await test.db
    .updateTable('organization_members')
    .set({ role: 'admin' })
    .where('user_id', '=', owner.id)
    .execute();
  try {
    const refusal = await test.api.request('DELETE', teamPath);
    expect(refusal.status).toBe(409);
    expect(await refusal.json()).toMatchObject({
      code: 'last_owner',
      message: 'The organization must have an owner',
    });
    const { teams } = await test.api.json<TeamList>('GET', directory);
    expect(teams.some(({ id }) => id === team.id)).toBe(true);
  } finally {
    await test.db
      .updateTable('organization_members')
      .set({ role: 'owner' })
      .where('user_id', '=', owner.id)
      .execute();
  }
});

it('lets an organization admin add and remove a grant on another account’s session', async () => {
  const admin = await addAccount('admin', 'Organization administrator');
  const project = await createProject(test.api, { visibility: 'private' });
  const session = await createSession(test.api, { projectId: project.id });
  const team = await addTeam('Session readers');
  await addMember(team, member);
  const sessionPath = `/api/sessions/${session.id}`;
  const sharing = resourceTeamsPath('session', session.id);
  const grant = `${sharing}/${team.id}`;

  expect(session.ownerId).toBe(owner.id);
  expect(session.ownerId).not.toBe(admin.account.id);
  expect(await admin.api.json<ResourceTeams>('GET', sharing)).toMatchObject({ canManage: true });
  expect((await test.other.request('GET', sessionPath)).status).toBe(404);
  expect(
    (await admin.api.request('PUT', sharing, { teamId: team.id, access: 'watch' })).status,
  ).toBe(204);
  expect((await test.other.request('GET', sessionPath)).status).toBe(200);

  const refusal = await test.other.request('DELETE', grant);
  expect(refusal.status).toBe(403);
  expect(await refusal.json()).toMatchObject({
    code: 'session_collaborator_manage_forbidden',
    message: 'Only the session owner and organization owners and admins can manage team grants',
  });
  const impact = await admin.api.json<TeamImpact>('GET', `${grant}/impact`);
  expect(impact.people).toMatchObject([
    { id: member.id, resources: [{ resourceId: session.id, before: 'watch', after: null }] },
  ]);
  expect((await admin.api.request('DELETE', grant)).status).toBe(204);
  expect((await test.other.request('GET', sessionPath)).status).toBe(404);

  const audit = await test.db
    .selectFrom('audit_events')
    .select(['action', 'actor_user_id'])
    .where('target_id', '=', team.id)
    .where('action', 'in', ['team.grant_added', 'team.grant_removed'])
    .orderBy('id')
    .execute();
  expect(audit).toEqual([
    { action: 'team.grant_added', actor_user_id: admin.account.id },
    { action: 'team.grant_removed', actor_user_id: admin.account.id },
  ]);
});

it('lets a viewer with a team write grant prompt and attributes the prompt to that viewer', async () => {
  const viewerName = 'Team writer';
  const viewer = await addAccount('viewer', viewerName);
  const project = await createProject(test.api, { visibility: 'private' });
  const session = await createSession(test.api, { projectId: project.id });
  const { runner, command } = await attach(test, session);
  await runner.emit(session.id, command.nextSeq, READY);
  const team = await addTeam('Scoped writers');
  await addMember(team, viewer.account);
  const sessionPath = `/api/sessions/${session.id}`;
  const sharing = resourceTeamsPath('session', session.id);
  expect(
    (await viewer.api.request('POST', `${sessionPath}/prompts`, { text: 'Before sharing' })).status,
  ).toBe(404);

  expect(
    (await test.api.request('PUT', sharing, { teamId: team.id, access: 'write' })).status,
  ).toBe(204);
  expect(await viewer.api.json<SessionDetail>('GET', sessionPath)).toMatchObject({
    canWrite: true,
    multipleWriters: true,
    people: { readAccess: [] },
  });
  const text = 'Review the task notes';
  const { commandId } = await viewer.api.json<CommandAccepted>(
    'POST',
    `${sessionPath}/prompts`,
    { text },
    [202],
  );
  const prompt = await runner.nextCommand('session.prompt');
  expect(prompt).toMatchObject({ commandId, text, authorId: viewer.account.id });

  // Script the same user.message event that the runner emits for the prompt.
  await runner.emit(session.id, command.nextSeq + READY.length, [
    {
      type: 'user.message',
      payload: { commandId: prompt.commandId, text: prompt.text, authorId: prompt.authorId },
    },
  ]);
  const event = (await history(viewer.api, session.id)).find(
    (entry) => entry.type === 'user.message' && entry.payload.commandId === commandId,
  );
  expect(event).toMatchObject({ payload: { authorId: viewer.account.id, text } });
  expect(await test.api.json<SessionDetail>('GET', sessionPath)).toMatchObject({
    multipleWriters: true,
    promptAuthors: [{ id: viewer.account.id, name: viewerName }],
  });
});
