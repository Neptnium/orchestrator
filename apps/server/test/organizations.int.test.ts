import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  type AttachmentRef,
  type AuditEventPage,
  type Automation,
  type CreatedInvitation,
  type CreatedPersonalToken,
  type Cue,
  type DataSettings,
  DEFAULT_ORGANIZATION_NAME,
  DEFAULT_ORGANIZATION_SLUG,
  MAX_PENDING_INVITATIONS,
  type Me,
  OrganizationApiErrorSchema,
  type OrchestratorHome,
  type OrganizationRole,
  type OrganizationSummary,
  type Project,
  type ProjectAccess,
  ROUTE_ACCESS,
  PREVIEW_GRANT_PATH,
  runnerAttachmentPath,
  type SessionDetail,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import WebSocket from 'ws';
import { isViewerStreamPath } from '../src/browser/viewer-request.js';
import { hashToken, randomToken } from '../src/common/crypto.js';
import { DataRetentionWorker } from '../src/data-lifecycle/data-retention.js';
import { DATABASE, type Db } from '../src/db/database.js';
import type { RunningServer } from '../src/server.js';
import {
  ADMIN_EMAIL,
  ApiClient,
  createTestDatabase,
  FakeRunner,
  ProjectSseReader,
  SseReader,
  startTestServer,
  waitForSandboxStart,
  StubSandboxProvider,
  testConfig,
  waitFor,
} from './harness.js';

const PASSWORD = 'invitation-fixture-password';
const sandboxes = new StubSandboxProvider();
let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
let server: RunningServer;
let closeServer: (() => Promise<void>) | undefined;
let db: Db;
let owner: ApiClient;
let defaultOrg: string;
let blobDir: string | undefined;

beforeAll(async () => {
  database = await createTestDatabase();
  const config = testConfig(database.url);
  blobDir = config.blob.dir;
  server = await startTestServer(config, sandboxes);
  closeServer = () => server.close();
  db = server.app.get<Db>(DATABASE);
  owner = new ApiClient(server.url);
  expect((await owner.login()).status).toBe(200);
  const account = await owner.json<Me>('GET', '/api/auth/me');
  defaultOrg = account.currentOrganization?.id ?? '';
  expect(account).toMatchObject({
    email: ADMIN_EMAIL,
    admin: true,
    currentOrganization: {
      name: DEFAULT_ORGANIZATION_NAME,
      slug: DEFAULT_ORGANIZATION_SLUG,
      role: 'owner',
    },
  });
});

beforeEach(async () => {
  await db.deleteFrom('login_attempts').execute();
});

afterAll(async () => {
  await closeServer?.();
  await database?.drop();
  if (blobDir !== undefined) await rm(blobDir, { recursive: true, force: true });
});

async function finishOrganizationDeletion(...ids: string[]): Promise<void> {
  await db
    .updateTable('organizations')
    .set({ delete_at: sql<Date>`now() - interval '1 minute'` })
    .where('id', 'in', ids)
    .execute();
  await server.app.get(DataRetentionWorker).sweep();
}

async function org(name: string = randomUUID()): Promise<OrganizationSummary> {
  return owner.json('POST', '/api/organizations', { name });
}

function invite(
  id: string,
  role: OrganizationRole,
  email = `${randomUUID()}@example.test`,
): Promise<CreatedInvitation> {
  return owner.json('POST', `/api/organizations/${id}/invitations`, { email, role });
}

async function member(role: OrganizationRole, id: string): Promise<{ api: ApiClient; me: Me }> {
  const invitation = await invite(id, role);
  const api = new ApiClient(server.url);
  const me = await api.json<Me>('POST', '/api/invitations/register', {
    token: invitation.token,
    password: PASSWORD,
  });
  expect((await api.login(invitation.email, PASSWORD)).status).toBe(200);
  return { api, me };
}

async function error(response: Promise<Response>, status: number, code: string): Promise<void> {
  const result = await response;
  expect(result.status).toBe(status);
  expect(OrganizationApiErrorSchema.parse(await result.json())).toMatchObject({
    statusCode: status,
    code,
  });
}

it('keeps the registered Nest routes and authorization table in sync', () => {
  interface RouteLayer {
    route?: { path: string; methods: Record<string, boolean> };
  }
  const express = server.app.getHttpAdapter().getInstance() as { router: { stack: RouteLayer[] } };
  const outside = new Set([
    'GET /api/health',
    'GET /api/setup',
    'POST /api/setup',
    'POST /api/auth/login',
    'POST /api/auth/logout',
    'GET /api/auth/sso',
    'POST /api/auth/sso/:slug/start',
    'GET /api/auth/sso/:slug/callback',
    'POST /api/egress/decisions',
    'POST /api/webhooks/github',
    'POST /api/webhooks/github/:id',
    'POST /api/webhooks/slack/interactions',
    'POST /api/runner/agent-logins/:id/prompt',
    'POST /api/runner/agent-logins/:id/code',
    'POST /api/runner/agent-logins/:id/result',
    'POST /api/runner/sessions/:id/artifacts',
    'POST /api/runner/sessions/:sessionId/environment',
    'POST /api/runner/sessions/:sessionId/agent-credential',
    'GET /api/runner/sessions/:sessionId/attachments/:attachmentId',
    'POST /api/runner/sessions/:sessionId/git-credential',
  ]);
  const actual = express.router.stack.flatMap(({ route }) =>
    route === undefined
      ? []
      : Object.keys(route.methods).map((method) => `${method.toUpperCase()} ${route.path}`),
  );
  for (const excluded of outside) expect(actual).toContain(excluded);
  // Liveness, readiness and metrics probes have their own admission rules.
  const probes = new Set(['GET /api/health/live', 'GET /api/health/ready', 'GET /api/metrics']);
  const stream = '/api/sessions/:id/browser/stream';
  expect(isViewerStreamPath(stream.replace(':id', randomUUID()))).toBe(true);
  expect(
    [
      ...actual.filter((route) => !outside.has(route) && !probes.has(route)),
      `GET ${stream}`,
      `GET ${PREVIEW_GRANT_PATH}`,
      'ALL /*previewPath',
    ].sort(),
  ).toEqual(ROUTE_ACCESS.map(({ method, path }) => `${method} ${path}`).sort());
});

