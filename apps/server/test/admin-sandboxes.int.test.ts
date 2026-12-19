import { randomUUID } from 'node:crypto';
import {
  ADMIN_SANDBOXES_PATH,
  type AdminSandboxList,
  adminSandboxActionPath,
  type Me,
  type OrganizationRole,
  type SessionDetail,
} from '@app/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { recordSandboxUsage } from '../src/sandboxes/admin-sandboxes-usage.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import { ApiClient, FakeRunner, waitFor, waitForSandboxStart } from './harness.js';
import {
  createProject,
  createSession,
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
} from './settings-harness.js';

let test: SettingsTestServer;
let home: string;
let second: string;

beforeEach(async () => {
  test = await startSettingsServer({ ORCH_MONITOR_INTERVAL_MS: '600000' });
  const me = await test.api.json<Me>('GET', '/api/auth/me');
  home = me.currentOrganization?.id ?? '';
  second = randomUUID();
  // The installed product has one organization. In this disposable database,
  // add a second one to exercise the organization boundary directly.
  await test.db.schema
    .alterTable('organizations')
    .dropConstraint('organizations_singleton')
    .execute();
  await test.db
    .insertInto('organizations')
    .values({
      id: second,
      name: 'Second lab',
      slug: `second-${second.slice(0, 8)}`,
      is_default: false,
    })
    .execute();
});

afterEach(async () => {
  await stopSettingsServer(test);
});

async function account(role: OrganizationRole, organizationId: string): Promise<ApiClient> {
  const id = randomUUID();
  const email = `${id}@example.test`;
  const password = 'sample sandbox admin password';
  await test.db
    .insertInto('users')
    .values({
      id,
      email,
      password_hash: await hashPassword(password),
      current_organization_id: organizationId,
      display_name: `${role} ${id.slice(0, 4)}`,
    })
    .execute();
  await test.db
    .insertInto('organization_members')
    .values({ organization_id: organizationId, user_id: id, role })
    .onConflict((conflict) =>
      conflict.columns(['organization_id', 'user_id']).doUpdateSet({ role }),
    )
    .execute();
  await test.db.deleteFrom('login_attempts').execute();
  const api = new ApiClient(test.server.url);
  expect((await api.login(email, password)).status).toBe(200);
  return api;
}

/** Starts a project session whose runner announced sleep support and is ready. */
async function readySession(api: ApiClient, organizationId?: string) {
  const project = await createProject(api, organizationId === undefined ? {} : { organizationId });
  const session = await createSession(api, { projectId: project.id });
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(api, session.id);
  const runner = new FakeRunner(test.server.url, sandboxId, test.provider.tokenOf(sandboxId));
  test.cleanups.push(() => runner.close());
  await runner.connect([], ['sandbox.sleep', 'command.receipts']);
  await runner.nextCommand('session.attach');
  await runner.emit(session.id, 2, [
    {
      type: 'session.ready',
      payload: { workdir: '/data/workspace', driver: session.driver, runnerVersion: 'test' },
    },
  ]);
  await waitFor(async () => {
    const row = await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
    return row.status === 'ready' ? row : undefined;
  }, 'session ready');
  return { project, session, sandboxId, runner };
}

function list(api: ApiClient, query = 'state=all'): Promise<AdminSandboxList> {
  return api.json<AdminSandboxList>('GET', `${ADMIN_SANDBOXES_PATH}?${query}`);
}

async function auditActions(sandboxId: string) {
  const rows = await test.db
    .selectFrom('audit_events')
    .select(['action', 'outcome', 'actor_user_id'])
    .where('target_kind', '=', 'sandbox')
    .where('target_id', '=', sandboxId)
    .orderBy('id')
    .execute();
  return rows.map((row) => `${row.action}:${row.outcome}`);
}

