import { randomUUID } from 'node:crypto';
import {
  ADMIN_SANDBOXES_PATH,
  type AdminSandboxList,
  adminSandboxActionPath,
  type Me,
  type OrganizationRole,
  type SessionDetail,
  SHARED_SANDBOX_CAPABILITY,
  WORKSPACE_SEED_CAPABILITY,
  SANDBOX_SETTINGS_ROUTE,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { recordSandboxUsage } from '../src/sandboxes/admin-sandboxes-usage.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import { SessionsService } from '../src/sessions/sessions.service.js';
import { ApiClient, FakeRunner, waitFor, waitForSandboxStart } from './harness.js';
import {
  createProject,
  createSession,
  REPO,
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
async function readySession(
  api: ApiClient,
  organizationId?: string,
  capabilities: string[] = [WORKSPACE_SEED_CAPABILITY],
) {
  const project = await createProject(api, organizationId === undefined ? {} : { organizationId });
  const session = await createSession(api, { projectId: project.id });
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(api, session.id);
  const runner = new FakeRunner(test.server.url, sandboxId, test.provider.tokenOf(sandboxId));
  test.cleanups.push(() => runner.close());
  await runner.connect(
    [],
    ['sandbox.sleep', 'command.receipts', SHARED_SANDBOX_CAPABILITY, ...capabilities],
  );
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

/** Adds a second ready session to a sandbox, as a worker joining it. */
async function joinSession(
  primary: Awaited<ReturnType<typeof readySession>>,
): Promise<SessionDetail> {
  const joined = await test.api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'joined worker',
    projectId: primary.project.id,
    shareSandboxWithSessionId: primary.session.id,
    parentSessionId: primary.session.id,
  });
  expect(joined.sandboxId).toBe(primary.sandboxId);
  const attach = await primary.runner.nextCommand('session.attach');
  expect(attach.sessionId).toBe(joined.id);
  await primary.runner.emit(joined.id, 2, [
    {
      type: 'session.ready',
      payload: { workdir: '/data/workspace', driver: joined.driver, runnerVersion: 'test' },
    },
  ]);
  return joined;
}

function sandboxStatus(sandboxId: string) {
  return test.db
    .selectFrom('sandboxes')
    .select('status')
    .where('id', '=', sandboxId)
    .executeTakeFirstOrThrow();
}

it('wakes a shared sandbox through a session the monitor can resume, not one that is stopping', async () => {
  const primary = await readySession(test.api);
  const joined = await joinSession(primary);
  const sleep = await test.api.request(
    'POST',
    adminSandboxActionPath(home, primary.sandboxId, 'sleep'),
    {},
  );
  expect(sleep.status).toBe(204);
  const command = await primary.runner.nextCommand('sandbox.sleep');
  expect([...(command.sessionIds ?? [])].sort()).toEqual([primary.session.id, joined.id].sort());
  for (const id of [primary.session.id, joined.id]) {
    await primary.runner.emit(id, 3, [
      { type: 'session.sleeping', payload: { commandId: command.commandId } },
    ]);
  }
  const sandboxes = test.server.app.get(SandboxesService);
  await waitFor(async () => {
    await sandboxes.monitorTick();
    const row = await sandboxStatus(primary.sandboxId);
    return row.status === 'sleeping' ? row : undefined;
  }, 'sandbox asleep');

  // The session the old query picked first (lowest id) is stopping.
  const [first] = [primary.session.id, joined.id].sort();
  await test.api.json('POST', `/api/sessions/${first ?? ''}/stop`, {});

  const wake = await test.api.request(
    'POST',
    adminSandboxActionPath(home, primary.sandboxId, 'wake'),
    {},
  );
  expect(wake.status).toBe(204);
  await waitFor(async () => {
    await sandboxes.monitorTick();
    const row = await sandboxStatus(primary.sandboxId);
    return row.status === 'sleeping' ? undefined : row;
  }, 'sandbox waking through the live session');
});

it('refuses to wake a sandbox whose only session is stopping', async () => {
  const { session, sandboxId, runner } = await readySession(test.api);
  expect(
    (await test.api.request('POST', adminSandboxActionPath(home, sandboxId, 'sleep'), {})).status,
  ).toBe(204);
  const command = await runner.nextCommand('sandbox.sleep');
  await runner.emit(session.id, 3, [
    { type: 'session.sleeping', payload: { commandId: command.commandId } },
  ]);
  const sandboxes = test.server.app.get(SandboxesService);
  await waitFor(async () => {
    await sandboxes.monitorTick();
    const row = await sandboxStatus(sandboxId);
    return row.status === 'sleeping' ? row : undefined;
  }, 'sandbox asleep');
  await test.api.json('POST', `/api/sessions/${session.id}/stop`, {});
  const wake = await test.api.request('POST', adminSandboxActionPath(home, sandboxId, 'wake'), {});
  expect(wake.status).toBe(409);
  expect(await wake.json()).toMatchObject({ code: 'not_sleeping' });
});

it('serializes an admin stop with a concurrent join: no session survives', async () => {
  const primary = await readySession(test.api);
  const sessions = test.server.app.get(SessionsService);
  const stopIn = sessions.stopIn.bind(sessions);
  let join: Promise<Response> | undefined;
  // A worker joins after the stop has read the sandbox's sessions and before it
  // stops the first one: the race the sandbox lock must close.
  vi.spyOn(sessions, 'stopIn').mockImplementation(async (tx, sessionId, actorId) => {
    if (join === undefined) {
      let settled = false;
      join = test.api
        .request('POST', '/api/sessions', {
          name: 'late worker',
          projectId: primary.project.id,
          shareSandboxWithSessionId: primary.session.id,
          parentSessionId: primary.session.id,
        })
        .finally(() => {
          settled = true;
        });
      await waitFor(async () => {
        if (settled) return true;
        const { rows } = await sql<{ blocked: number }>`
          select count(*)::int as blocked from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
        `.execute(test.db);
        return (rows[0]?.blocked ?? 0) > 0 || undefined;
      }, 'join committed or waiting for the sandbox lock');
    }
    return stopIn(tx, sessionId, actorId);
  });
  const stopped = await test.api.request(
    'POST',
    adminSandboxActionPath(home, primary.sandboxId, 'stop'),
    {},
  );
  expect(stopped.status).toBe(204);
  const joined = await join;
  // Either the join waited and found its source stopping, or the stop saw it.
  expect([201, 409]).toContain(joined?.status);
  const left = await test.db
    .selectFrom('sessions')
    .select(['id', 'status'])
    .where('sandbox_id', '=', primary.sandboxId)
    .where('status', 'not in', ['stopped', 'crashed', 'failed'])
    .execute();
  const detaches = await test.db
    .selectFrom('runner_commands')
    .select('session_id')
    .where('sandbox_id', '=', primary.sandboxId)
    .where('kind', '=', 'session.detach')
    .execute();
  const stopping = new Set(detaches.map((row) => row.session_id));
  expect(left.filter((row) => row.status !== 'stopping' && !stopping.has(row.id))).toEqual([]);
});

it('checks the provider with one bounded probe, never a fleet scan', async () => {
  await readySession(test.api);
  const scan = vi.spyOn(test.provider, 'list');
  const provider = test.provider as typeof test.provider & {
    probe?: (signal: AbortSignal) => Promise<void>;
  };
  provider.probe = vi.fn((signal: AbortSignal) => {
    expect(signal.aborted).toBe(false);
    return Promise.reject(new Error('engine down'));
  });
  const answer = await list(test.api);
  expect(answer.provider.reachable).toBe(false);
  expect(provider.probe).toHaveBeenCalledTimes(1);
  expect(scan).not.toHaveBeenCalled();
  delete provider.probe;
});

it('keeps an accepted admin wake when the session it would use stops before the monitor runs', async () => {
  const primary = await readySession(test.api);
  const joined = await joinSession(primary);
  expect(
    (await test.api.request('POST', adminSandboxActionPath(home, primary.sandboxId, 'sleep'), {}))
      .status,
  ).toBe(204);
  const command = await primary.runner.nextCommand('sandbox.sleep');
  for (const id of [primary.session.id, joined.id]) {
    await primary.runner.emit(id, 3, [
      { type: 'session.sleeping', payload: { commandId: command.commandId } },
    ]);
  }
  const sandboxes = test.server.app.get(SandboxesService);
  await waitFor(async () => {
    await sandboxes.monitorTick();
    const row = await sandboxStatus(primary.sandboxId);
    return row.status === 'sleeping' ? row : undefined;
  }, 'sandbox asleep');

  const wake = await test.api.request(
    'POST',
    adminSandboxActionPath(home, primary.sandboxId, 'wake'),
    {},
  );
  expect(wake.status).toBe(204);
  // Before the next monitor pass, the owner stops the oldest session, the one
  // a session-specific wake would have used; the joined one remains.
  await test.api.json('POST', `/api/sessions/${primary.session.id}/stop`, {});
  await waitFor(async () => {
    await sandboxes.monitorTick();
    const row = await sandboxStatus(primary.sandboxId);
    return row.status === 'sleeping' ? undefined : row;
  }, 'sandbox waking through the remaining session');
});

it('resets a sandbox to a clean image: fresh workspace, timeline notice, fresh attach, audited', async () => {
  const { session, sandboxId, runner } = await readySession(test.api);
  const oldToken = test.provider.tokenOf(sandboxId);
  await runner.emit(session.id, 3, [
    {
      type: 'files.changed',
      payload: { turnId: 'turn-1', files: [], totalFiles: 1, linesAdded: 2, linesRemoved: 0 },
    },
  ]);
  const flagged = await waitFor(async () => {
    const answer = await list(test.api, `state=all&changesFor=${sandboxId}`);
    const row = answer.rows.find((entry) => entry.sandboxId === sandboxId);
    return row?.unpushedChanges === true ? row : undefined;
  }, 'unpushed changes reported');
  expect(flagged.unpushedChanges).toBe(true);
  // Ordinary lists keep the shape older pages and replicas know: no key at all.
  expect((await list(test.api)).rows[0]).not.toHaveProperty('unpushedChanges');
  const { generation: before } = await test.db
    .selectFrom('sandboxes')
    .select('generation')
    .where('id', '=', sandboxId)
    .executeTakeFirstOrThrow();

  const reset = await test.api.request(
    'POST',
    adminSandboxActionPath(home, sandboxId, 'reset'),
    {},
  );
  expect(reset.status).toBe(204);

  // The timeline names the administrator.
  const me = await test.api.json<Me>('GET', '/api/auth/me');
  const notice = await waitFor(async () => {
    const events = await test.db
      .selectFrom('session_events')
      .select(['seq', 'payload'])
      .where('session_id', '=', session.id)
      .where('type', '=', 'session.recovering')
      .execute();
    return events[0];
  }, 'reset notice');
  expect(JSON.stringify(notice.payload)).toContain(
    `reset to a clean image by ${me.displayName ?? me.email}`,
  );

  // A new generation starts from the image; the old runner is refused.
  const started = await waitFor(async () => {
    const row = await test.db
      .selectFrom('sandboxes')
      .select(['status', 'generation', 'volume_ref'])
      .where('id', '=', sandboxId)
      .executeTakeFirstOrThrow();
    return row.status === 'starting' ? row : undefined;
  }, 'fresh sandbox starting');
  // The provisioning job removed the old container and workspace first.
  expect(test.provider.removed).toContainEqual({ sandboxId, removeVolume: true });
  expect(started.generation).toBeGreaterThan(before);
  expect(test.provider.specs.get(sandboxId)?.existingVolumeRef).toBeUndefined();
  const newToken = test.provider.tokenOf(sandboxId);
  expect(newToken).not.toBe(oldToken);
  const stale = new FakeRunner(test.server.url, sandboxId, oldToken);
  test.cleanups.push(() => stale.close());
  await expect(stale.connect([], ['sandbox.sleep'])).rejects.toThrow();

  const fresh = new FakeRunner(test.server.url, sandboxId, newToken);
  test.cleanups.push(() => fresh.close());
  await fresh.connect([], ['sandbox.sleep', 'command.receipts', SHARED_SANDBOX_CAPABILITY]);
  const attach = await fresh.nextCommand('session.attach');
  expect(attach).toMatchObject({ sessionId: session.id, nextSeq: notice.seq + 1 });
  expect(attach.recovery).toBeUndefined();
  expect(attach.recoveryBranch).toBeUndefined();

  const [entry] = await test.db
    .selectFrom('audit_events')
    .select(['outcome', 'actor_user_id', 'metadata'])
    .where('action', '=', 'sandbox.reset')
    .where('target_id', '=', sandboxId)
    .execute();
  expect(entry).toMatchObject({
    outcome: 'success',
    actor_user_id: me.id,
    metadata: { via: 'admin', sessionId: session.id },
  });
});

it('refuses to reset while a session is stopping, and lets only admins reset', async () => {
  const primary = await readySession(test.api);
  const joined = await joinSession(primary);
  const member = await account('member', home);
  expect(
    (await member.request('POST', adminSandboxActionPath(home, primary.sandboxId, 'reset'), {}))
      .status,
  ).toBe(403);
  await test.api.json('POST', `/api/sessions/${joined.id}/stop`, {});
  const busy = await test.api.request(
    'POST',
    adminSandboxActionPath(home, primary.sandboxId, 'reset'),
    {},
  );
  expect(busy.status).toBe(409);
  expect(await busy.json()).toMatchObject({ code: 'busy' });
  expect(test.provider.removed.some((entry) => entry.removeVolume)).toBe(false);
  expect(await auditActions(primary.sandboxId)).toContain('sandbox.reset:denied');
});

it('finishes a reset whose removal was interrupted: the job runs again and the sessions resume', async () => {
  const { session, sandboxId } = await readySession(test.api);
  // The first attempt dies while removing (a crash or a lost engine); the
  // committed job runs again.
  const remove = vi
    .spyOn(test.provider, 'remove')
    .mockRejectedValueOnce(new Error('connection reset during removal'));
  const reset = await test.api.request(
    'POST',
    adminSandboxActionPath(home, sandboxId, 'reset'),
    {},
  );
  expect(reset.status).toBe(204);
  const started = await waitFor(
    async () => {
      const row = await test.db
        .selectFrom('sandboxes')
        .select(['status', 'status_reason'])
        .where('id', '=', sandboxId)
        .executeTakeFirstOrThrow();
      return row.status === 'starting' ? row : undefined;
    },
    'fresh sandbox after the retried removal',
    30_000,
  );
  expect(started.status_reason).toBeNull();
  expect(remove.mock.calls.filter(([, options]) => options.removeVolume).length).toBeGreaterThan(1);
  remove.mockRestore();
  const row = await test.db
    .selectFrom('sessions')
    .select('status')
    .where('id', '=', session.id)
    .executeTakeFirstOrThrow();
  expect(['stopped', 'crashed', 'failed']).not.toContain(row.status);
  expect(await auditActions(sandboxId)).toEqual(['sandbox.reset:success']);
});

it('fails the sandbox with a clear reason when its old workspace cannot be removed', async () => {
  const { sandboxId } = await readySession(test.api);
  const remove = vi
    .spyOn(test.provider, 'remove')
    .mockRejectedValue(new Error('volume is in use by another container'));
  const reset = await test.api.request(
    'POST',
    adminSandboxActionPath(home, sandboxId, 'reset'),
    {},
  );
  expect(reset.status).toBe(204);
  const failed = await waitFor(
    async () => {
      const row = await test.db
        .selectFrom('sandboxes')
        .select(['status', 'status_reason'])
        .where('id', '=', sandboxId)
        .executeTakeFirstOrThrow();
      return row.status === 'failed' ? row : undefined;
    },
    'sandbox failed after the last removal attempt',
    60_000,
  );
  remove.mockRestore();
  expect(failed.status_reason).toContain('could not remove the old container and workspace');
  expect(failed.status_reason).toContain('volume is in use by another container');
});

/** Resets a sandbox, then connects a fresh runner and collects the attaches it receives. */
async function resetAndAttach(sandboxId: string, count: number) {
  const reset = await test.api.request(
    'POST',
    adminSandboxActionPath(home, sandboxId, 'reset'),
    {},
  );
  expect(reset.status).toBe(204);
  await waitFor(async () => {
    const row = await sandboxStatus(sandboxId);
    return row.status === 'starting' ? row : undefined;
  }, 'fresh sandbox starting');
  const fresh = new FakeRunner(test.server.url, sandboxId, test.provider.tokenOf(sandboxId));
  test.cleanups.push(() => fresh.close());
  await fresh.connect(
    [],
    ['sandbox.sleep', 'command.receipts', SHARED_SANDBOX_CAPABILITY, WORKSPACE_SEED_CAPABILITY],
  );
  const attaches = [];
  for (let index = 0; index < count; index += 1)
    attaches.push(await fresh.nextCommand('session.attach'));
  return attaches;
}

it('resets a shared sandbox: the session in the common checkout clones it, the worker links', async () => {
  const primary = await readySession(test.api);
  const joined = await joinSession(primary);
  const attaches = await resetAndAttach(primary.sandboxId, 2);
  const bySession = new Map(attaches.map((attach) => [attach.sessionId, attach]));
  expect(bySession.get(primary.session.id)?.sharedWorkspace).toBeUndefined();
  expect(bySession.get(joined.id)?.sharedWorkspace).toBe(true);
  expect(await auditActions(primary.sandboxId)).toEqual(['sandbox.reset:success']);
});

it('resets a shared sandbox whose only sessions joined it: their attaches stay linked, the first to prepare seeds', async () => {
  const primary = await readySession(test.api);
  const first = await joinSession(primary);
  const second = await joinSession(primary);
  // The session that cloned the checkout has ended; its workers remain.
  await test.db
    .updateTable('sessions')
    .set({ status: 'stopped' })
    .where('id', '=', primary.session.id)
    .execute();
  const attaches = await resetAndAttach(primary.sandboxId, 2);
  expect(attaches.map((attach) => attach.sessionId).sort()).toEqual([first.id, second.id].sort());
  // No session is singled out to clone, so none can stop and leave the others
  // without a checkout: the runner seeds it from whichever prepares first.
  expect(attaches.map((attach) => attach.sharedWorkspace)).toEqual([true, true]);
});

it('refuses to reset a shared sandbox whose runner image cannot seed the common checkout', async () => {
  const primary = await readySession(test.api, undefined, []);
  await joinSession(primary);
  const refused = await test.api.request(
    'POST',
    adminSandboxActionPath(home, primary.sandboxId, 'reset'),
    {},
  );
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ code: 'shared_workspace' });
  expect(await sandboxStatus(primary.sandboxId)).toEqual({ status: 'running' });
  expect(test.provider.removed.some((entry) => entry.removeVolume)).toBe(false);
  expect(await auditActions(primary.sandboxId)).toEqual(['sandbox.reset:denied']);
});