it('creates unique slugs, keeps them on rename, and restricts project access even for instance admins', async () => {
  const left = await org('Équipe locale');
  const right = await org('Équipe locale');
  expect([left.slug, right.slug]).toEqual(['equipe-locale', 'equipe-locale-2']);
  await error(
    owner.request('POST', '/api/organizations', { name: 'Another', slug: left.slug }),
    409,
    'slug_taken',
  );
  expect(
    await owner.json('PATCH', `/api/organizations/${left.id}`, { name: 'Renamed' }),
  ).toMatchObject({ name: 'Renamed', slug: left.slug });
  await error(
    owner.request('PATCH', `/api/organizations/${left.id}`, { slug: right.slug }),
    409,
    'slug_taken',
  );

  const { api, me } = await member('owner', left.id);
  await error(
    api.request('POST', '/api/organizations', { name: 'Forbidden' }),
    403,
    'instance_admin_required',
  );
  await error(api.request('GET', '/api/instance/organizations'), 403, 'instance_admin_required');
  const project = await api.json<Project>('POST', '/api/projects', {
    name: 'Private',
    repoUrl: 'https://example.test/team/repo',
  });
  expect(project.organizationId).toBe(left.id);
  await api.json('DELETE', `/api/organizations/${left.id}`, undefined, [204]);
  expect(
    (await api.json<DataSettings>('GET', `/api/organizations/${left.id}/data`)).deleteAt,
  ).not.toBeNull();
  await api.json('DELETE', `/api/organizations/${left.id}/data/deletion`, undefined, [204]);
  await api.json(
    'DELETE',
    `/api/organizations/${left.id}/members/${(await owner.json<Me>('GET', '/api/auth/me')).id}`,
    undefined,
    [204],
  );
  await error(owner.request('GET', `/api/projects/${project.id}`), 404, 'not_found');
  await error(owner.request('GET', `/api/projects?organizationId=${left.id}`), 404, 'not_found');
  expect(await owner.json('GET', `/api/organizations/${left.id}`)).toMatchObject({
    role: null,
    memberCount: 1,
  });
  expect(await owner.json('GET', `/api/organizations/${left.id}/members`)).toMatchObject([
    { userId: me.id, role: 'owner' },
  ]);
  expect(await owner.json('GET', '/api/instance/organizations')).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: left.id, role: null })]),
  );
  await owner.json('DELETE', `/api/organizations/${right.id}`, undefined, [204]);
  await finishOrganizationDeletion(right.id);
  await error(owner.request('GET', `/api/organizations/${right.id}`), 404, 'not_found');
});

it('serializes owner departures and falls back to the oldest remaining membership', async () => {
  const first = await org();
  const second = await org();
  const { api, me } = await member('owner', first.id);
  const extra = await invite(second.id, 'viewer', me.email);
  const switched = await api.json<Me>('POST', '/api/invitations/accept', { token: extra.token });
  expect(switched.currentOrganization?.id).toBe(second.id);
  await error(
    api.request('PUT', '/api/auth/me/organization', { organizationId: defaultOrg }),
    404,
    'not_found',
  );
  expect(
    await api.json('PUT', '/api/auth/me/organization', { organizationId: first.id }),
  ).toMatchObject({ currentOrganization: { id: first.id, role: 'owner' } });
  const result = await Promise.all(
    [owner, api].map((client) => client.request('POST', `/api/organizations/${first.id}/leave`)),
  );
  expect(result.map(({ status }) => status).sort()).toEqual([204, 409]);
  expect(await result.find(({ status }) => status === 409)?.json()).toMatchObject({
    code: 'last_owner',
  });
  const remaining = await owner.json<Array<{ userId: string; role: string }>>(
    'GET',
    `/api/organizations/${first.id}/members`,
  );
  expect(remaining).toHaveLength(1);
  const last = remaining[0]?.userId ?? '';
  await error(
    owner.request('PATCH', `/api/organizations/${first.id}/members/${last}`, { role: 'member' }),
    409,
    'last_owner',
  );
  await error(
    owner.request('DELETE', `/api/organizations/${first.id}/members/${last}`),
    409,
    'last_owner',
  );
  await owner.json('DELETE', `/api/organizations/${first.id}`, undefined, [204]);
  await finishOrganizationDeletion(first.id);
  expect(await api.json('GET', '/api/auth/me')).toMatchObject({
    currentOrganization: { id: second.id },
  });
  await owner.json('DELETE', `/api/organizations/${second.id}`, undefined, [204]);
  await finishOrganizationDeletion(second.id);
  expect(await api.json('GET', '/api/auth/me')).toMatchObject({ currentOrganization: null });
});

it('selects a surviving membership when two of the account’s organizations are deleted concurrently', async () => {
  const oldest = await org();
  const next = await org();
  const last = await org();
  const { api, me } = await member('viewer', oldest.id);
  for (const organization of [last, next]) {
    const invitation = await invite(organization.id, 'viewer', me.email);
    await api.json('POST', '/api/invitations/accept', { token: invitation.token });
  }
  expect(await api.json('GET', '/api/auth/me')).toMatchObject({
    currentOrganization: { id: next.id },
  });
  await Promise.all(
    [next, last].map(({ id }) =>
      owner.json('DELETE', `/api/organizations/${id}`, undefined, [204]),
    ),
  );
  await finishOrganizationDeletion(next.id, last.id);
  expect(await api.json('GET', '/api/auth/me')).toMatchObject({
    currentOrganization: { id: oldest.id },
  });
});

