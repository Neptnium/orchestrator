import { randomBytes, randomUUID } from 'node:crypto';
import {
  SHARE_LINK_REDEEM_PATH,
  runnerEnvironmentPath,
  shareLinksPath,
  type ArtifactPage,
  type CommandAccepted,
  type CreatedShareLink,
  type HandoffReceiver,
  type HandoffRequest,
  type Me,
  type OrganizationRole,
  type SessionDetail,
  type SessionPeople,
  type SessionPresence,
  type SessionSummary,
  type ShareLinkResource,
  type ShareLinks,
} from '@app/protocol';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import { AuthService } from '../src/auth/auth.service.js';
import { hashPassword } from '../src/auth/password.js';
import { CommandsService } from '../src/sessions/commands.service.js';
import { ApiClient, SseReader, waitFor } from './harness.js';
import {
  attach,
  createProject,
  createSession,
  READY,
  startSettingsServer,
  stopSettingsServer,
  waitForStatus,
} from './settings-harness.js';

let test: Awaited<ReturnType<typeof startSettingsServer>>;
let organizationId: string;
let stopServer: (() => Promise<void>) | undefined;
const signedInOutsiders = new Map<string, Me>();

beforeAll(async () => {
  const started = await startSettingsServer();
  test = started;
  stopServer = () => stopSettingsServer(started);
  const owner = await test.api.json<Me>('GET', '/api/auth/me');
  organizationId = owner.currentOrganization!.id;
  // The deployment enrolls every user as a member. For the audience test, emulate an
  // authenticated account after removing its enrollment in this disposable database.
  await sql`alter table users drop constraint users_organization_membership_fkey`.execute(test.db);
  const auth = test.server.app.get(AuthService);
  const authenticate = auth.userForToken.bind(auth);
  vi.spyOn(auth, 'userForToken').mockImplementation(
    async (token) => signedInOutsiders.get(token) ?? authenticate(token),
  );
});

afterAll(async () => {
  vi.restoreAllMocks();
  await stopServer?.();
});

async function account(role: OrganizationRole | 'outsider' = 'member') {
  const id = randomUUID();
  const email = `${id}@example.test`;
  const password = 'sample share link test password';
  await test.db
    .insertInto('users')
    .values({ id, email, password_hash: await hashPassword(password), display_name: 'Link reader' })
    .execute();
  if (role !== 'outsider') {
    await test.db
      .updateTable('organization_members')
      .set({ role })
      .where('organization_id', '=', organizationId)
      .where('user_id', '=', id)
      .execute();
  }
  await test.db.deleteFrom('login_attempts').execute();
  const api = new ApiClient(test.server.url);
  expect((await api.login(email, password)).status).toBe(200);
  if (role === 'outsider') {
    await test.db.deleteFrom('organization_members').where('user_id', '=', id).execute();
    const cookieToken = api.cookieHeader.slice(api.cookieHeader.indexOf('=') + 1);
    signedInOutsiders.set(cookieToken, { id, email, admin: false });
  }
  return { id, api };
}

function redeem(api: ApiClient, token: string) {
  return api.request('POST', SHARE_LINK_REDEEM_PATH, { token });
}