it('refuses to reset a suspended sandbox when restarting it would exceed a quota', async () => {
  const { session, sandboxId, runner } = await readySession(test.api);
  expect(
    (await test.api.request('POST', adminSandboxActionPath(home, sandboxId, 'sleep'), {})).status,
  ).toBe(204);
  const command = await runner.nextCommand('sandbox.sleep');
  await runner.emit(session.id, 3, [
    { type: 'session.sleeping', payload: { commandId: command.commandId } },
  ]);
  const sandboxes = test.server.app.get(SandboxesService);
  await waitFor(async () => {
    await sandboxes.monitorTick();
    const row = await sandboxStatus(sandboxId);
    return row.status === 'sleeping' ? row : undefined;
  }, 'sandbox asleep');
  // One sandbox per user, and the owner's other session holds it.
  await test.api.json('PUT', SANDBOX_SETTINGS_ROUTE, { 'sandboxes.runningPerPerson': 1 });
  await readySession(test.api);
  const capped = await test.api.request(
    'POST',
    adminSandboxActionPath(home, sandboxId, 'reset'),
    {},
  );
  expect(capped.status).toBe(429);
  expect(await capped.json()).toMatchObject({ code: 'quota' });
  expect(test.provider.removed.some((entry) => entry.removeVolume)).toBe(false);
  expect(await sandboxStatus(sandboxId)).toEqual({ status: 'sleeping' });
});