it('issues one-time hashed invitations and checks expiry, account, and email errors in order', async () => {
  const target = await org();
  const invited = await invite(target.id, 'member');
  const { token, email } = invited;
  expect(new URL(invited.url).hash).toBe(`#${token}`);
  const stored = await db
    .selectFrom('organization_invitations')
    .selectAll()
    .where('id', '=', invited.id)
    .executeTakeFirstOrThrow();
  expect(stored.token_hash).toBe(hashToken(token));
  const listed = await owner.json<Array<Record<string, unknown>>>(
    'GET',
    `/api/organizations/${target.id}/invitations`,
  );
  expect(listed).toMatchObject([{ id: invited.id, status: 'pending' }]);
  expect(listed[0]).not.toHaveProperty('token');
  expect(listed[0]).not.toHaveProperty('tokenHash');
  expect(listed[0]).not.toHaveProperty('url');
  expect(await owner.json('POST', '/api/invitations/preview', { token })).toMatchObject({
    email,
    accountExists: false,
  });
  await error(
    owner.request('POST', '/api/invitations/accept', { token }),
    403,
    'invitation_email_mismatch',
  );
  const attempts = await Promise.all(
    [1, 2].map(() =>
      owner.request('POST', '/api/invitations/register', { token, password: PASSWORD }),
    ),
  );
  expect(attempts.map(({ status }) => status).sort()).toEqual([200, 410]);
  expect(attempts.find(({ status }) => status === 200)?.headers.get('set-cookie')).toContain(
    'HttpOnly',
  );
  expect(await attempts.find(({ status }) => status === 410)?.json()).toMatchObject({
    code: 'invitation_used',
  });
  await error(
    owner.request('POST', `/api/organizations/${target.id}/invitations`, { email, role: 'viewer' }),
    409,
    'already_member',
  );

  const other = await org();
  const first = await invite(other.id, 'viewer', email);
  const second = await invite(other.id, 'member', email);
  await error(
    owner.request('POST', '/api/invitations/preview', { token: first.token }),
    410,
    'invitation_revoked',
  );
  expect(
    await owner.json('POST', '/api/invitations/preview', { token: second.token }),
  ).toMatchObject({ accountExists: true });
  await error(
    owner.request('POST', '/api/invitations/register', { token: second.token, password: PASSWORD }),
    409,
    'account_exists',
  );
  await db
    .updateTable('organization_invitations')
    .set({ expires_at: sql<Date>`now() - interval '1 second'` })
    .where('id', '=', second.id)
    .execute();
  await error(
    owner.request('POST', '/api/invitations/accept', { token: second.token }),
    410,
    'invitation_expired',
  );
  await error(
    owner.request('POST', '/api/invitations/preview', { token: randomToken() }),
    404,
    'invitation_not_found',
  );
  await error(
    owner.request('POST', '/api/invitations/preview', { token: randomToken() }),
    404,
    'invitation_not_found',
  );
  const limited = await owner.request('POST', '/api/invitations/preview', { token: randomToken() });
  expect(limited.status).toBe(429);
  expect(limited.headers.get('retry-after')).toBe('60');
});

it('protects owner invitations from admins, including replacement, and makes revocation repeatable', async () => {
  const target = await org();
  const { api } = await member('admin', target.id);
  const pending = await invite(target.id, 'owner');
  const list = `/api/organizations/${target.id}/invitations`;
  await error(api.request('DELETE', `${list}/${pending.id}`), 403, 'role_required');
  await error(
    api.request('POST', list, { email: pending.email, role: 'viewer' }),
    403,
    'role_required',
  );
  expect(
    await owner.json('POST', '/api/invitations/preview', { token: pending.token }),
  ).toMatchObject({ role: 'owner' });
  await owner.json('DELETE', `${list}/${pending.id}`, undefined, [204]);
  await owner.json('DELETE', `${list}/${pending.id}`, undefined, [204]);
  await error(
    owner.request('POST', '/api/invitations/preview', { token: pending.token }),
    410,
    'invitation_revoked',
  );
});

it('shares project work with members, blocks viewer writes and raw reads, and closes open streams on removal', async () => {
  const target = await org();
  const { api, me } = await member('viewer', target.id);
  const project = await owner.json<Project>('POST', '/api/projects', {
    name: 'Shared',
    repoUrl: 'https://example.test/team/repo',
    organizationId: target.id,
  });
  const session = await owner.json<SessionDetail>('POST', '/api/sessions', {
    name: 'Shared session',
    projectId: project.id,
  });
  const projectPath = `/api/projects/${project.id}`;
  const sessionPath = `/api/sessions/${session.id}`;
  expect(await api.json('GET', '/api/projects')).toMatchObject([
    { id: project.id, organizationId: target.id },
  ]);
  expect(await api.json('GET', '/api/sessions')).toMatchObject([{ id: session.id }]);
  expect(await api.json('GET', sessionPath)).toMatchObject({ id: session.id });
  for (const [method, path, body] of [
    ['PATCH', projectPath, { name: 'Changed' }],
    ['POST', '/api/sessions', { name: 'New', projectId: project.id }],
    ['POST', `${sessionPath}/prompts`, { text: 'Start' }],
    ['PATCH', sessionPath, { title: 'Changed' }],
    ['DELETE', sessionPath, undefined],
    ['GET', `${sessionPath}/workspace/tree`, undefined],
    ['GET', `${projectPath}/environment`, undefined],
    ['POST', `${sessionPath}/browser/commands`, {}],
  ] as const) {
    await error(api.request(method, path, body), 403, 'role_required');
  }
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(owner, session.id);
  const runner = new FakeRunner(server.url, sandboxId, sandboxes.tokenOf(sandboxId));
  await runner.connect([], ['browser']);
  const sessionStream = new SseReader();
  const projectStream = new ProjectSseReader();
  try {
    await sessionStream.open(`${server.url}${sessionPath}/stream`, api.cookieHeader);
    await projectStream.open(`${server.url}${projectPath}/stream`, api.cookieHeader);
    const change = `/api/organizations/${target.id}/members/${me.id}`;
    await owner.json('PATCH', change, { role: 'member' });
    expect(await api.json('PATCH', sessionPath, { title: 'Member edit' })).toMatchObject({
      title: 'Member edit',
    });
    const ws = new WebSocket(server.url.replace(/^http/, 'ws') + `${sessionPath}/browser/stream`, {
      headers: { cookie: api.cookieHeader, origin: server.url },
    });
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      const start = await waitFor(
        () =>
          runner.received.find(
            (message) =>
              message.type === 'browser.request' && message.request.op === 'screencast_start',
          ),
        'browser start',
      );
      if (start.type !== 'browser.request') throw new Error('Expected browser request');
      runner.send({
        type: 'browser.response',
        requestId: start.requestId,
        sessionId: session.id,
        result: { status: 'ok' },
      });
      const closed = new Promise<number>((resolve) => ws.once('close', resolve));
      await owner.json('PATCH', change, { role: 'viewer' });
      expect(await closed).toBe(1008);
    } finally {
      ws.terminate();
    }
    await owner.json('DELETE', change, undefined, [204]);
    await waitFor(
      () => Promise.resolve(sessionStream.ended && projectStream.ended ? true : undefined),
      'both streams ended',
    );
    await error(api.request('GET', sessionPath), 404, 'not_found');
    expect(await owner.json('GET', sessionPath)).toMatchObject({ id: session.id });
  } finally {
    await sessionStream.close();
    await projectStream.close();
    await runner.close();
  }
});

