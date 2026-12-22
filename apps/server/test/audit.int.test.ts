// The audit log on the real server and Postgres: each recorded action, that
// no secret reaches an event, the admin list (filters, cursor), the CSV and
// JSON lines export (and that it is recorded, and refused when it cannot
// be), that recording fails open for the actions themselves, the
// append-only table, and retention.
import { randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  AUDIT_CSV_COLUMNS,
  AUDIT_EVENTS_PATH,
  AUDIT_EXPORT_PATH,
  type AuditAction,
  AuditApiErrorSchema,
  type AuditEvent,
  type AuditEventFilter,
  AuditEventPageSchema,
  AuditEventSchema,
  auditFilterSearch,
  type EventBody,
  type SessionDetail,
} from '@app/protocol';
import { ModulesContainer } from '@nestjs/core';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { expectAuditRouteParity } from './audit-route-parity.js';
import { AuditService } from '../src/audit/audit.service.js';
import { AuthService } from '../src/auth/auth.service.js';
import { hashPassword } from '../src/auth/password.js';
import { hashToken } from '../src/common/crypto.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { writeInstallationSetting } from '../src/settings/installation-settings-store.js';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitForSandboxStart,
} from './harness.js';
import {
  attach,
  createProject,
  createSession,
  READY,
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

/** Values that must never reach the audit log. */
const ENV_SECRET = `audit-env-secret-${randomUUID()}`;
const GITLAB_SECRET = `gloas-audit-${randomUUID()}`;
const WRONG_PASSWORD = `wrong-password-${randomUUID()}`;
const BOGUS_TOKEN = `runner_${randomBytes(32).toString('base64url')}`;
const RESET_PASSWORD = `reset-password-${randomUUID()}`;

/** A user agent a spreadsheet would run as a formula. */
const FORMULA_AGENT = '=HYPERLINK("https://example.com","x")';

let test: SettingsTestServer;
let otherId: string;
let adminId: string;

beforeAll(async () => {
  test = await startSettingsServer({
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
    ORCH_AUDIT_RETENTION_DAYS: '30',
  });
  const users = await test.db.selectFrom('users').select(['id', 'email']).execute();
  adminId = users.find((user) => user.email === ADMIN_EMAIL)?.id ?? '';
  otherId = users.find((user) => user.email !== ADMIN_EMAIL)?.id ?? '';
});

it('requires an audit writer or an explicit exception for each mutating controller route', () => {
  expectAuditRouteParity(test.server.app.get(ModulesContainer));
});

afterAll(async () => {
  await stopSettingsServer(test);
});

/**
 * Lists events through the admin route.
 *
 * @param filter - Filters.
 * @param extra - Page size and cursor.
 * @returns The page.
 */
async function page(
  filter: Partial<AuditEventFilter> = {},
  extra: { limit?: number; cursor?: string } = {},
) {
  const search = auditFilterSearch(filter);
  if (extra.limit !== undefined) search.set('limit', String(extra.limit));
  if (extra.cursor !== undefined) search.set('cursor', extra.cursor);
  return AuditEventPageSchema.parse(
    await test.api.json('GET', `${AUDIT_EVENTS_PATH}?${search.toString()}`),
  );
}

/**
 * The events of some actions, newest first.
 *
 * @param action - The actions.
 * @param filter - Other filters.
 * @returns The events.
 */
async function eventsOf(
  action: AuditAction | AuditAction[],
  filter: Partial<AuditEventFilter> = {},
): Promise<AuditEvent[]> {
  return (await page({ action: [action].flat(), ...filter }, { limit: 200 })).events;
}

/**
 * The newest event of an action.
 *
 * @param action - The action.
 * @param filter - Other filters.
 * @returns The event.
 */
async function latest(
  action: AuditAction,
  filter: Partial<AuditEventFilter> = {},
): Promise<AuditEvent> {
  const [event] = await eventsOf(action, filter);
  if (event === undefined) throw new Error(`No ${action} event`);
  return event;
}

const adminActor = () => ({ kind: 'user', userId: adminId, label: ADMIN_EMAIL });

describe('recorded actions', () => {
  it('audits collaborator changes refused before reaching a session controller', async () => {
    const session = await createSession(test.api, { name: 'Private session audit' });
    const path = `/api/sessions/${session.id}/collaborators`;
    const attempts = [
      ['POST', path, { userId: otherId }, 'session.collaborator_add'],
      ['DELETE', `${path}/${otherId}`, undefined, 'session.collaborator_remove'],
    ] as const;
    for (const [method, target, body, action] of attempts) {
      expect((await test.other.request(method, target, body)).status).toBe(404);
      expect(await latest(action, { targetKind: 'session', targetId: session.id })).toMatchObject({
        actor: { kind: 'user', userId: otherId },
        target: { kind: 'session', id: session.id },
        outcome: 'failure',
        metadata: { userId: otherId, role: 'collaborator', status: 404 },
      });
    }
    // Agent options are recorded as strings: audit metadata takes no objects.
    const config = { agentOptions: { fastMode: true, autoCompactWindow: null } };
    expect(
      (await test.other.request('POST', `/api/sessions/${session.id}/config`, config)).status,
    ).toBe(404);
    expect(
      await latest('session.config_update', { targetKind: 'session', targetId: session.id }),
    ).toMatchObject({
      outcome: 'failure',
      metadata: {
        fields: ['agentOptions'],
        agentOptions: ['fastMode=on', 'autoCompactWindow=auto'],
        status: 404,
      },
    });
  });

  it('records logins, refused logins and logouts, with the address and user agent', async () => {
    const client = new ApiClient(test.server.url);
    const refused = await client.request(
      'POST',
      '/api/auth/login',
      { email: 'ADMIN@example.com', password: WRONG_PASSWORD },
      { 'user-agent': FORMULA_AGENT },
    );
    expect(refused.status).toBe(401);
    expect(await latest('auth.login', { outcome: ['denied'] })).toMatchObject({
      actor: { kind: 'anonymous' },
      target: { kind: 'user', id: null },
      outcome: 'denied',
      ip: expect.stringMatching(/127\.0\.0\.1$/) as unknown,
      userAgent: FORMULA_AGENT,
      metadata: { email: ADMIN_EMAIL, reason: 'invalid_credentials' },
    });

    expect((await client.login()).status).toBe(200);
    expect(await latest('auth.login', { outcome: ['success'] })).toMatchObject({
      actor: adminActor(),
      target: { kind: 'user', id: adminId },
    });

    expect((await client.request('POST', '/api/auth/logout')).status).toBe(204);
    expect(await latest('auth.logout')).toMatchObject({
      actor: adminActor(),
      target: { kind: 'user', id: adminId },
      outcome: 'success',
    });
    // A logout without a session ended nothing: not recorded.
    const before = (await eventsOf('auth.logout')).length;
    expect((await new ApiClient(test.server.url).request('POST', '/api/auth/logout')).status).toBe(
      204,
    );
    expect(await eventsOf('auth.logout')).toHaveLength(before);
  });

  it('records password resets as the system, refused ones included', async () => {
    const id = randomUUID();
    await test.db
      .insertInto('users')
      .values({ id, email: 'reset@example.com', password_hash: await hashPassword('old-password') })
      .execute();
    const auth = test.server.app.get(AuthService);
    expect(await auth.resetPassword('reset@example.com', RESET_PASSWORD)).toMatchObject({
      audited: true,
    });
    expect(await latest('auth.password_reset', { outcome: ['success'] })).toMatchObject({
      actor: { kind: 'system' },
      target: { kind: 'user', id },
      metadata: { email: 'reset@example.com', revokedSessions: 0 },
    });
    await expect(auth.resetPassword('nobody@example.com', RESET_PASSWORD)).rejects.toThrow();
    expect(await latest('auth.password_reset', { outcome: ['failure'] })).toMatchObject({
      target: { kind: 'user', id: null },
      metadata: { email: 'nobody@example.com', reason: 'unknown_account' },
    });
  });

  it('records project creation, renaming, archiving, settings and other fields', async () => {
    const project = await createProject(test.api, {
      name: 'audit-project',
      repoUrl: `https://example.com/acme/app.git?signature=${ENV_SECRET}#readme`,
    });
    expect(await latest('project.create')).toMatchObject({
      actor: adminActor(),
      target: { kind: 'project', id: project.id },
      // A signed query or a fragment never reaches the log: origin and path only.
      metadata: { name: 'audit-project', repoUrl: 'https://example.com/acme/app.git' },
    });
    const path = `/api/projects/${project.id}`;
    await test.api.json('PATCH', path, { name: 'audit-renamed' });
    expect(await latest('project.rename')).toMatchObject({
      target: { kind: 'project', id: project.id },
      metadata: { name: 'audit-renamed', previousName: 'audit-project' },
    });
    await test.api.json('PATCH', path, { archived: true });
    await test.api.json('PATCH', path, { archived: false });
    expect((await latest('project.archive')).target.id).toBe(project.id);
    expect((await latest('project.unarchive')).target.id).toBe(project.id);
    await test.api.json('PATCH', path, {
      settings: { workerAutomation: { fixCiFailures: false } },
    });
    expect(await latest('project.settings_update')).toMatchObject({
      metadata: { sections: ['workerAutomation.fixCiFailures'] },
    });
    await test.api.json('PATCH', path, { branchPrefix: 'audit' });
    expect(await latest('project.update')).toMatchObject({
      metadata: { fields: ['branchPrefix'], branchPrefix: 'audit' },
    });
    // A member cannot edit project settings, and the refusal is recorded.
    expect((await test.other.request('PATCH', path, { name: 'stolen' })).status).toBe(403);
    expect(await latest('project.rename', { outcome: ['denied'] })).toMatchObject({
      actor: { kind: 'user', userId: otherId },
      metadata: { name: 'stolen', status: 403 },
    });
  });

  it('records environment variables by name, never by value', async () => {
    const project = await createProject(test.api);
    const base = `/api/projects/${project.id}/environment`;
    await test.api.json('PUT', `${base}/AUDIT_TOKEN`, { value: ENV_SECRET });
    await test.api.json('PUT', `${base}/AUDIT_TOKEN`, { value: `${ENV_SECRET}-2` });
    const sets = await eventsOf('environment.variable_set', {
      targetKind: 'project',
      targetId: project.id,
    });
    expect(sets.map((event) => event.metadata)).toEqual([
      { name: 'AUDIT_TOKEN', created: false },
      { name: 'AUDIT_TOKEN', created: true },
    ]);
    await test.api.json('POST', `${base}/import`, {
      variables: [
        { name: 'AUDIT_A', value: `${ENV_SECRET}-a` },
        { name: 'AUDIT_B', value: `${ENV_SECRET}-b` },
      ],
    });
    expect(await latest('environment.import')).toMatchObject({
      target: { kind: 'project', id: project.id },
      metadata: { names: ['AUDIT_A', 'AUDIT_B'] },
    });
    expect((await test.api.request('DELETE', `${base}/AUDIT_A`)).status).toBe(204);
    expect((await test.api.request('DELETE', `${base}/AUDIT_A`)).status).toBe(404);
    const deletes = await eventsOf('environment.variable_delete');
    expect(deletes.map((event) => [event.outcome, event.metadata])).toEqual([
      ['failure', { name: 'AUDIT_A', status: 404 }],
      ['success', { name: 'AUDIT_A' }],
    ]);
  });

  it('records automation creation, changes and deletion', async () => {
    const project = await createProject(test.api);
    const automation = await test.api.json<{ id: string }>(
      'POST',
      `/api/projects/${project.id}/automations`,
      {
        name: 'nightly',
        schedule: { cron: '15 6 * * *', timeZone: 'UTC' },
        prompt: `Use ${ENV_SECRET}`,
      },
    );
    expect(await latest('automation.create')).toMatchObject({
      target: { kind: 'automation', id: automation.id },
      metadata: { projectId: project.id },
    });
    await test.api.json('PATCH', `/api/automations/${automation.id}`, {
      enabled: false,
      prompt: 'Another prompt',
    });
    expect((await latest('automation.update')).metadata).toEqual({
      fields: ['prompt', 'enabled'],
    });
    expect((await test.api.request('DELETE', `/api/automations/${automation.id}`)).status).toBe(
      204,
    );
    expect(await latest('automation.delete')).toMatchObject({
      target: { kind: 'automation', id: automation.id },
      outcome: 'success',
    });
  });

  it('records a live session settings change and permission answers', async () => {
    const session = await createSession(test.api);
    const { runner } = await attach(test, session, ['session.configure', 'approval_modes']);
    const request = (requestId: string): EventBody => ({
      type: 'permission.requested',
      payload: {
        turnId: 't1',
        requestId,
        toolCallId: null,
        title: `Run curl -H "Authorization: ${ENV_SECRET}"`,
        description: null,
        options: [
          { optionId: 'yes', label: 'Allow', kind: 'allow_once' },
          { optionId: 'no', label: 'Deny', kind: 'reject_once' },
        ],
      },
    });
    await runner.emit(session.id, 2, [
      ...READY,
      { type: 'turn.started', payload: { turnId: 't1' } },
      request('p1'),
      request('p2'),
      {
        type: 'permission.requested',
        payload: {
          turnId: 't1',
          requestId: 'p3',
          toolCallId: null,
          title: 'Delete the branch',
          description: null,
          options: [{ optionId: 'never', label: 'Deny', kind: 'reject_once' }],
        },
      },
    ]);
    const path = `/api/sessions/${session.id}`;
    await waitFor(async () => {
      const detail = await test.api.json<SessionDetail>('GET', path);
      return detail.status === 'waiting_permission' ? true : undefined;
    });
    await test.api.json('POST', `${path}/permissions/p1`, { decision: 'allow' });
    await test.api.json('POST', `${path}/permissions/p2`, { decision: 'deny', optionId: 'no' });
    expect(await latest('permission.approve')).toMatchObject({
      target: { kind: 'session', id: session.id },
      // The option queued, chosen by the server from the decision.
      metadata: { requestId: 'p1', optionId: 'yes', submitted: 'allow' },
    });
    expect(await latest('permission.deny')).toMatchObject({
      metadata: { requestId: 'p2', optionId: 'no' },
    });
    // "Allow" on a request that offers only a refusal queues a refusal: the
    // event says what was queued, and what was asked.
    await test.api.json('POST', `${path}/permissions/p3`, { decision: 'allow' });
    expect(await latest('permission.deny')).toMatchObject({
      metadata: { requestId: 'p3', optionId: 'never', submitted: 'allow' },
    });
    await test.api.json('POST', `${path}/config`, { approvalMode: 'auto_approve' });
    expect(await latest('session.config_update')).toMatchObject({
      target: { kind: 'session', id: session.id },
      metadata: { fields: ['approvalMode'], approvalMode: 'auto_approve' },
    });
    await test.api.request('POST', `${path}/config`, { agentOptions: { ultracode: false } });
    expect(await latest('session.config_update')).toMatchObject({
      target: { kind: 'session', id: session.id },
      metadata: { fields: ['agentOptions'], agentOptions: ['ultracode=off'] },
    });
  });

  it('records agent credential requests and refused runner tokens, once a minute', async () => {
    const session = await createSession(test.api);
    await waitForSandboxStart(test.api, session.id);
    const sandboxId = session.sandboxId ?? '';
    const credential = (token: string) =>
      fetch(`${test.server.url}/api/runner/sessions/${session.id}/agent-credential`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ requestId: randomUUID() }),
      });
    expect((await credential(test.provider.tokenOf(sandboxId))).status).toBe(200);
    expect(await latest('agent_credential.issue')).toMatchObject({
      actor: { kind: 'runner', sandboxId, sessionId: session.id },
      target: { kind: 'session', id: session.id },
      outcome: 'success',
      // The fake driver needs no credential: nothing was handed out.
      metadata: { issued: false },
    });

    const before = (await eventsOf('runner.token_refused')).length;
    expect((await credential(BOGUS_TOKEN)).status).toBe(401);
    expect((await credential(BOGUS_TOKEN)).status).toBe(401);
    const refused = await eventsOf('runner.token_refused');
    expect(refused).toHaveLength(before + 1);
    expect(refused[0]).toMatchObject({
      actor: { kind: 'anonymous' },
      target: { kind: 'sandbox', id: null },
      outcome: 'denied',
      metadata: { scope: 'agent_credential', code: 'unauthorized', reason: 'unknown_token' },
    });
  });

  it('records attachment deletions, refused ones included', async () => {
    const uploaded = await fetch(`${test.server.url}/api/attachments`, {
      method: 'POST',
      headers: {
        cookie: test.api.cookieHeader,
        'content-type': 'text/plain',
        'x-attachment-name': 'notes.txt',
      },
      body: 'notes',
    });
    expect(uploaded.status).toBe(201);
    const { id } = (await uploaded.json()) as { id: string };
    expect((await test.api.request('DELETE', `/api/attachments/${id}`)).status).toBe(204);
    expect((await test.api.request('DELETE', `/api/attachments/${id}`)).status).toBe(404);
    const deletes = await eventsOf('attachment.delete', { targetKind: 'attachment', targetId: id });
    expect(deletes.map((event) => [event.outcome, event.metadata])).toEqual([
      ['failure', { status: 404, code: 'not_found' }],
      ['success', {}],
    ]);
  });

  it('records source control connections created, installed and removed', async () => {
    const created = await test.api.json<{ id: string }>(
      'POST',
      '/api/source-control/gitlab/applications',
      {
        baseUrl: 'https://gitlab.example.com',
        applicationId: 'audit-application',
        secret: GITLAB_SECRET,
      },
    );
    expect(await latest('source_control.connection_create')).toMatchObject({
      actor: adminActor(),
      target: { kind: 'source_control_connection', id: created.id },
      outcome: 'success',
      metadata: { provider: 'gitlab', baseUrl: 'https://gitlab.example.com' },
    });

    // A GitHub App's installation callback without an admin's login.
    const github = randomUUID();
    await test.db
      .insertInto('source_control_connections')
      .values({
        id: github,
        provider: 'github',
        vcs: 'git',
        base_url: 'https://ghe.example.com',
        display_name: 'Audit App',
        status: 'action_required',
        status_reason: 'install_required',
        details: JSON.stringify({
          appId: '777',
          slug: 'audit-app',
          name: 'Audit App',
          owner: 'acme',
          htmlUrl: 'https://ghe.example.com/apps/audit-app',
          installUrl: 'https://ghe.example.com/apps/audit-app/installations/new',
          installations: [],
        }),
        capabilities: JSON.stringify(['repository_fetch']),
        limitations: JSON.stringify([]),
        reach: JSON.stringify([]),
      })
      .execute();
    const setup = await fetch(
      `${test.server.url}/api/source-control/github/${github}/setup?installation_id=1&setup_action=install`,
      { redirect: 'manual' },
    );
    expect(setup.status).toBe(303);
    expect(await latest('source_control.connection_install')).toMatchObject({
      actor: { kind: 'anonymous' },
      target: { kind: 'source_control_connection', id: github },
      outcome: 'denied',
      metadata: { provider: 'github', result: 'admin_required' },
    });

    const path = `/api/source-control/connections/${created.id}`;
    expect((await test.other.request('DELETE', path)).status).toBe(403);
    expect((await test.api.request('DELETE', path)).status).toBe(204);
    const removals = await eventsOf('source_control.connection_remove', {
      targetKind: 'source_control_connection',
      targetId: created.id,
    });
    expect(removals.map((event) => [event.actor.kind, event.outcome, event.metadata])).toEqual([
      ['user', 'success', {}],
      ['user', 'denied', { status: 403, code: 'admin_required' }],
    ]);
  });
});