it('queues a reset on its own job queue, which only servers that know resets claim', async () => {
  const { sandboxId } = await readySession(test.api);
  // Removal waits, so the reset job stays active while the queues are read.
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const remove = vi.spyOn(test.provider, 'remove').mockImplementation(async () => {
    await held;
  });
  const reset = await test.api.request(
    'POST',
    adminSandboxActionPath(home, sandboxId, 'reset'),
    {},
  );
  expect(reset.status).toBe(204);
  const { rows } = await sql<{ name: string; state: string }>`
    select name, state from pgboss.job
    where singleton_key = ${sandboxId} and name in ('sandbox.provision', 'sandbox.reset')
      and state in ('created', 'retry', 'active')
  `.execute(test.db);
  // An older server consumes sandbox.provision only: nothing there to claim.
  expect(rows.map((row) => row.name)).toEqual(['sandbox.reset']);
  // The pending reset job keeps provisioning reconciliation from failing it.
  await test.server.app.get(SandboxesService).monitorTick();
  expect(await sandboxStatus(sandboxId)).toEqual({ status: 'provisioning' });
  release?.();
  remove.mockRestore();
  await waitFor(async () => {
    const row = await sandboxStatus(sandboxId);
    return row.status === 'starting' ? row : undefined;
  }, 'fresh sandbox starting');
});