it('serves attachments from another project member only after the session prompt references them', async () => {
  const target = await org();
  const { api } = await member('member', target.id);
  const project = await owner.json<Project>('POST', '/api/projects', {
    name: 'Shared attachments',
    repoUrl: 'https://example.test/team/repo',
    organizationId: target.id,
  });
  const session = await owner.json<SessionDetail>('POST', '/api/sessions', {
    name: 'Shared session',
    projectId: project.id,
  });
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(owner, session.id);
  const runnerToken = sandboxes.tokenOf(sandboxId);
  const runner = new FakeRunner(server.url, sandboxId, runnerToken);
  try {
    await runner.connect([], ['prompt.attachments']);
    await runner.nextCommand('session.attach');
    const bytes = 'Uploaded by the project member';
    const upload = await fetch(`${server.url}/api/attachments`, {
      method: 'POST',
      headers: {
        cookie: api.cookieHeader,
        'content-type': 'application/octet-stream',
        'x-attachment-name': 'shared.txt',
      },
      body: bytes,
    });
    expect(upload.status).toBe(201);
    const attachment = (await upload.json()) as AttachmentRef;
    const download = () =>
      fetch(`${server.url}${runnerAttachmentPath(session.id, attachment.id)}`, {
        headers: { authorization: `Bearer ${runnerToken}` },
      });
    await error(download(), 404, 'not_found');

    await api.json('POST', `/api/sessions/${session.id}/prompts`, {
      text: 'Read my attachment',
      attachmentIds: [attachment.id],
    });
    expect(await runner.nextCommand('session.prompt')).toMatchObject({
      attachments: [attachment],
    });
    const response = await download();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(bytes);
  } finally {
    await runner.close();
  }
});

it('keeps permanent orchestrator conversations and archives private within a shared project', async () => {
  const target = await org();
  const { api } = await member('member', target.id);
  const project = await owner.json<Project>('POST', '/api/projects', {
    name: 'Shared project with personal conversations',
    repoUrl: 'https://example.test/team/repo',
    organizationId: target.id,
  });
  const path = `/api/projects/${project.id}/orchestrator`;
  const first = await owner.json<OrchestratorHome>('POST', `${path}/open`, {});
  const second = await api.json<OrchestratorHome>('POST', `${path}/open`, {});
  expect(first.session).not.toBeNull();
  expect(second.session).not.toBeNull();
  expect(first.session?.id).not.toBe(second.session?.id);
  await error(api.request('GET', `/api/sessions/${first.session?.id ?? ''}`), 404, 'not_found');
  const replacement = await api.json<OrchestratorHome>('POST', `${path}/clear`, {
    sessionId: second.session?.id,
  });
  expect(replacement.session?.id).not.toBe(second.session?.id);
  expect(await api.json('GET', `${path}/archive`)).toMatchObject([
    { sessionId: second.session?.id },
  ]);
  expect(await owner.json('GET', `${path}/archive`)).toEqual([]);
  expect(await owner.json('GET', path)).toMatchObject({ session: { id: first.session?.id } });
});

it('enforces current organization roles for scoped tokens on requests and open streams', async () => {
  const target = await org();
  const { api, me } = await member('admin', target.id);
  const project = await owner.json<Project>('POST', '/api/projects', {
    name: 'Bearer stream',
    repoUrl: 'https://example.test/team/repo',
    organizationId: target.id,
  });
  const path = `/api/projects/${project.id}`;
  const token = await api.json<CreatedPersonalToken>('POST', '/api/auth/tokens', {
    name: 'Project editor',
    scopes: ['project.read', 'project.settings.edit'],
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  });
  const headers = { authorization: `Bearer ${token.token}` };
  const bearer = new ApiClient(server.url);
  expect((await bearer.request('GET', path, undefined, headers)).status).toBe(200);
  expect((await bearer.request('PATCH', path, { name: 'Allowed edit' }, headers)).status).toBe(200);
  await owner.json('PATCH', `/api/organizations/${target.id}/members/${me.id}`, { role: 'viewer' });
  await error(
    bearer.request('PATCH', path, { name: 'Viewer edit' }, headers),
    403,
    'role_required',
  );
  expect((await bearer.request('GET', path, undefined, headers)).status).toBe(200);
  const stream = await fetch(`${server.url}${path}/stream`, {
    headers,
    signal: AbortSignal.timeout(10_000),
  });
  expect(stream.status).toBe(200);
  await owner.json('DELETE', `/api/organizations/${target.id}/members/${me.id}`, undefined, [204]);
  await stream.text();
  await error(bearer.request('GET', path, undefined, headers), 404, 'not_found');
});