it('grants watch and write independently and attributes prompts to the redeemer', async () => {
  const reader = await account();
  const project = await createProject(test.api, { visibility: 'private' });
  const session = await createSession(test.api, { projectId: project.id });
  const { runner } = await attach(test, session);
  const target: ShareLinkResource = { kind: 'session', resourceId: session.id };
  const path = `/api/sessions/${session.id}`;
  const links = shareLinksPath(target);
  const watch = await test.api.json<CreatedShareLink>('POST', links, {
    role: 'watch',
    scope: 'instance',
    expiresInHours: null,
  });
  const write = await test.api.json<CreatedShareLink>('POST', links, {
    role: 'write',
    scope: 'instance',
    expiresInHours: 24,
  });
  expect((await reader.api.request('GET', path)).status).toBe(404);
  expect((await redeem(new ApiClient(test.server.url), watch.token)).status).toBe(401);
  const redeemed = await redeem(reader.api, watch.token);
  expect(redeemed.status).toBe(200);
  expect(await redeemed.json()).toEqual(target);
  expect(await reader.api.json<SessionDetail>('GET', path)).toMatchObject({ canWrite: false });
  expect(await reader.api.json<ShareLinks>('GET', links)).toMatchObject({
    canManage: false,
    links: [],
    via: [{ id: watch.id, role: 'watch' }],
  });
  expect((await reader.api.request('GET', `${path}/events`)).status).toBe(200);
  const artifactId = randomUUID();
  await test.db
    .insertInto('artifacts')
    .values({
      id: artifactId,
      session_id: session.id,
      request_id: randomUUID(),
      name: 'Report',
      media_type: 'text/plain',
      size: 1,
      sha256: 'a'.repeat(64),
    })
    .execute();
  expect((await reader.api.request('GET', `/api/artifacts/${artifactId}`)).status).toBe(200);
  const artifacts = await reader.api.json<ArtifactPage>(
    'GET',
    `/api/artifacts?projectId=${project.id}&sessionId=${session.id}`,
  );
  expect(artifacts.artifacts.map(({ id }) => id)).toEqual([artifactId]);
  const watchStream = new SseReader();
  try {
    await watchStream.open(`${test.server.url}${path}/stream`, reader.api.cookieHeader);
  } finally {
    await watchStream.close();
  }
  expect((await reader.api.request('GET', `/api/projects/${project.id}`)).status).toBe(404);
  const denied = await reader.api.request('POST', `${path}/prompts`, { text: 'Watch only' });
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ code: 'session_write_forbidden' });
  expect(
    (await reader.api.request('POST', links, { role: 'watch', scope: 'instance' })).status,
  ).toBe(404);
  expect((await reader.api.request('DELETE', `${links}/${watch.id}`)).status).toBe(404);

  expect((await redeem(reader.api, write.token)).status).toBe(200);
  const first = await test.db
    .selectFrom('share_link_redemptions')
    .selectAll()
    .where('link_id', '=', write.id)
    .executeTakeFirstOrThrow();
  expect((await redeem(reader.api, write.token)).status).toBe(200);
  const second = await test.db
    .selectFrom('share_link_redemptions')
    .selectAll()
    .where('link_id', '=', write.id)
    .executeTakeFirstOrThrow();
  expect(second.first_used_at).toEqual(first.first_used_at);
  expect(second.last_used_at.getTime()).toBeGreaterThanOrEqual(first.last_used_at.getTime());
  expect(await reader.api.json<SessionDetail>('GET', path)).toMatchObject({
    canWrite: false,
    canPrompt: true,
  });
  const readerSessions = await reader.api.json<SessionSummary[]>('GET', '/api/sessions');
  expect(readerSessions.find(({ id }) => id === session.id)).toMatchObject({
    canWrite: false,
    canPrompt: true,
  });
  expect(
    (await reader.api.request('PATCH', path, { title: 'Link writer cannot edit settings' })).status,
  ).toBe(404);
  expect(await test.api.json<SessionPeople>('GET', `${path}/collaborators`)).toMatchObject({
    linkMembers: [{ id: reader.id, role: 'write' }],
  });
  const listed = await test.api.json<ShareLinks>('GET', links);
  expect(listed.links.find(({ id }) => id === write.id)).toMatchObject({ redemptionCount: 1 });
  expect(listed.links.find(({ id }) => id === watch.id)).toMatchObject({ redemptionCount: 1 });
  const commands = test.server.app.get(CommandsService);
  await expect(
    test.db
      .transaction()
      .execute((tx) =>
        commands.tryEnqueuePrompt(
          tx,
          session.sandboxId!,
          { kind: 'session.prompt', sessionId: session.id, authorId: reader.id, text: 'Retry' },
          { commandId: randomUUID(), turnId: 'earlier-turn', originalAuthorId: reader.id },
        ),
      ),
  ).rejects.toMatchObject({ status: 404 });

  const memberWriter = await account();
  await test.db
    .insertInto('project_members')
    .values({
      project_id: project.id,
      organization_id: organizationId,
      user_id: memberWriter.id,
      added_by: session.ownerId ?? null,
    })
    .execute();
  expect(
    (await test.api.request('POST', `${path}/collaborators`, { userId: memberWriter.id })).status,
  ).toBe(204);
  const lease = `${path}/composer-lease/${randomUUID()}`;
  expect((await test.api.request('PUT', lease)).status).toBe(200);
  expect(await reader.api.json<SessionPresence>('GET', `${path}/presence`)).toMatchObject({
    sharedComposer: true,
    lease: { userId: session.ownerId, active: true },
    canTakeOver: false,
  });
  expect((await reader.api.request('PUT', `${path}/composer-lease/${randomUUID()}`)).status).toBe(
    404,
  );
  const blocked = await reader.api.request('POST', `${path}/prompts`, { text: 'Composer in use' });
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toMatchObject({ code: 'composer_leased' });
  expect((await test.api.request('DELETE', lease)).status).toBe(204);

  const { commandId } = await reader.api.json<CommandAccepted>('POST', `${path}/prompts`, {
    text: 'Written through a link',
  });
  expect(await runner.nextCommand('session.prompt')).toMatchObject({
    commandId,
    authorId: reader.id,
  });

  const stream = new SseReader();
  try {
    await stream.open(`${test.server.url}${path}/stream`, reader.api.cookieHeader);
    const status = await waitFor(() => stream.statuses[0], 'status of the link writer');
    expect(status).toMatchObject({ canWrite: false, canPrompt: true });
    const revoked = await test.api.request('DELETE', `${links}/${write.id}`, undefined, {
      'user-agent': write.token,
    });
    expect(revoked.status).toBe(204);
    expect(await reader.api.json<SessionDetail>('GET', path)).toMatchObject({
      canWrite: false,
      canPrompt: false,
    });
    expect(stream.ended).toBe(false);
    expect((await test.api.request('DELETE', `${links}/${watch.id}`)).status).toBe(204);
    await waitFor(() => stream.ended || undefined, 'revocation closes the session stream');
    expect((await reader.api.request('GET', path)).status).toBe(404);
    expect((await reader.api.request('GET', `${path}/presence`)).status).toBe(404);
  } finally {
    await stream.close();
  }
  const audit = await test.db
    .selectFrom('audit_events')
    .selectAll()
    .where('target_id', '=', session.id)
    .where('action', 'like', 'share_link.%')
    .execute();
  expect(audit).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ action: 'share_link.created', metadata: { linkId: write.id } }),
      expect.objectContaining({
        action: 'share_link.redeemed',
        actor_user_id: reader.id,
        metadata: { linkId: write.id },
      }),
      expect.objectContaining({ action: 'share_link.revoked', metadata: { linkId: write.id } }),
    ]),
  );
  expect(JSON.stringify(audit)).not.toContain(watch.token);
  expect(JSON.stringify(audit)).not.toContain(write.token);
  const stored = await test.db
    .selectFrom('share_links')
    .select('token_hash')
    .where('id', '=', write.id)
    .executeTakeFirstOrThrow();
  expect(stored.token_hash).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(await test.api.json<ShareLinks>('GET', links))).not.toContain(write.token);
});