describe('first-run setup', () => {
  it('records the setup and a refused one, without the token or the password', async () => {
    const database = await createTestDatabase();
    const config = testConfig(database.url, { ORCH_ADMIN_EMAIL: '', ORCH_ADMIN_PASSWORD: '' });
    const quiet = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const server = await startTestServer(config, new StubSandboxProvider()).finally(() => {
      quiet.mockRestore();
    });
    try {
      const db = server.app.get<Db>(DATABASE);
      const token = randomBytes(32).toString('base64url');
      await db
        .updateTable('setup_tokens')
        .set({ token_hash: hashToken(token) })
        .execute();
      const post = (body: unknown) =>
        fetch(`${server.url}/api/setup`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'user-agent': 'audit-setup' },
          body: JSON.stringify(body),
        });
      const password = `owner-password-${randomUUID()}`;
      expect((await post({ token: 'wrong', email: 'owner@example.com', password })).status).toBe(
        403,
      );
      expect((await post({ token, email: 'Owner@example.com', password })).status).toBe(200);
      const rows = await db
        .selectFrom('audit_events')
        .selectAll()
        .where('action', '=', 'auth.setup')
        .orderBy('id')
        .execute();
      expect(rows.map((row) => [row.actor_kind, row.outcome, row.metadata])).toEqual([
        ['anonymous', 'denied', { email: 'owner@example.com', status: 403 }],
        ['user', 'success', { adminId: rows[1]?.actor_user_id, email: 'owner@example.com' }],
      ]);
      expect(rows[1]).toMatchObject({ target_kind: 'instance', user_agent: 'audit-setup' });
      const text = JSON.stringify(await db.selectFrom('audit_events').selectAll().execute());
      expect(text).not.toContain(token);
      expect(text).not.toContain(password);
    } finally {
      await server.close();
      await database.drop();
      await rm(config.blob.dir, { recursive: true, force: true });
    }
  });
});