it('hides private project resources on every project and session route', async () => {
  const target = await org();
  const { api } = await member('member', target.id);
  const project = await owner.json<Project>('POST', '/api/projects', {
    name: 'Private route sweep',
    repoUrl: 'https://example.test/team/private-repo',
    organizationId: target.id,
    visibility: 'private',
  });
  const session = await owner.json<SessionDetail>('POST', '/api/sessions', {
    name: 'Private session',
    projectId: project.id,
  });
  const cue = randomUUID();
  const automation = randomUUID();
  const review = randomUUID();
  const artifact = randomUUID();
  const me = await owner.json<Me>('GET', '/api/auth/me');
  await db
    .insertInto('cues')
    .values({
      id: cue,
      project_id: project.id,
      name: 'Sweep cue',
      kind: 'prompt',
      body: 'Check the work',
      description: null,
    })
    .execute();
  await db
    .insertInto('automations')
    .values({
      id: automation,
      project_id: project.id,
      created_by: me.id,
      name: 'Sweep automation',
      cron: '0 12 * * *',
      time_zone: 'UTC',
      event_trigger: null,
      prompt: 'Check the work',
      agent: JSON.stringify({ driver: 'fake' }),
      enabled: false,
    })
    .execute();
  await db
    .insertInto('review_runs')
    .values({
      id: review,
      session_id: session.id,
      pull_request_number: 1,
      pull_request_title: 'Sweep review',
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
  await db
    .insertInto('artifacts')
    .values({
      id: artifact,
      session_id: session.id,
      request_id: randomUUID(),
      name: 'sweep.txt',
      media_type: 'text/plain',
      size: 1,
      sha256: 'a'.repeat(64),
    })
    .execute();

  const ids = {
    project: project.id,
    project_scope: project.id,
    session: session.id,
    sandbox: session.sandboxId ?? '',
    cue,
    automation,
    review,
    artifact,
  };
  for (const route of ROUTE_ACCESS) {
    // The preview suite exercises routes on the separate preview listener.
    if (route.origin === 'preview') continue;
    const { method, resolver } = route;
    let path = route.path;
    let body: unknown = method === 'GET' ? undefined : {};
    let status = 404;
    let code = 'not_found';
    if (resolver in ids) {
      const id = ids[resolver as keyof typeof ids];
      path = path.replace(/:(?:id|scope|sessionId)\b/, id);
    } else if (resolver === 'body_project') {
      body = { projectId: project.id };
    } else if (resolver === 'project_filter' || resolver === 'artifact_filter') {
      path += `?projectId=${project.id}`;
    } else if (resolver === 'runner_token') {
      path = path.replace(':sessionId', session.id);
      status = 401;
    } else if (route.action === 'budgets.read' || route.action === 'budgets.manage') {
      path = path
        .replace(':id', target.id)
        .replace(':scopeId', project.id)
        .replace(':scope', 'project');
      status = 403;
      code = 'role_required';
    } else {
      continue;
    }
    path = path.replace(/:\w+/g, (parameter) => (parameter === ':seq' ? '1' : randomUUID()));
    if (route.path.endsWith('/browser/stream')) {
      const status = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(server.url.replace(/^http/, 'ws') + path, {
          headers: { cookie: api.cookieHeader, origin: server.url },
        });
        ws.once('unexpected-response', (request, response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
          request.destroy();
        });
        ws.once('error', reject);
        ws.once('open', () => {
          ws.terminate();
          reject(new Error('Private browser upgrade unexpectedly succeeded'));
        });
      });
      expect(status, path).toBe(404);
      continue;
    }
    const response = await api.request(method, path, body);
    expect(response.status, `${method} ${route.path}`).toBe(status);
    if (resolver !== 'runner_token') {
      expect(await response.json(), `${method} ${route.path}`).toMatchObject({ code });
    } else {
      await response.body?.cancel();
    }
  }
  await error(api.request('GET', `/api/artifacts?sessionId=${session.id}`), 404, 'not_found');
  for (const path of ['/api/projects', '/api/sessions', '/api/automations']) {
    expect(await api.json('GET', path), path).toEqual([]);
  }
  expect(await api.json('GET', '/api/artifacts')).toEqual({ artifacts: [], hasMore: false });
});