it('lists live sandboxes with the runner usage sample, per organization and filter', async () => {
  const secondOwner = await account('owner', second);
  const mine = await readySession(test.api);
  const theirs = await readySession(secondOwner, second);
  expect(mine.runner.welcome?.resourceUsage).toBe(true);

  mine.runner.send({
    type: 'resources.usage',
    cpuCores: 0.75,
    memoryBytes: 3 * 1024 ** 3,
    memoryLimitBytes: 8 * 1024 ** 3,
    cpuLimitCores: 2,
  });
  const sampled = await waitFor(async () => {
    const all = await list(test.api);
    const row = all.rows.find((entry) => entry.sandboxId === mine.sandboxId);
    return row?.usage === null ? undefined : { all, row };
  }, 'usage sample');
  expect(sampled.all.allOrganizations).toBe(true);
  expect(sampled.all.rows.map((row) => row.sandboxId).sort()).toEqual(
    [mine.sandboxId, theirs.sandboxId].sort(),
  );
  expect(sampled.row).toMatchObject({
    status: 'running',
    organization: { id: home },
    project: { id: mine.project.id },
    session: { id: mine.session.id, approvalMode: mine.session.approvalMode },
    sessionCount: 1,
    repository: 'acme/app',
    usage: { cpuCores: 0.75, memoryBytes: 3 * 1024 ** 3, memoryLimitBytes: 8 * 1024 ** 3 },
    egress: { mode: 'open', allowlistSize: null },
    isolation: { unit: 'container', profile: 'standard' },
    dockerAccess: 'none',
    injectedSecrets: 0,
  });
  expect(sampled.all.counts).toEqual({ running: 2, paused: 0, all: 2 });
  expect(sampled.all.locations).toEqual([
    expect.objectContaining({ provider: 'stub', running: 2 }),
  ]);

  // A sample from a generation the sandbox has left is dropped.
  await recordSandboxUsage(
    test.db,
    { sandboxId: theirs.sandboxId, generation: 99 },
    {
      type: 'resources.usage',
      cpuCores: 1,
      memoryBytes: 1,
      memoryLimitBytes: null,
      cpuLimitCores: null,
    },
  );
  const stale = await list(test.api);
  expect(stale.rows.find((row) => row.sandboxId === theirs.sandboxId)?.usage).toBeNull();

  const filtered = await list(test.api, `state=all&organizationId=${second}`);
  expect(filtered.allOrganizations).toBe(false);
  expect(filtered.rows.map((row) => row.sandboxId)).toEqual([theirs.sandboxId]);
  expect((await list(test.api, 'state=paused')).rows).toEqual([]);
  expect((await list(test.api, 'state=all&location=docker:elsewhere')).rows).toEqual([]);
  const location = sampled.all.locations[0]?.id ?? '';
  expect((await list(test.api, `location=${encodeURIComponent(location)}`)).rows).toHaveLength(2);
  expect((await test.api.request('GET', `${ADMIN_SANDBOXES_PATH}?state=sleeping`)).status).toBe(
    400,
  );
});

it('shows an organization admin only their organization and denies members', async () => {
  const mine = await readySession(test.api);
  const admin = await account('admin', second);
  const theirs = await readySession(await account('owner', second), second);
  const own = await list(admin);
  expect(own.allOrganizations).toBe(false);
  expect(own.rows.map((row) => row.sandboxId)).toEqual([theirs.sandboxId]);
  expect(
    (await admin.request('GET', `${ADMIN_SANDBOXES_PATH}?organizationId=${home}`)).status,
  ).toBe(404);
  expect(
    (await admin.request('POST', adminSandboxActionPath(home, mine.sandboxId, 'stop'), {})).status,
  ).toBe(404);

  const member = await account('member', second);
  expect((await member.request('GET', ADMIN_SANDBOXES_PATH)).status).toBe(403);
  expect(
    (await member.request('POST', adminSandboxActionPath(second, theirs.sandboxId, 'sleep'), {}))
      .status,
  ).toBe(403);
  // A user without any organization is refused too.
  expect((await test.other.request('GET', ADMIN_SANDBOXES_PATH)).status).toBe(403);
});