describe('admin API', () => {
  it('answers admin_required to anyone else', async () => {
    for (const path of [AUDIT_EVENTS_PATH, `${AUDIT_EXPORT_PATH}?format=csv`]) {
      const response = await test.other.request('GET', path);
      expect(response.status).toBe(403);
      expect(AuditApiErrorSchema.parse(await response.json()).code).toBe('admin_required');
    }
  });

  it('filters by time, actor, action, target, outcome and organization', async () => {
    const audit = test.server.app.get(AuditService);
    const organizationId = randomUUID();
    const target = randomUUID();
    await audit.record({
      action: 'project.create',
      actor: { kind: 'user', userId: otherId, label: 'other@example.com' },
      target: { kind: 'project', id: target },
      outcome: 'failure',
      organizationId,
    });
    expect((await page({ organizationId })).events.map((event) => event.target.id)).toEqual([
      target,
    ]);
    expect(
      (await page({ actorKind: 'user', actorId: otherId, targetKind: 'project', targetId: target }))
        .events,
    ).toHaveLength(1);
    expect(
      (await page({ targetKind: 'project', targetId: target, outcome: ['success'] })).events,
    ).toEqual([]);
    const future = new Date(Date.now() + 3600_000).toISOString();
    expect((await page({ from: future })).events).toEqual([]);
    const past = new Date(Date.now() - 3600_000).toISOString();
    expect((await page({ from: past, to: future, organizationId })).events).toHaveLength(1);
    const logins = await eventsOf(['auth.login', 'auth.logout']);
    expect(logins.length).toBeGreaterThan(0);
    expect(logins.every((event) => ['auth.login', 'auth.logout'].includes(event.action))).toBe(
      true,
    );
    expect((await test.api.request('GET', `${AUDIT_EVENTS_PATH}?targetId=${target}`)).status).toBe(
      400,
    );
    // A cursor above Postgres's bigint is an invalid query, not a server error.
    const beyond = await test.api.request('GET', `${AUDIT_EVENTS_PATH}?cursor=9223372036854775808`);
    expect(beyond.status).toBe(400);
    const edge = await test.api.request('GET', `${AUDIT_EVENTS_PATH}?cursor=9223372036854775807`);
    expect(edge.status).toBe(200);
  });

  it('pages newest first with a cursor', async () => {
    const audit = test.server.app.get(AuditService);
    const target = randomUUID();
    for (let index = 0; index < 7; index++) {
      await audit.record({
        action: 'attachment.delete',
        actor: { kind: 'system' },
        target: { kind: 'attachment', id: target },
        outcome: 'success',
        metadata: { index },
      });
    }
    const filter = { targetKind: 'attachment', targetId: target } as const;
    const seen: AuditEvent[] = [];
    let cursor: string | undefined;
    const sizes: number[] = [];
    for (;;) {
      const next = await page(filter, { limit: 3, ...(cursor === undefined ? {} : { cursor }) });
      sizes.push(next.events.length);
      seen.push(...next.events);
      if (next.nextCursor === null) break;
      cursor = next.nextCursor;
    }
    expect(sizes).toEqual([3, 3, 1]);
    expect(seen.map((event) => event.metadata.index)).toEqual([6, 5, 4, 3, 2, 1, 0]);
    const ids = seen.map((event) => BigInt(event.id));
    expect(ids.every((id, index) => index === 0 || id < (ids[index - 1] ?? 0n))).toBe(true);
  });

  it('exports CSV and JSON lines, and records each export', async () => {
    const csv = await test.api.request('GET', `${AUDIT_EXPORT_PATH}?format=csv&action=auth.login`);
    expect(csv.status).toBe(200);
    expect(csv.headers.get('content-type')).toMatch(/^text\/csv/);
    expect(csv.headers.get('content-disposition')).toMatch(
      /^attachment; filename="audit-log-.*\.csv"$/,
    );
    expect(csv.headers.get('cache-control')).toBe('no-store');
    const lines = (await csv.text()).split('\r\n').filter((line) => line !== '');
    expect(lines[0]).toBe(AUDIT_CSV_COLUMNS.join(','));
    const logins = await eventsOf('auth.login');
    expect(lines).toHaveLength(logins.length + 1);
    // The formula is neutralised: quoted and prefixed with '.
    expect(
      lines.some((line) => line.includes(`"'=HYPERLINK(""https://example.com"",""x"")"`)),
    ).toBe(true);
    expect(await latest('audit.export')).toMatchObject({
      actor: adminActor(),
      target: { kind: 'audit_log', id: null },
      metadata: { format: 'csv', action: ['auth.login'] },
    });

    const jsonl = await test.api.request('GET', `${AUDIT_EXPORT_PATH}?format=jsonl`);
    expect(jsonl.status).toBe(200);
    expect(jsonl.headers.get('content-type')).toMatch(/^application\/x-ndjson/);
    const events = (await jsonl.text())
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => AuditEventSchema.parse(JSON.parse(line)));
    // Everything up to the export, which recorded itself first.
    expect(events[0]?.action).toBe('audit.export');
    expect(events.length).toBeGreaterThan(20);
    const ids = events.map((event) => BigInt(event.id));
    expect(ids.every((id, index) => index === 0 || id < (ids[index - 1] ?? 0n))).toBe(true);
  });

  it('fails open for actions and closed for the export when an event cannot be written', async () => {
    await sql`
      alter table audit_events add constraint audit_test_refuse
        check (action not in ('environment.variable_set', 'audit.export')) not valid
    `.execute(test.db);
    try {
      const project = await createProject(test.api);
      const before = (await eventsOf('environment.variable_set')).length;
      const put = await test.api.request(
        'PUT',
        `/api/projects/${project.id}/environment/FAIL_OPEN`,
        { value: ENV_SECRET },
      );
      expect(put.status).toBe(201);
      expect(await eventsOf('environment.variable_set')).toHaveLength(before);
      const exported = await test.api.request('GET', `${AUDIT_EXPORT_PATH}?format=jsonl`);
      expect(exported.status).toBe(503);
      expect(AuditApiErrorSchema.parse(await exported.json()).code).toBe('unavailable');
    } finally {
      await sql`alter table audit_events drop constraint audit_test_refuse`.execute(test.db);
    }
  });
});