it('keeps admins and the creator in control, revokes selected members, and preserves their work', async () => {
  const target = await org();
  const creator = await member('admin', target.id);
  const admin = await member('admin', target.id);
  const selected = await member('member', target.id);
  const outsider = await member('member', defaultOrg);
  const project = await creator.api.json<Project>('POST', '/api/projects', {
    name: 'Selected project',
    repoUrl: 'https://example.test/team/selected-repo',
  });
  expect(project.visibility).toBe('public');
  const path = `/api/projects/${project.id}`;
  const access = `${path}/access`;
  await owner.json('PATCH', `/api/organizations/${target.id}/members/${creator.me.id}`, {
    role: 'member',
  });
  await error(
    selected.api.request('PATCH', access, { visibility: 'private' }),
    403,
    'role_required',
  );
  expect(
    (
      await creator.api.request('PATCH', access, {
        visibility: 'private',
        memberIds: [outsider.me.id],
      })
    ).status,
  ).toBe(400);
  expect(await creator.api.json('GET', path)).toMatchObject({ visibility: 'public' });
  const updated = await creator.api.json<ProjectAccess>('PATCH', access, {
    visibility: 'private',
    memberIds: [selected.me.id],
  });
  expect(updated).toMatchObject({
    visibility: 'private',
    creatorId: creator.me.id,
    canManage: true,
    members: [
      { userId: creator.me.id, addedBy: creator.me.id },
      { userId: selected.me.id, addedBy: creator.me.id },
    ],
  });
  await error(outsider.api.request('GET', path), 404, 'not_found');
  expect(await admin.api.json('GET', access)).toMatchObject({
    visibility: 'private',
    canManage: true,
  });

  const session = await selected.api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'Selected member work',
    projectId: project.id,
  });
  const sessionPath = `/api/sessions/${session.id}`;
  await waitForSandboxStart(owner, session.id);
  const token = await selected.api.json<CreatedPersonalToken>('POST', '/api/auth/tokens', {
    name: 'Private project reader',
    scopes: ['project.read'],
    expiresInDays: 1,
  });
  const headers = { authorization: `Bearer ${token.token}` };
  expect((await selected.api.request('GET', access, undefined, headers)).status).toBe(200);
  await db
    .insertInto('notifications')
    .values({
      id: randomUUID(),
      user_id: selected.me.id,
      session_id: session.id,
      project_id: project.id,
      type: 'needs_input',
      title: 'Private notification',
      description: 'Project name in message',
      context: 'Selected project',
      pull_request_number: null,
      pull_request_url: null,
      read_at: null,
      dedupe_key: 'project-access-test',
      request_seq: null,
    })
    .execute();
  await db
    .insertInto('usage_reports')
    .values({
      user_id: selected.me.id,
      session_id: session.id,
      project_id: project.id,
      driver: 'fake',
      account_label: 'Private usage',
      plan_label: null,
      meters: '[]',
      reported_at: new Date(),
      seq: 1,
    })
    .execute();
  expect(await selected.api.json('GET', '/api/notifications')).toMatchObject({
    total: 1,
    unreadCount: 1,
  });
  expect(await selected.api.json('GET', '/api/usage')).toMatchObject([
    { accountLabel: 'Private usage' },
  ]);

  const sessionStream = new SseReader();
  const projectStream = new ProjectSseReader();
  const notificationStream = new ProjectSseReader();
  const sandboxId = session.sandboxId ?? '';
  const scripted = new FakeRunner(server.url, sandboxId, sandboxes.tokenOf(sandboxId));
  let viewer: WebSocket | undefined;
  try {
    await scripted.connect([], ['browser']);
    await sessionStream.open(`${server.url}${sessionPath}/stream`, selected.api.cookieHeader);
    await projectStream.open(`${server.url}${path}/stream`, selected.api.cookieHeader);
    await notificationStream.open(
      `${server.url}/api/notifications/stream`,
      selected.api.cookieHeader,
    );
    await waitFor(
      () => notificationStream.of<{ total: number }>('snapshot').find(({ total }) => total === 1),
      'the selected member sees their notification',
    );
    const ws = new WebSocket(server.url.replace(/^http/, 'ws') + `${sessionPath}/browser/stream`, {
      headers: { cookie: selected.api.cookieHeader, origin: server.url },
    });
    viewer = ws;
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const browserClosed = new Promise<number>((resolve) => ws.once('close', resolve));
    const withoutMember = await admin.api.json<ProjectAccess>('PATCH', access, { memberIds: [] });
    expect(withoutMember.members).toEqual([updated.members[0]]);
    await waitFor(
      () => (sessionStream.ended && projectStream.ended ? true : undefined),
      'project and session streams close on project member removal',
    );
    expect(await browserClosed).toBe(1008);
    await waitFor(
      () => notificationStream.of<{ total: number }>('snapshot').find(({ total }) => total === 0),
      'the notification stream removes the inaccessible row and count',
    );
    await error(selected.api.request('GET', path, undefined, headers), 404, 'not_found');
    await error(selected.api.request('GET', sessionPath), 404, 'not_found');
    expect(await selected.api.json('GET', '/api/notifications')).toEqual({
      notifications: [],
      unreadCount: 0,
      total: 0,
      hasMore: false,
    });
    expect(await selected.api.json('GET', '/api/usage')).toEqual([]);
    const runner = new ApiClient(server.url);
    const runnerHeaders = { authorization: `Bearer ${sandboxes.tokenOf(session.sandboxId ?? '')}` };
    const env = await runner.request(
      'POST',
      `/api/runner/sessions/${session.id}/environment`,
      { requestId: randomUUID() },
      runnerHeaders,
    );
    expect(env.status).toBe(404);
    expect(await env.json()).toMatchObject({ code: 'not_found' });
    const git = await runner.request(
      'POST',
      `/api/runner/sessions/${session.id}/git-credential`,
      {
        requestId: randomUUID(),
        operation: 'fetch',
        repoUrl: project.repoUrl,
      },
      runnerHeaders,
    );
    expect(git.status).toBe(404);
    expect(await git.json()).toMatchObject({ code: 'not_found' });
    const admission = await runner.request(
      'POST',
      `/api/runner/sessions/${session.id}/turn-admission`,
      { commandId: randomUUID(), throughSeq: 0 },
      runnerHeaders,
    );
    expect(admission.status).toBe(404);
    expect(await admission.json()).toMatchObject({ message: 'Session not available' });
    expect(await admin.api.json('GET', sessionPath)).toMatchObject({ id: session.id });
    expect(await admin.api.json('POST', `${sessionPath}/stop`, {})).toMatchObject({
      id: session.id,
    });
    const audit = await admin.api.json<AuditEventPage>(
      'GET',
      `/api/audit/events?organizationId=${target.id}&action=project.access_update`,
    );
    expect(audit.events[0]).toMatchObject({
      action: 'project.access_update',
      metadata: { removed: [selected.me.id] },
    });
    await owner.json(
      'DELETE',
      `/api/organizations/${target.id}/members/${creator.me.id}`,
      undefined,
      [204],
    );
    await error(creator.api.request('GET', path), 404, 'not_found');
    const rejoin = await invite(target.id, 'member', creator.me.email);
    await creator.api.json('POST', '/api/invitations/accept', { token: rejoin.token });
    expect(await creator.api.json('GET', access)).toMatchObject({
      canManage: true,
      members: [{ userId: creator.me.id }],
    });
  } finally {
    viewer?.terminate();
    await scripted.close();
    await notificationStream.close();
    await sessionStream.close();
    await projectStream.close();
  }
});