it('does not leave a reset sandbox in provisioning when its reset job ended without running', async () => {
  const { session, sandboxId } = await readySession(test.api);
  // No server claims the job here (as if none knew resets), then it is failed.
  const sandboxes = test.server.app.get(SandboxesService);
  const handler = vi
    .spyOn(sandboxes as unknown as { startAfterReset: () => Promise<void> }, 'startAfterReset')
    .mockRejectedValue(new Error('not claimed'));
  const reset = await test.api.request(
    'POST',
    adminSandboxActionPath(home, sandboxId, 'reset'),
    {},
  );
  expect(reset.status).toBe(204);
  await sql`
    update pgboss.job set state = 'failed', completed_on = clock_timestamp()
    where name = 'sandbox.reset' and singleton_key = ${sandboxId}
  `.execute(test.db);
  await sandboxes.monitorTick();
  const row = await test.db
    .selectFrom('sandboxes')
    .select(['status', 'status_reason'])
    .where('id', '=', sandboxId)
    .executeTakeFirstOrThrow();
  handler.mockRestore();
  expect(row.status).toBe('failed');
  expect(row.status_reason).toContain('Provisioning job exhausted its attempts');
  const ended = await test.db
    .selectFrom('sessions')
    .select('status')
    .where('id', '=', session.id)
    .executeTakeFirstOrThrow();
  expect(ended.status).not.toBe('provisioning');
});