it('limits organization links to current members and expires project and session streams', async () => {
  const outsider = await account('outsider');
  const member = await account('member');
  const project = await createProject(test.api, { visibility: 'private' });
  const session = await createSession(test.api, { projectId: project.id });
  const target: ShareLinkResource = { kind: 'project', resourceId: project.id };
  const projectPath = `/api/projects/${project.id}`;
  const link = await test.api.json<CreatedShareLink>('POST', shareLinksPath(target), {
    role: 'watch',
    scope: 'organization',
    expiresInHours: 24,
  });
  const rejection = await redeem(outsider.api, link.token);
  expect(rejection.status).toBe(404);
  const instanceLink = await test.api.json<CreatedShareLink>('POST', shareLinksPath(target), {
    role: 'watch',
    scope: 'instance',
  });
  expect((await redeem(outsider.api, instanceLink.token)).status).toBe(200);
  expect((await outsider.api.request('GET', projectPath)).status).toBe(200);
  expect((await redeem(member.api, link.token)).status).toBe(200);
  expect((await member.api.request('GET', projectPath)).status).toBe(200);
  expect(await member.api.json<SessionDetail>('GET', `/api/sessions/${session.id}`)).toMatchObject({
    canWrite: false,
  });
  expect(
    (await member.api.request('POST', '/api/sessions', { name: 'No write', projectId: project.id }))
      .status,
  ).toBe(404);

  const projectStream = new SseReader();
  const sessionStream = new SseReader();
  try {
    await projectStream.open(`${test.server.url}${projectPath}/stream`, member.api.cookieHeader);
    await sessionStream.open(
      `${test.server.url}/api/sessions/${session.id}/stream`,
      member.api.cookieHeader,
    );
    await test.db
      .updateTable('share_links')
      .set({ expires_at: new Date(0) })
      .where('id', '=', link.id)
      .execute();
    expect((await member.api.request('GET', projectPath)).status).toBe(404);
    await waitFor(
      () => (projectStream.ended && sessionStream.ended) || undefined,
      'expiry closes both streams',
    );
  } finally {
    await projectStream.close();
    await sessionStream.close();
  }

  const expired = await redeem(member.api, link.token);
  expect(expired.status).toBe(404);
  expect(await expired.json()).toEqual(await rejection.json());
});