it('lets organization admins read only their organization’s audit events and protects integration settings', async () => {
  const target = await org();
  const unrelated = await org();
  const admin = await member('admin', target.id);
  const viewer = await member('viewer', target.id);
  const createProject = (organizationId: string) =>
    owner.json<Project>('POST', '/api/projects', {
      name: 'Audited project',
      repoUrl: 'https://example.test/team/repo',
      organizationId,
    });
  const project = await createProject(target.id);
  const foreign = await createProject(unrelated.id);
  const path = `/api/projects/${project.id}`;
  for (const suffix of [
    '/issue-tracker',
    '/notifications/chat',
    '/sandbox-registry/ghcr.io',
    '/webhooks',
  ]) {
    await error(viewer.api.request('GET', `${path}${suffix}`), 403, 'role_required');
  }
  const { events } = await admin.api.json<AuditEventPage>('GET', '/api/audit/events');
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        action: 'project.create',
        organizationId: target.id,
        target: { kind: 'project', id: project.id },
      }),
    ]),
  );
  expect(events.some((event) => event.target.id === foreign.id)).toBe(false);
  expect(
    (await admin.api.request('GET', `/api/audit/events?organizationId=${unrelated.id}`)).status,
  ).toBe(403);
  expect((await viewer.api.request('GET', '/api/audit/events')).status).toBe(403);
});

const auditAutomation = {
  name: 'Audited schedule',
  prompt: 'Check the project',
  schedule: { cron: '0 6 * * *', timeZone: 'UTC' },
};

it('audits a viewer’s environment, automation and session writes refused by the guard', async () => {
  const target = await org();
  const { api, me } = await member('viewer', target.id);
  const project = await owner.json<Project>('POST', '/api/projects', {
    name: 'Audited refusals',
    repoUrl: 'https://example.test/team/repo',
    organizationId: target.id,
  });
  const projectPath = `/api/projects/${project.id}`;
  const automation = await owner.json<Automation>(
    'POST',
    `${projectPath}/automations`,
    auditAutomation,
  );
  const session = await owner.json<SessionDetail>('POST', '/api/sessions', {
    name: 'Audited session',
    projectId: project.id,
  });
  const sessionPath = `/api/sessions/${session.id}`;
  const automationPath = `/api/automations/${automation.id}`;
  const cases = [
    [
      'PUT',
      `${projectPath}/environment/AUDIT_FLAG`,
      { value: 'sample value' },
      'environment.variable_set',
    ],
    [
      'POST',
      `${projectPath}/environment/import`,
      { variables: [{ name: 'AUDIT_FLAG', value: 'sample value' }] },
      'environment.import',
    ],
    ['DELETE', `${projectPath}/environment/AUDIT_FLAG`, undefined, 'environment.variable_delete'],
    ['POST', `${projectPath}/automations`, auditAutomation, 'automation.create'],
    ['PATCH', automationPath, { name: 'Refused name' }, 'automation.update'],
    ['DELETE', automationPath, undefined, 'automation.delete'],
    ['POST', `${sessionPath}/config`, { approvalMode: 'auto_approve' }, 'session.config_update'],
    ['POST', `${sessionPath}/permissions/viewer-test`, { decision: 'allow' }, 'permission.approve'],
    ['POST', `${sessionPath}/permissions/viewer-test`, { decision: 'deny' }, 'permission.deny'],
  ] as const;
  for (const [method, path, body] of cases) {
    await error(api.request(method, path, body), 403, 'role_required');
  }
  const { events } = await owner.json<AuditEventPage>(
    'GET',
    `/api/audit/events?organizationId=${target.id}&actorKind=user&actorId=${me.id}`,
  );
  for (const [, , , action] of cases) {
    expect(
      events.find((event) => event.action === action),
      action,
    ).toMatchObject({
      outcome: 'denied',
      metadata: { status: 403, code: 'role_required' },
    });
  }
  expect(JSON.stringify(events)).not.toContain('sample value');
});

it('keeps denied cue, session creation, review and artifact writes in the organization log', async () => {
  const target = await org();
  const { api: admin } = await member('admin', target.id);
  const { api: viewer, me } = await member('viewer', target.id);
  const project = await owner.json<Project>('POST', '/api/projects', {
    name: 'Scoped audit refusals',
    repoUrl: 'https://example.test/team/repo',
    organizationId: target.id,
  });
  const cue = await owner.json<Cue>('POST', `/api/projects/${project.id}/cues`, {
    name: 'Audit cue',
    kind: 'prompt',
    body: 'Check the project',
  });
  const session = await owner.json<SessionDetail>('POST', '/api/sessions', {
    name: 'Audit session',
    projectId: project.id,
  });
  const review = randomUUID();
  await db
    .insertInto('review_runs')
    .values({
      id: review,
      session_id: session.id,
      pull_request_number: 1,
      pull_request_title: 'Audit review',
      head_commit: 'a'.repeat(40),
      agent: JSON.stringify({ driver: 'fake', model: null, effort: null }),
      trigger: 'manual',
      status: 'requested',
    })
    .execute();
  const artifact = randomUUID();
  await db
    .insertInto('artifacts')
    .values({
      id: artifact,
      session_id: session.id,
      request_id: randomUUID(),
      name: 'audit.txt',
      media_type: 'text/plain',
      size: 2,
      sha256: hashToken('ok'),
    })
    .execute();

  await error(
    viewer.request('PATCH', `/api/cues/${cue.id}`, { name: 'Denied' }),
    403,
    'role_required',
  );
  await error(
    viewer.request('POST', '/api/sessions', { name: 'Denied', projectId: project.id }),
    403,
    'role_required',
  );
  await error(viewer.request('POST', `/api/reviews/${review}/cancel`), 403, 'role_required');
  await error(viewer.request('DELETE', `/api/artifacts/${artifact}`), 403, 'role_required');

  const { events } = await admin.json<AuditEventPage>(
    'GET',
    `/api/audit/events?action=access.denied&actorId=${me.id}`,
  );
  const event = (kind: string, id: string | null, route: string): unknown =>
    expect.objectContaining({
      action: 'access.denied',
      organizationId: target.id,
      target: { kind, id },
      outcome: 'denied',
      metadata: { route, status: 403, code: 'role_required' },
    });
  expect(events).toHaveLength(4);
  expect(events).toEqual(
    expect.arrayContaining([
      event('cue', cue.id, 'PATCH /api/cues/:id'),
      event('session', null, 'POST /api/sessions'),
      event('review', review, 'POST /api/reviews/:id/cancel'),
      event('artifact', artifact, 'DELETE /api/artifacts/:id'),
    ]),
  );
});