describe('refusals anyone can repeat', () => {
  it('records throttled logins once a minute per address, whatever the email', async () => {
    const client = new ApiClient(test.server.url);
    const before = (await eventsOf('auth.login', { outcome: ['denied'] })).filter(
      (event) => event.metadata.reason === 'throttled',
    ).length;
    try {
      // Spend the address quota with distinct emails (the per-email quota stays unused)...
      let throttled = 0;
      for (let attempt = 0; attempt < 16; attempt++) {
        const response = await client.request('POST', '/api/auth/login', {
          email: `probe-${String(attempt)}@example.com`,
          password: WRONG_PASSWORD,
        });
        if (response.status === 429) throttled++;
      }
      // ...then every new email is throttled by the address bucket.
      expect(throttled).toBeGreaterThan(2);
      const recorded = (await eventsOf('auth.login', { outcome: ['denied'] })).filter(
        (event) => event.metadata.reason === 'throttled',
      );
      expect(recorded).toHaveLength(before + 1);
    } finally {
      // The other tests log in from the same address.
      await test.db.deleteFrom('login_attempts').execute();
    }
  });
});

describe('storage', () => {
  it('refuses updates, deletes and truncation', async () => {
    const db = test.server.app.get<Db>(DATABASE);
    await expect(sql`update audit_events set outcome = 'success'`.execute(db)).rejects.toThrow(
      /append-only/,
    );
    await expect(sql`delete from audit_events`.execute(db)).rejects.toThrow(/append-only/);
    await expect(sql`truncate audit_events`.execute(db)).rejects.toThrow(/append-only/);
  });

  it('prunes events older than the imported ORCH_AUDIT_RETENTION_DAYS and records it', async () => {
    const target = randomUUID();
    const insert = (days: number) =>
      test.db
        .insertInto('audit_events')
        .values({
          occurred_at: new Date(Date.now() - days * 86_400_000),
          organization_id: null,
          actor_kind: 'system',
          actor_user_id: null,
          actor_sandbox_id: null,
          actor_session_id: null,
          actor_label: null,
          action: 'audit.export',
          target_kind: 'audit_log',
          target_id: target,
          outcome: 'success',
          ip: null,
          user_agent: null,
          metadata: JSON.stringify({ days }),
          dedupe_key: null,
        })
        .execute();
    await insert(40);
    await insert(31);
    await insert(29);
    const audit = test.server.app.get(AuditService);
    // The hourly job may have run in between: what matters is what is left.
    await audit.prune();
    const left = await eventsOf('audit.export', { targetKind: 'audit_log', targetId: target });
    expect(left.map((event) => event.metadata.days)).toEqual([29]);
    expect(await latest('audit.prune')).toMatchObject({
      actor: { kind: 'system' },
      target: { kind: 'audit_log', id: null },
      metadata: { retentionDays: 30 },
    });

    // With retention off (0, the default), nothing goes. The variable was
    // imported into the store (Data › Retention › Installation defaults).
    await insert(4000);
    await writeInstallationSetting(test.db, 'data.auditRetentionDays', 0, adminId);
    try {
      expect(await audit.prune()).toBe(0);
      expect(
        await eventsOf('audit.export', { targetKind: 'audit_log', targetId: target }),
      ).toHaveLength(2);
    } finally {
      await writeInstallationSetting(test.db, 'data.auditRetentionDays', 30, adminId);
    }
  });

  it('never stores a secret', async () => {
    const rows = await test.db.selectFrom('audit_events').selectAll().execute();
    const text = JSON.stringify(rows);
    const tokens = [...test.provider.specs.values()].map((spec) => spec.env.ORCH_RUNNER_TOKEN);
    for (const secret of [
      ENV_SECRET,
      GITLAB_SECRET,
      WRONG_PASSWORD,
      ADMIN_PASSWORD,
      RESET_PASSWORD,
      BOGUS_TOKEN,
      hashToken(BOGUS_TOKEN),
      ...tokens,
    ]) {
      if (secret !== undefined) expect(text).not.toContain(secret);
    }
  });
});

/**
 * Polls until `check` returns a value.
 *
 * @param check - The check.
 * @returns Its value.
 */
async function waitFor<T>(check: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('Timed out');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