it("lists every session a reset sends back to a fresh clone, hiding other accounts' private conversations", async () => {
  const primary = await readySession(test.api);
  const joined = await joinSession(primary);
  const plain = await list(test.api);
  expect(plain.rows[0]).not.toHaveProperty('sessions');
  const asked = await list(test.api, `state=all&changesFor=${primary.sandboxId}`);
  expect(asked.rows[0]?.sessions?.map((session) => session.id)).toEqual([
    primary.session.id,
    joined.id,
  ]);

  // Another member's orchestrator conversation: only its owner reads it.
  const member = await account('admin', home);
  const theirs = await readySession(member);
  await test.db
    .updateTable('sessions')
    .set({ role: 'orchestrator' })
    .where('id', '=', theirs.session.id)
    .execute();
  const hidden = await list(test.api, `state=all&changesFor=${theirs.sandboxId}`);
  const row = hidden.rows.find((entry) => entry.sandboxId === theirs.sandboxId);
  expect(row?.sessions?.map((session) => session.title)).toEqual(['Private session']);
  expect(row?.session?.title).toBe('Private session');
  // Its owner sees the title.
  const own = await list(member, `state=all&changesFor=${theirs.sandboxId}`);
  expect(
    own.rows.find((entry) => entry.sandboxId === theirs.sandboxId)?.sessions?.[0]?.title,
  ).not.toBe('Private session');
});