it('keeps deleted automation events in the organization log', async () => {
  const target = await org();
  const { api } = await member('admin', target.id);
  const project = await owner.json<Project>('POST', '/api/projects', {
    name: 'Audit deletion',
    repoUrl: 'https://example.test/team/repo',
    organizationId: target.id,
  });
  const automation = await api.json<Automation>(
    'POST',
    `/api/projects/${project.id}/automations`,
    auditAutomation,
  );
  await api.json('DELETE', `/api/automations/${automation.id}`, undefined, [204]);
  const { events } = await api.json<AuditEventPage>(
    'GET',
    '/api/audit/events?action=automation.delete',
  );
  expect(events).toMatchObject([
    {
      organizationId: target.id,
      outcome: 'success',
      target: { kind: 'automation', id: automation.id },
    },
  ]);
});

it('limits pending invitations while allowing replacement and preserving an already-member token', async () => {
  const target = await org();
  const me = await owner.json<Me>('GET', '/api/auth/me');
  const pending = await invite(target.id, 'viewer');
  const api = new ApiClient(server.url);
  await api.json('POST', '/api/invitations/register', { token: pending.token, password: PASSWORD });
  expect((await api.login(pending.email, PASSWORD)).status).toBe(200);
  const other = await org();
  const invited = await invite(other.id, 'member', pending.email);
  const account = await api.json<Me>('GET', '/api/auth/me');
  await db
    .insertInto('organization_members')
    .values({
      organization_id: other.id,
      user_id: account.id,
      role: 'viewer',
    })
    .execute();
  await error(
    api.request('POST', '/api/invitations/accept', { token: invited.token }),
    409,
    'already_member',
  );
  expect(
    await owner.json('POST', '/api/invitations/preview', { token: invited.token }),
  ).toMatchObject({ email: pending.email });
  await error(
    owner.request('DELETE', `/api/organizations/${target.id}/invitations/${pending.id}`),
    410,
    'invitation_used',
  );

  await db
    .insertInto('organization_invitations')
    .values(
      Array.from({ length: MAX_PENDING_INVITATIONS - 1 }, (_, index) => ({
        id: randomUUID(),
        organization_id: other.id,
        email: `pending-${index}@example.test`,
        role: 'viewer' as const,
        token_hash: hashToken(randomToken()),
        invited_by: me.id,
        expires_at: sql<Date>`now() + interval '1 day'`,
      })),
    )
    .execute();
  await error(
    owner.request('POST', `/api/organizations/${other.id}/invitations`, {
      email: 'overflow@example.test',
      role: 'member',
    }),
    409,
    'limit_reached',
  );
  const replacement = await invite(other.id, 'member', 'pending-0@example.test');
  expect(replacement).toMatchObject({ email: 'pending-0@example.test', status: 'pending' });
});

it('scopes artifacts by their session ahead of the current organization and hides content from viewers', async () => {
  const source = await org();
  const { api, me } = await member('viewer', source.id);
  const unrelated = await org();
  const link = await invite(unrelated.id, 'viewer', me.email);
  await api.json('POST', '/api/invitations/accept', { token: link.token });
  const project = await owner.json<Project>('POST', '/api/projects', {
    name: 'Artifacts',
    repoUrl: 'https://example.test/team/repo',
    organizationId: source.id,
  });
  const session = await owner.json<SessionDetail>('POST', '/api/sessions', {
    name: 'Artifact producer',
    projectId: project.id,
  });
  const id = randomUUID();
  await db
    .insertInto('artifacts')
    .values({
      id,
      session_id: session.id,
      request_id: randomUUID(),
      name: 'report.txt',
      media_type: 'text/plain',
      size: 2,
      sha256: hashToken('ok'),
    })
    .execute();
  expect(await api.json('GET', '/api/artifacts')).toMatchObject({ artifacts: [] });
  expect(await api.json('GET', `/api/artifacts?organizationId=${source.id}`)).toMatchObject({
    artifacts: [{ id }],
  });
  expect(await api.json('GET', `/api/artifacts?sessionId=${session.id}`)).toMatchObject({
    artifacts: [{ id }],
  });
  expect(
    (
      await api.request(
        'GET',
        `/api/artifacts?sessionId=${session.id}&organizationId=${unrelated.id}`,
      )
    ).status,
  ).toBe(400);
  expect(
    (await api.request('GET', `/api/artifacts?sessionId=${session.id}&projectId=none`)).status,
  ).toBe(400);
  expect(await api.json('GET', `/api/artifacts/${id}`)).toMatchObject({ id });
  await error(api.request('GET', `/api/artifacts/${id}/content`), 403, 'role_required');
  await error(api.request('DELETE', `/api/artifacts/${id}`), 403, 'role_required');
});