it('lets project Watch readers see ordinary sessions without granting mutations', async () => {
  const reader = await account();
  const project = await createProject(test.api, { visibility: 'private' });
  const session = await createSession(test.api, { projectId: project.id });
  const target: ShareLinkResource = { kind: 'project', resourceId: project.id };
  const path = `/api/projects/${project.id}`;
  const linkPath = shareLinksPath(target);
  expect(
    (await test.api.request('POST', linkPath, { role: 'write', scope: 'instance' })).status,
  ).toBe(400);
  const watch = await test.api.json<CreatedShareLink>('POST', linkPath, {
    role: 'watch',
    scope: 'instance',
  });
  expect((await redeem(reader.api, watch.token)).status).toBe(200);
  expect((await reader.api.request('GET', path)).status).toBe(200);
  expect((await reader.api.request('GET', `${path}/board`)).status).toBe(200);
  const sessions = await reader.api.json<SessionSummary[]>(
    'GET',
    `/api/sessions?projectId=${project.id}`,
  );
  expect(sessions.map(({ id }) => id)).toContain(session.id);
  const sessionPath = `/api/sessions/${session.id}`;
  expect(await reader.api.json<SessionDetail>('GET', sessionPath)).toMatchObject({
    canWrite: false,
  });
  expect(
    (await reader.api.request('POST', `${sessionPath}/prompts`, { text: 'Watch only' })).status,
  ).toBe(403);
  expect(
    (
      await reader.api.request('POST', '/api/sessions', {
        name: 'No write',
        projectId: project.id,
      })
    ).status,
  ).toBe(404);
  expect((await reader.api.request('PATCH', path, { name: 'No change' })).status).toBe(404);
});