it('refuses a shared reset onto a project image tag the provider does not verify, and accepts a digest', async () => {
  const primary = await readySession(test.api);
  await joinSession(primary);
  // The stub provider, like Kubernetes, pulls a tag as it is: the replacement
  // runner could be older than the one that announced workspace.seed.
  const useImage = (reference: string) =>
    sql`update sandboxes set image_source = ${JSON.stringify({ kind: 'image', reference })}::jsonb
      where id = ${primary.sandboxId}`.execute(test.db);
  await useImage('registry.example.test/team/app:latest');
  const tagged = await test.api.request(
    'POST',
    adminSandboxActionPath(home, primary.sandboxId, 'reset'),
    {},
  );
  expect(tagged.status).toBe(409);
  expect(await tagged.json()).toMatchObject({ code: 'shared_workspace' });
  expect(test.provider.removed.some((entry) => entry.removeVolume)).toBe(false);
  await useImage(`registry.example.test/team/app@sha256:${'a'.repeat(64)}`);
  const pinned = await test.api.request(
    'POST',
    adminSandboxActionPath(home, primary.sandboxId, 'reset'),
    {},
  );
  expect(pinned.status).toBe(204);
});

it("lists a project-less session's sandbox under its session's organization, and lets the admin act on it", async () => {
  const project = await readySession(test.api);
  // A chat: a session without a project, in its own sandbox.
  const member = await account('admin', home);
  const chat = await createSession(member, { name: 'side chat' });
  const sandboxId = chat.sandboxId ?? '';
  await waitForSandboxStart(member, chat.id);
  const runner = new FakeRunner(test.server.url, sandboxId, test.provider.tokenOf(sandboxId));
  test.cleanups.push(() => runner.close());
  await runner.connect([], ['sandbox.sleep', 'command.receipts']);
  await runner.nextCommand('session.attach');

  const all = await list(test.api);
  expect(all.rows.map((row) => row.sandboxId).sort()).toEqual(
    [project.sandboxId, sandboxId].sort(),
  );
  const row = all.rows.find((entry) => entry.sandboxId === sandboxId);
  expect(row).toMatchObject({ organization: { id: home }, project: null });
  // Only its creator reads a project-less session: the title is private to others.
  expect(row?.session?.title).toBe('Private session');
  const own = await list(member);
  expect(own.rows.find((entry) => entry.sandboxId === sandboxId)?.session?.title).toBe('side chat');
  // Scoped to its organization, and stoppable from the screen.
  expect((await list(test.api, `state=all&organizationId=${home}`)).rows).toHaveLength(2);
  const stop = await test.api.request('POST', adminSandboxActionPath(home, sandboxId, 'stop'), {});
  expect(stop.status).toBe(204);
  expect(await auditActions(sandboxId)).toEqual(['sandbox.stop:success']);
});

