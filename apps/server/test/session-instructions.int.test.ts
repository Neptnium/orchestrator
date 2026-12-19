import { randomUUID } from 'node:crypto';
import {
  contextPath,
  organizationTeamsPath,
  resourceTeamsPath,
  organizationAgentInstructionsPath,
  projectMemoryPath,
  projectMemorySettingsPath,
  sessionInstructionsPath,
  type Me,
  type OrganizationRole,
  type Project,
  type SessionInstructions,
  type TeamIdentity,
} from '@app/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { secrets } from '../src/common/secrets.js';
import { ApiClient } from './harness.js';
import {
  attach,
  createProject,
  createSession,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

let test: Awaited<ReturnType<typeof startSettingsServer>>;
let organizationId: string;

beforeAll(async () => {
  test = await startSettingsServer();
  const owner = await test.api.json<Me>('GET', '/api/auth/me');
  organizationId = owner.currentOrganization!.id;
});

afterEach(async () => {
  await Promise.all(test.cleanups.splice(0).map((cleanup) => cleanup()));
});

afterAll(async () => {
  await stopSettingsServer(test);
});

async function addAccount(role: OrganizationRole) {
  const id = randomUUID();
  const email = `${id}@example.test`;
  const password = 'sample instructions test password';
  await test.db
    .insertInto('users')
    .values({
      id,
      email,
      password_hash: await hashPassword(password),
      current_organization_id: organizationId,
      display_name: `Instructions ${role}`,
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
  return api;
}

/** A project with organization instructions, a context document and a memory entry, and a started session. */
async function startedSession(project: Project, organizationMarkdown: string) {
  await test.api.json('PUT', organizationAgentInstructionsPath(organizationId), {
    markdown: organizationMarkdown,
  });
  await test.api.json('POST', contextPath(organizationId), {
    title: 'Runbook',
    body: 'Restart with make up.',
    tags: [],
    scope: { kind: 'all' },
    alwaysInclude: true,
  });
  await test.api.json('PUT', projectMemorySettingsPath(project.id), { mode: 'auto' });
  await test.api.json('POST', projectMemoryPath(project.id), {
    text: 'Run lua test/test.lua',
    kind: 'command',
  });
  const session = await createSession(test.api, { projectId: project.id });
  await attach(test, session);
  return session;
}

describe('session instructions', () => {
  it('shows each part only with its own right, redacts secrets, and 404s for non-readers', async () => {
    const marker = `instr${randomUUID().slice(0, 10)}`;
    secrets.add(marker);
    const project = await createProject(test.api);
    const session = await startedSession(project, `Always answer in English. Token ${marker}.`);
    const path = sessionInstructionsPath(session.id);

    const owner = await test.api.json<SessionInstructions>('GET', path);
    expect(owner.role).toBe('worker');
    expect(owner.hidden).toEqual([]);
    expect(owner.organization).toBe('Always answer in English. Token [redacted].');
    expect(owner.context).toMatch(/^## Organization context\n/);
    expect(owner.context).toContain('Restart with make up.');
    expect(owner.memory).toMatch(/^## Project memory\n/);
    expect(owner.memory).toContain('Run lua test/test.lua');
    expect(JSON.stringify(owner)).not.toContain(marker);
    expect(JSON.stringify(owner)).not.toContain('<!-- ');

    const member = await (await addAccount('member')).json<SessionInstructions>('GET', path);
    expect(member).toMatchObject({ organization: null, hidden: ['organization'] });
    expect(member.context).toContain('Runbook');
    expect(member.memory).toContain('Run lua test/test.lua');

    const viewer = await (await addAccount('viewer')).json<SessionInstructions>('GET', path);
    expect(viewer).toMatchObject({
      organization: null,
      context: null,
      memory: null,
      hidden: ['organization', 'context', 'memory'],
    });

    const hidden = await createProject(test.api, { visibility: 'private' });
    const secret = await createSession(test.api, { projectId: hidden.id });
    const outsider = await addAccount('member');
    expect((await outsider.request('GET', sessionInstructionsPath(secret.id))).status).toBe(404);
  });

  it('withholds context and memory from a reader with session access only (Watch grant)', async () => {
    const hidden = await createProject(test.api, { visibility: 'private' });
    const session = await startedSession(hidden, 'Org rules.');
    const watcher = await addAccount('member');
    const me = await watcher.json<Me>('GET', '/api/auth/me');
    const teams = organizationTeamsPath(organizationId);
    const team = await test.api.json<TeamIdentity>('POST', teams, {
      name: `Watchers ${randomUUID().slice(0, 6)}`,
    });
    expect((await test.api.request('PUT', `${teams}/${team.id}/members/${me.id}`)).status).toBe(
      204,
    );
    expect(
      (
        await test.api.request('PUT', resourceTeamsPath('session', session.id), {
          teamId: team.id,
          access: 'watch',
        })
      ).status,
    ).toBe(204);
    const answer = await watcher.json<SessionInstructions>(
      'GET',
      sessionInstructionsPath(session.id),
    );
    expect(answer).toMatchObject({
      organization: null,
      context: null,
      memory: null,
      hidden: ['organization', 'context', 'memory'],
    });
  });

  it('answers empty parts for a session that received none', async () => {
    await test.api.json('PUT', organizationAgentInstructionsPath(organizationId), { markdown: '' });
    await test.db.deleteFrom('context_documents').execute();
    const project = await createProject(test.api);
    const session = await createSession(test.api, { projectId: project.id });
    await attach(test, session);
    expect(
      await test.api.json<SessionInstructions>('GET', sessionInstructionsPath(session.id)),
    ).toEqual({ role: 'worker', organization: '', context: '', memory: '', hidden: [] });
  });
});