it('does not restore runner or orchestrator access when a former project member redeems Watch', async () => {
  const owner = await account();
  const project = await createProject(test.api, { visibility: 'private' });
  const path = `/api/projects/${project.id}`;
  await test.api.json('PATCH', `${path}/access`, { memberIds: [owner.id] });
  const session = await createSession(owner.api, { projectId: project.id });
  const home = await owner.api.json<{ session: { id: string } }>(
    'POST',
    `${path}/orchestrator/open`,
    {},
  );
  await attach(test, session);
  const token = test.provider.tokenOf(session.sandboxId!);
  const runnerEnvironment = () =>
    fetch(`${test.server.url}${runnerEnvironmentPath(session.id)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ requestId: randomUUID() }),
    });
  expect((await runnerEnvironment()).status).toBe(200);
  const watch = await test.api.json<CreatedShareLink>(
    'POST',
    shareLinksPath({ kind: 'project', resourceId: project.id }),
    { role: 'watch', scope: 'organization' },
  );
  await test.api.json('PATCH', `${path}/access`, { memberIds: [] });
  expect((await redeem(owner.api, watch.token)).status).toBe(200);
  expect(await owner.api.json<SessionDetail>('GET', `/api/sessions/${session.id}`)).toMatchObject({
    ownerId: owner.id,
    canWrite: false,
  });
  expect((await runnerEnvironment()).status).toBe(404);
  expect((await owner.api.request('GET', `${path}/orchestrator`)).status).toBe(404);
  expect((await owner.api.request('POST', `${path}/orchestrator/open`, {})).status).toBe(404);
  expect((await owner.api.request('GET', `/api/sessions/${home.session.id}`)).status).toBe(404);
});

it('closes the stream and stops prompts when a session Write link expires', async () => {
  const reader = await account();
  const project = await createProject(test.api, { visibility: 'private' });
  const session = await createSession(test.api, { projectId: project.id });
  const sessionPath = `/api/sessions/${session.id}`;
  const linkPath = shareLinksPath({ kind: 'session', resourceId: session.id });
  const write = await test.api.json<CreatedShareLink>('POST', linkPath, {
    role: 'write',
    scope: 'instance',
    expiresInHours: 24,
  });
  expect((await redeem(reader.api, write.token)).status).toBe(200);
  const stream = new SseReader();
  try {
    await stream.open(`${test.server.url}${sessionPath}/stream`, reader.api.cookieHeader);
    await test.db
      .updateTable('share_links')
      .set({ expires_at: new Date(0) })
      .where('id', '=', write.id)
      .execute();
    expect((await reader.api.request('GET', sessionPath)).status).toBe(404);
    expect(
      (await reader.api.request('POST', `${sessionPath}/prompts`, { text: 'Expired' })).status,
    ).toBe(404);
    await waitFor(() => stream.ended || undefined, 'expired Write link closes the session stream');
  } finally {
    await stream.close();
  }
});

it('requires independent project access to receive and accept a handoff', async () => {
  const receiver = await account();
  const project = await createProject(test.api, { visibility: 'private' });
  const session = await createSession(test.api, { projectId: project.id });
  const { runner, command } = await attach(test, session, ['session.handoff']);
  await runner.emit(session.id, command.nextSeq, READY);
  const ready = await waitForStatus(test.api, session.id, 'ready');
  const path = `/api/sessions/${session.id}`;
  const handoff = `${path}/handoff`;
  const projectAccess = `/api/projects/${project.id}/access`;
  const links = shareLinksPath({ kind: 'project', resourceId: project.id });
  const watch = await test.api.json<CreatedShareLink>('POST', links, {
    role: 'watch',
    scope: 'organization',
  });
  expect((await redeem(receiver.api, watch.token)).status).toBe(200);
  expect((await receiver.api.request('GET', path)).status).toBe(200);

  const receivers = await test.api.json<HandoffReceiver[]>('GET', `${handoff}/receivers`);
  expect(receivers.map(({ id }) => id)).not.toContain(receiver.id);
  const input = { receiverId: receiver.id };
  expect((await test.api.request('POST', `${handoff}/transfer`, input)).status).toBe(403);

  await test.api.json('PATCH', projectAccess, { memberIds: [receiver.id] });
  const { handoffId } = await test.api.json<HandoffRequest>('POST', `${handoff}/transfer`, input);
  const { transition, commandId } = await runner.nextCommand('session.handoff');
  await runner.emit(session.id, ready.lastSeq + 1, [
    { type: 'session.handoff', payload: { ...transition, commandId } },
  ]);
  await test.api.json('PATCH', projectAccess, { memberIds: [] });
  const refused = await receiver.api.request('POST', `${handoff}/accept`, { handoffId });
  expect(refused.status).toBe(404);
  expect(await test.api.json<SessionDetail>('GET', path)).toMatchObject({
    ownerId: session.ownerId,
  });
});

it('refuses personal sessions and orchestrator conversations and rates all missing tokens alike', async () => {
  const reader = await account();
  const project = await createProject(test.api, { visibility: 'private' });
  const personal = await createSession(test.api);
  const home = await test.api.json<{ session: { id: string } }>(
    'POST',
    `/api/projects/${project.id}/orchestrator/open`,
    {},
  );
  for (const id of [personal.id, home.session.id]) {
    expect(
      (
        await test.api.request('POST', `/api/sessions/${id}/share-links`, {
          role: 'watch',
          scope: 'instance',
        })
      ).status,
    ).toBe(404);
  }
  const links = shareLinksPath({ kind: 'project', resourceId: project.id });
  const link = await test.api.json<CreatedShareLink>('POST', links, {
    role: 'watch',
    scope: 'instance',
  });
  expect((await test.api.request('DELETE', `${links}/${link.id}`)).status).toBe(204);
  const revoked = await redeem(reader.api, link.token);
  expect(revoked.status).toBe(404);
  const expected: unknown = await revoked.json();
  for (let count = 0; count < 9; count++) {
    const missing = await redeem(reader.api, randomBytes(32).toString('base64url'));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual(expected);
  }
  const throttled = await redeem(reader.api, link.token);
  expect(throttled.status).toBe(429);
  expect(throttled.headers.get('retry-after')).toBe('60');
  expect((await redeem(test.api, link.token)).status).toBe(404);
});