/** Starts a member's project-less chat and connects its runner. */
async function chatOf(owner: ApiClient, body: Record<string, unknown> = {}) {
  const chat = await createSession(owner, { name: 'side chat', ...body });
  const sandboxId = chat.sandboxId ?? '';
  await waitForSandboxStart(owner, chat.id);
  const runner = new FakeRunner(test.server.url, sandboxId, test.provider.tokenOf(sandboxId));
  test.cleanups.push(() => runner.close());
  await runner.connect([], ['sandbox.sleep', 'command.receipts']);
  await runner.nextCommand('session.attach');
  return { chat, sandboxId, runner };
}

it("hides another account's project-less clone URL, keeping the sandbox manageable", async () => {
  const member = await account('admin', home);
  const { sandboxId } = await chatOf(member, { repoUrl: REPO });
  const theirs = (await list(test.api)).rows.find((row) => row.sandboxId === sandboxId);
  expect(theirs?.repository).toBeNull();
  const own = (await list(member)).rows.find((row) => row.sandboxId === sandboxId);
  expect(own?.repository).toBe('acme/app');
});

it("reports a chat's isolation from the organization policy, as for a project's session", async () => {
  // The organization requires hardened sandboxes; the server's own default is standard.
  await test.api.json('PUT', `/api/organizations/${home}/policies`, {
    requireHardenedSandbox: true,
  });
  const project = await readySession(test.api);
  const { sandboxId } = await chatOf(await account('admin', home));
  const rows = (await list(test.api)).rows;
  expect(rows.find((row) => row.sandboxId === project.sandboxId)?.isolation.profile).toBe(
    'hardened',
  );
  // A chat without a project follows the same policy, the one layer there
  // is: it used to be provisioned with the instance defaults only.
  const chat = rows.find((row) => row.sandboxId === sandboxId);
  expect(chat?.organization?.id).toBe(home);
  expect(chat?.isolation.profile).toBe('hardened');
});

it('leaves unpushed work unknown for a sandbox whose session has no repository', async () => {
  const { sandboxId } = await chatOf(test.api);
  const row = (await list(test.api, `state=all&changesFor=${sandboxId}`)).rows.find(
    (entry) => entry.sandboxId === sandboxId,
  );
  // Without a Git checkout no turn reports files.changed: unknown, not clean.
  expect(row).not.toHaveProperty('unpushedChanges');
  expect(row?.sessions).toHaveLength(1);
});
