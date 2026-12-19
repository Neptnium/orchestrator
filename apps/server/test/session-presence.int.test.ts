import { randomUUID } from 'node:crypto';
import { SessionPresenceSchema, type Me } from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ApiClient } from './harness.js';
import {
  READY,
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

function paths(id: string) {
  const session = `/api/sessions/${id}`;
  return {
    session,
    presence: `${session}/presence`,
    viewer: (pageId: string) => `${session}/presence/${pageId}`,
    lease: (pageId: string) => `${session}/composer-lease/${pageId}`,
    takeover: (pageId: string) => `${session}/composer-lease/${pageId}/takeover`,
  };
}

async function presence(client: ApiClient, path: string) {
  return SessionPresenceSchema.parse(await client.json('GET', path));
}

async function sharedSession() {
  const owner = await test.api.json<Me>('GET', '/api/auth/me');
  const collaborator = await test.other.json<Me>('GET', '/api/auth/me');
  await test.db
    .insertInto('organization_members')
    .values({
      organization_id: owner.currentOrganization!.id,
      user_id: collaborator.id,
      role: 'viewer',
    })
    .onConflict((conflict) =>
      conflict.columns(['organization_id', 'user_id']).doUpdateSet({ role: 'viewer' }),
    )
    .execute();
  const project = await createProject(test.api, { visibility: 'public' });
  const session = await createSession(test.api, { projectId: project.id });
  const path = paths(session.id);
  expect(
    (await test.api.request('POST', `${path.session}/collaborators`, { userId: collaborator.id }))
      .status,
  ).toBe(204);
  const { runner } = await attach(test, session, ['session.configure', 'approval_modes']);
  await runner.emit(session.id, 2, READY);
  return { owner, collaborator, session, runner, path };
}

it('lists a viewer once across two tabs, expires heartbeats, and refuses a non-reader', async () => {
  const owner = await test.api.json<Me>('GET', '/api/auth/me');
  const session = await createSession(test.api);
  const path = paths(session.id);
  const first = randomUUID();
  const second = randomUUID();
  expect((await test.other.request('GET', path.presence)).status).toBe(404);
  expect((await test.other.request('PUT', path.viewer(first))).status).toBe(404);

  const other = await test.other.json<Me>('GET', '/api/auth/me');
  await test.db
    .insertInto('session_collaborators')
    .values({ session_id: session.id, user_id: other.id, added_by: owner.id })
    .execute();
  expect((await test.other.request('PUT', path.viewer(first))).status).toBe(204);
  expect((await presence(test.other, path.presence)).viewers.map(({ userId }) => userId)).toEqual([
    other.id,
  ]);
  await test.db
    .deleteFrom('session_collaborators')
    .where('session_id', '=', session.id)
    .where('user_id', '=', other.id)
    .execute();
  expect((await test.other.request('GET', path.presence)).status).toBe(404);

  expect((await test.api.request('PUT', path.viewer(first))).status).toBe(204);
  expect((await test.api.request('PUT', path.viewer(second))).status).toBe(204);
  const visible = await presence(test.api, path.presence);
  expect(visible.viewers.map(({ userId }) => userId)).toEqual([owner.id]);

  expect((await test.api.request('DELETE', path.viewer(first))).status).toBe(204);
  expect((await presence(test.api, path.presence)).viewers).toEqual(visible.viewers);
  await test.db
    .updateTable('session_viewers')
    .set({ expires_at: new Date(0) })
    .where('session_id', '=', session.id)
    .execute();
  expect((await presence(test.api, path.presence)).viewers).toEqual([]);
});

it('serializes competing writers and gates prompts and settings until release or expiry', async () => {
  const { owner, collaborator, session, path, runner } = await sharedSession();
  const ownerPage = randomUUID();
  const collaboratorPage = randomUUID();
  const claims = await Promise.all([
    test.api.request('PUT', path.lease(ownerPage)),
    test.other.request('PUT', path.lease(collaboratorPage)),
  ]);
  expect(claims.map(({ status }) => status).sort()).toEqual([200, 409]);
  const ownerWins = claims[0].status === 200;
  const holder = ownerWins ? test.api : test.other;
  const waiting = ownerWins ? test.other : test.api;
  const holderPage = ownerWins ? ownerPage : collaboratorPage;
  const waitingPage = ownerWins ? collaboratorPage : ownerPage;
  const holderId = ownerWins ? owner.id : collaborator.id;
  const first = (await presence(holder, path.presence)).lease;
  expect(first).toMatchObject({ userId: holderId, active: true });
  await test.db
    .updateTable('session_composer_leases')
    .set({ expires_at: new Date(Date.now() + 10_000) })
    .where('session_id', '=', session.id)
    .execute();
  const renewed = SessionPresenceSchema.parse(
    await holder.json('PUT', path.lease(holderPage)),
  ).lease;
  expect(renewed?.expiresAt).toBeDefined();
  expect(Date.parse(renewed!.expiresAt)).toBeGreaterThan(Date.now() + 20_000);

  for (const [suffix, body] of [
    ['/prompts', { text: 'wait for the lease' }],
    ['/config', { model: 'fake' }],
  ] as const) {
    const blocked = await waiting.request('POST', `${path.session}${suffix}`, body);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({
      code: 'composer_leased',
      holderName: first?.name,
    });
  }
  expect((await holder.request('POST', `${path.session}/prompts`, { text: 'holder' })).status).toBe(
    202,
  );
  expect(await runner.nextCommand('session.prompt')).toMatchObject({ authorId: holderId });
  expect((await holder.request('DELETE', path.lease(holderPage))).status).toBe(204);
  expect(
    (await waiting.request('POST', `${path.session}/prompts`, { text: 'released' })).status,
  ).toBe(202);
  expect(await runner.nextCommand('session.prompt')).toMatchObject({ text: 'released' });

  expect((await holder.request('PUT', path.lease(holderPage))).status).toBe(200);
  await test.db
    .updateTable('session_composer_leases')
    .set({ expires_at: new Date(0) })
    .where('session_id', '=', session.id)
    .execute();
  expect(await presence(waiting, path.presence)).toMatchObject({
    canTakeOver: true,
    lease: { active: false },
  });
  expect((await waiting.request('POST', `${path.session}/config`, { model: 'fake' })).status).toBe(
    202,
  );
  expect(await runner.nextCommand('session.configure')).toMatchObject({ model: 'fake' });
  expect((await waiting.request('POST', path.takeover(waitingPage))).status).toBe(200);
});

it('rejects account selection while another writer holds the composer lease', async () => {
  const { collaborator, path } = await sharedSession();
  expect((await test.other.request('PUT', path.lease(randomUUID()))).status).toBe(200);
  const lease = (await presence(test.api, path.presence)).lease;
  expect(lease).toMatchObject({ userId: collaborator.id, active: true });

  const blocked = await test.api.request('PUT', `${path.session}/agent-account`, {
    accountId: null,
  });
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toMatchObject({
    code: 'composer_leased',
    holderName: lease?.name,
  });
});

it('treats takeovers without another live holder as unaudited claims', async () => {
  const { owner, session, path } = await sharedSession();
  const ownerPage = randomUUID();
  const claim = () => test.api.request('POST', path.takeover(ownerPage));

  expect((await claim()).status).toBe(200);
  expect((await claim()).status).toBe(200);
  expect((await test.api.request('DELETE', path.lease(ownerPage))).status).toBe(204);
  expect((await test.other.request('PUT', path.lease(randomUUID()))).status).toBe(200);
  await test.db
    .updateTable('session_composer_leases')
    .set({ expires_at: new Date(0) })
    .where('session_id', '=', session.id)
    .execute();
  expect((await claim()).status).toBe(200);
  expect((await presence(test.api, path.presence)).lease).toMatchObject({
    userId: owner.id,
    active: true,
  });
  expect(
    await test.db
      .selectFrom('audit_events')
      .select('id')
      .where('action', '=', 'session.composer_takeover')
      .where('target_id', '=', session.id)
      .execute(),
  ).toEqual([]);
});

it('lets the owner take over immediately and audits the previous holder', async () => {
  const { owner, collaborator, session, path } = await sharedSession();
  const ownerPage = randomUUID();
  const collaboratorPage = randomUUID();
  expect((await test.api.request('PUT', path.lease(ownerPage))).status).toBe(200);
  expect((await presence(test.other, path.presence)).canTakeOver).toBe(false);
  expect((await test.other.request('POST', path.takeover(collaboratorPage))).status).toBe(409);
  expect((await test.api.request('DELETE', path.lease(ownerPage))).status).toBe(204);
  expect((await test.other.request('PUT', path.lease(collaboratorPage))).status).toBe(200);
  expect((await presence(test.api, path.presence)).canTakeOver).toBe(true);
  expect((await test.api.request('POST', path.takeover(ownerPage))).status).toBe(200);
  expect((await test.other.request('DELETE', path.viewer(collaboratorPage))).status).toBe(204);
  expect((await presence(test.api, path.presence)).lease).toMatchObject({
    userId: owner.id,
    active: true,
  });
  const audit = await test.db
    .selectFrom('audit_events')
    .selectAll()
    .where('action', '=', 'session.composer_takeover')
    .where('target_id', '=', session.id)
    .executeTakeFirstOrThrow();
  expect(audit).toMatchObject({
    outcome: 'success',
    metadata: { previousUserId: collaborator.id },
  });
});

it('does not create or enforce a lease for a single writer', async () => {
  const session = await createSession(test.api);
  const { runner } = await attach(test, session, ['session.configure']);
  await runner.emit(session.id, 2, READY);
  const path = paths(session.id);
  const result = await test.api.json('PUT', path.lease(randomUUID()));
  expect(result).toMatchObject({ sharedComposer: false, lease: null });
  expect(
    await test.db
      .selectFrom('session_composer_leases')
      .select('session_id')
      .where('session_id', '=', session.id)
      .executeTakeFirst(),
  ).toBeUndefined();
  expect(
    (await test.api.request('POST', `${path.session}/prompts`, { text: 'single writer' })).status,
  ).toBe(202);
  expect((await test.api.request('POST', `${path.session}/config`, { model: 'fake' })).status).toBe(
    202,
  );
});

it('streams only refresh signals and closes on sign-out or session deletion', async () => {
  const session = await createSession(test.api);
  const path = paths(session.id);
  const secondLogin = new ApiClient(test.server.url);
  expect((await secondLogin.login()).status).toBe(200);
  const open = async (client: ApiClient) => {
    const response = await fetch(`${client.baseUrl}${path.presence}/stream`, {
      headers: { cookie: client.cookieHeader },
      signal: AbortSignal.timeout(25_000),
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const frame = await reader.read();
    const bytes: unknown = frame.value;
    if (!(bytes instanceof Uint8Array)) throw new Error('Expected presence refresh bytes');
    expect(new TextDecoder().decode(bytes)).toBe('event: refresh\ndata: {}\n\n');
    return reader;
  };
  const signedOut = await open(secondLogin);
  const deleted = await open(test.api);
  try {
    expect((await secondLogin.request('POST', '/api/auth/logout')).status).toBe(204);
    expect((await signedOut.read()).done).toBe(true);
    expect(
      (await test.db.deleteFrom('sessions').where('id', '=', session.id).executeTakeFirst())
        .numDeletedRows,
    ).toBe(1n);
    while (!(await deleted.read()).done) {
      // The other authenticated stream may have sent a keepalive before deletion.
    }
  } finally {
    await Promise.all([signedOut.cancel(), deleted.cancel()]);
  }
});