it('suspends, wakes and stops a sandbox through the lifecycle, audited', async () => {
  const { session, sandboxId, runner } = await readySession(test.api);
  // The sandbox must belong to the organization of the path.
  expect(
    (await test.api.request('POST', adminSandboxActionPath(second, sandboxId, 'sleep'), {})).status,
  ).toBe(404);
  const notSleeping = await test.api.request(
    'POST',
    adminSandboxActionPath(home, sandboxId, 'wake'),
    {},
  );
  expect(notSleeping.status).toBe(409);
  expect(await notSleeping.json()).toMatchObject({ code: 'not_sleeping' });

  const sleep = await test.api.request(
    'POST',
    adminSandboxActionPath(home, sandboxId, 'sleep'),
    {},
  );
  expect(sleep.status).toBe(204);
  const command = await runner.nextCommand('sandbox.sleep');
  expect(command.sessionId).toBe(session.id);
  expect((await list(test.api, 'state=paused')).rows.map((row) => row.status)).toEqual([
    'idle_stopping',
  ]);
  await runner.emit(session.id, 3, [
    { type: 'session.sleeping', payload: { commandId: command.commandId } },
  ]);
  const sandboxes = test.server.app.get(SandboxesService);
  await waitFor(async () => {
    await sandboxes.monitorTick();
    const row = await test.db
      .selectFrom('sandboxes')
      .select('status')
      .where('id', '=', sandboxId)
      .executeTakeFirstOrThrow();
    return row.status === 'sleeping' ? row : undefined;
  }, 'sandbox asleep');

  const wake = await test.api.request('POST', adminSandboxActionPath(home, sandboxId, 'wake'), {});
  expect(wake.status).toBe(204);
  await waitFor(async () => {
    await sandboxes.monitorTick();
    const row = await test.db
      .selectFrom('sandboxes')
      .select('status')
      .where('id', '=', sandboxId)
      .executeTakeFirstOrThrow();
    return row.status === 'sleeping' ? undefined : row;
  }, 'sandbox waking');

  const stop = await test.api.request('POST', adminSandboxActionPath(home, sandboxId, 'stop'), {});
  expect(stop.status).toBe(204);
  await waitFor(async () => {
    const row = await test.api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
    return row.status === 'stopping' || row.status === 'stopped' ? row : undefined;
  }, 'session stopping');

  expect(await auditActions(sandboxId)).toEqual(
    expect.arrayContaining([
      'sandbox.wake:denied',
      'sandbox.sleep:success',
      'sandbox.wake:success',
      'sandbox.stop:success',
    ]),
  );
});

it('refuses to suspend a working sandbox and to stop a stopping one', async () => {
  const { session, sandboxId, runner } = await readySession(test.api);
  await test.api.json('POST', `/api/sessions/${session.id}/prompts`, { text: 'keep working' });
  const prompt = await runner.nextCommand('session.prompt');
  await runner.emit(session.id, 3, [
    { type: 'turn.started', payload: { turnId: 'turn', commandId: prompt.commandId } },
  ]);
  await waitFor(async () => {
    const row = await test.api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
    return row.status === 'ready' ? undefined : row;
  }, 'session working');
  const busy = await test.api.request('POST', adminSandboxActionPath(home, sandboxId, 'sleep'), {});
  expect(busy.status).toBe(409);
  expect(await busy.json()).toMatchObject({ code: 'busy' });

  // Stopping detaches every session; a second stop finds nothing left to stop.
  const stop = await test.api.request('POST', adminSandboxActionPath(home, sandboxId, 'stop'), {});
  expect(stop.status).toBe(204);
  await runner.nextCommand('session.detach');
  const again = await test.api.request('POST', adminSandboxActionPath(home, sandboxId, 'stop'), {});
  expect(again.status).toBe(409);
  expect(await again.json()).toMatchObject({ code: 'not_running' });
  expect(await auditActions(sandboxId)).toEqual([
    'sandbox.sleep:denied',
    'sandbox.stop:success',
    'sandbox.stop:denied',
  ]);
  const me = await test.api.json<Me>('GET', '/api/auth/me');
  const entry = await test.db
    .selectFrom('audit_events')
    .select(['actor_user_id', 'organization_id', 'metadata'])
    .where('action', '=', 'sandbox.stop')
    .where('target_id', '=', sandboxId)
    .where('outcome', '=', 'success')
    .executeTakeFirstOrThrow();
  expect(entry).toMatchObject({
    actor_user_id: me.id,
    organization_id: home,
    metadata: { via: 'admin', sessionId: session.id, sessionCount: 1, status: 'running' },
  });
});
