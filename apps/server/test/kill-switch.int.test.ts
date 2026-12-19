import {
  AutomationRunPageSchema,
  AutomationRunSchema,
  AutomationSchema,
  type CommandAccepted,
  type KillSwitchImpact,
  type KillSwitchState,
  type Me,
  NotificationListSchema,
  SANDBOX_WAKE_ATTEMPT_ENV,
  SHARED_SANDBOX_CAPABILITY,
  type SessionDetail,
  killSwitchImpactPath,
  killSwitchPath,
  turnAdmissionPath,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import * as killSwitchMigration from '../src/db/migrations/0929-kill-switch.js';
import { KillSwitchService } from '../src/kill-switch/kill-switch.service.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import { CommandsService } from '../src/sessions/commands.service.js';
import { FakeRunner, waitFor, waitForSandboxStart } from './harness.js';
import {
  attach,
  createProject,
  createSession,
  history,
  READY,
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
  waitForStatus,
} from './settings-harness.js';

const MESSAGE = /^Stopped by .+ at \d{4}-\d\d-\d\d \d\d:\d\d UTC: Rotating a leaked key$/;
const REASON = 'Rotating a leaked key';

let test: SettingsTestServer;
let owner: Me;
let other: Me;
let organization: { id: string; name: string };

beforeAll(async () => {
  // The monitor runs only when a test calls it, so wakes happen on cue.
  test = await startSettingsServer({ ORCH_MONITOR_INTERVAL_MS: '600000' });
  owner = await test.api.json('GET', '/api/auth/me');
  other = await test.other.json('GET', '/api/auth/me');
  const current = owner.currentOrganization;
  if (current == null) throw new Error('Missing fixture organization');
  organization = { id: current.id, name: current.name };
  await setRole('member');
});

afterEach(async () => {
  await test.api.request('DELETE', killSwitchPath(organization.id));
  await setRole('member');
  for (const cleanup of test.cleanups.splice(0).reverse()) await cleanup();
});

afterAll(async () => {
  await stopSettingsServer(test);
});

/**
 * Gives the second account a role in the organization.
 * @param role - The role.
 */
async function setRole(role: 'member' | 'admin'): Promise<void> {
  await test.db
    .insertInto('organization_members')
    .values({ organization_id: organization.id, user_id: other.id, role })
    .onConflict((conflict) =>
      conflict.columns(['organization_id', 'user_id']).doUpdateSet({ role }),
    )
    .execute();
}

function killSwitch(): KillSwitchService {
  return test.server.app.get(KillSwitchService);
}

function engage(api = test.api, confirmName = organization.name) {
  return api.request('POST', killSwitchPath(organization.id), { confirmName, reason: REASON });
}

function sandbox(id: string) {
  return test.db.selectFrom('sandboxes').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
}

/**
 * Queues a prompt as a background producer does (a worker report, a CI fix):
 * a user's prompt is refused while the switch is on, such prompts are held.
 * @param session - Session.
 * @param text - Prompt.
 * @returns The command id.
 */
async function queueInBackground(session: SessionDetail, text: string): Promise<string> {
  const commands = test.server.app.get(CommandsService);
  const sandboxId = session.sandboxId ?? '';
  const command = await commands.enqueue(test.db, sandboxId, {
    kind: 'session.prompt',
    sessionId: session.id,
    text,
  });
  commands.notify(sandboxId);
  return command.commandId;
}

function admit(session: SessionDetail, commandId: string, throughSeq: number) {
  return fetch(`${test.server.url}${turnAdmissionPath(session.id)}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${test.provider.tokenOf(session.sandboxId ?? '')}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ commandId, throughSeq }),
  });
}

/**
 * A ready session of a new project of the organization, with a connected runner.
 * @returns The session, its runner and the runner's next event seq.
 */
async function readySession() {
  const project = await createProject(test.api, { organizationId: organization.id });
  const session = await createSession(test.api, { projectId: project.id });
  const { runner, command } = await attach(test, session, [SHARED_SANDBOX_CAPABILITY]);
  await runner.emit(session.id, command.nextSeq, READY);
  return { project, session, runner, seq: command.nextSeq + READY.length };
}

async function auditCount(action: string): Promise<number> {
  const rows = await test.db
    .selectFrom('audit_events')
    .select('id')
    .where('action', '=', action)
    .where('organization_id', '=', organization.id)
    .execute();
  return rows.length;
}

it('stops turns and sandboxes, refuses new work, keeps queued prompts, and lifts without restarting', async () => {
  const { project, session, runner, seq } = await readySession();
  const sandboxId = session.sandboxId ?? '';
  // A turn runs, and a second prompt waits in the runner's queue.
  const accepted = await test.api.json<CommandAccepted>(
    'POST',
    `/api/sessions/${session.id}/prompts`,
    { text: 'Queued before the switch' },
    [202],
  );
  const queued = accepted.commandId;
  await runner.nextCommand('session.prompt');
  await runner.emit(session.id, seq, [
    { type: 'turn.started', payload: { turnId: 'running-turn' } },
    { type: 'user.message', payload: { commandId: queued, text: 'Queued before the switch' } },
  ]);
  await waitForStatus(test.api, session.id, 'running');
  const lastSeq = seq + 1;

  // Members cannot engage or lift it; admins see what it would stop.
  expect((await engage(test.other)).status).toBe(403);
  expect((await test.other.request('DELETE', killSwitchPath(organization.id))).status).toBe(403);
  expect((await test.other.request('GET', killSwitchImpactPath(organization.id))).status).toBe(403);
  expect(
    await test.api.json<KillSwitchImpact>('GET', killSwitchImpactPath(organization.id)),
  ).toMatchObject({ runningTurns: 1, liveSandboxes: 1 });
  const wrong = await engage(test.api, 'Not the name');
  expect(wrong.status).toBe(400);
  expect(await wrong.json()).toMatchObject({ code: 'confirmation_mismatch' });

  await setRole('admin');
  const engaged = (await (await engage()).json()) as KillSwitchState;
  expect(engaged).toMatchObject({ engaged: true, reason: REASON, settling: true });
  expect(engaged.engagedBy?.id).toBe(owner.id);
  // Idempotent: a second engage keeps the first one's time and records nothing.
  const again = (await (await engage()).json()) as KillSwitchState;
  expect(again.engagedAt).toBe(engaged.engagedAt);
  expect(await auditCount('organization.kill_switch.engage')).toBe(1);
  // The member reads it too (the banner).
  expect(
    await test.other.json<KillSwitchState>('GET', killSwitchPath(organization.id)),
  ).toMatchObject({ engaged: true });
  // Other admins are notified.
  const engagedNotice = await waitFor(async () => {
    const list = NotificationListSchema.parse(await test.other.json('GET', '/api/notifications'));
    return list.notifications.find((item) => item.type === 'kill_switch');
  }, 'kill switch notification');
  expect(engagedNotice.title).toBe('All agents stopped');

  // The running turn is interrupted.
  expect(await runner.nextCommand('session.cancel')).toMatchObject({ sessionId: session.id });

  // The queued prompt is held: 409, so the runner keeps it and asks again.
  const held = await admit(session, queued, lastSeq);
  expect(held.status).toBe(409);
  const refusal = (await held.json()) as { code: string; message: string };
  expect(refusal.code).toBe('kill_switch_engaged');
  expect(refusal.message).toMatch(MESSAGE);

  // New sessions are refused, automation runs fail with the message.
  const created = await test.api.request('POST', '/api/sessions', {
    name: 'refused',
    projectId: project.id,
  });
  expect(created.status).toBe(429);
  expect(await created.json()).toMatchObject({ code: 'kill_switch_engaged' });
  // Joining the running sandbox is a new session too.
  const joined = await test.api.request('POST', '/api/sessions', {
    name: 'refused join',
    projectId: project.id,
    shareSandboxWithSessionId: session.id,
    parentSessionId: session.id,
  });
  expect(joined.status).toBe(429);
  expect(await joined.json()).toMatchObject({ code: 'kill_switch_engaged' });
  const automation = AutomationSchema.parse(
    await test.api.json(
      'POST',
      `/api/projects/${project.id}/automations`,
      {
        name: 'Nightly triage',
        prompt: 'Summarize issues.',
        schedule: { cron: '0 6 * * *', timeZone: 'Europe/Paris' },
        agent: { driver: 'fake' },
      },
      [201],
    ),
  );
  const run = AutomationRunSchema.parse(
    await test.api.json('POST', `/api/automations/${automation.id}/run`, undefined, [201]),
  );
  const failed = await waitFor(async () => {
    const page = AutomationRunPageSchema.parse(
      await test.api.json('GET', `/api/automations/${automation.id}/runs`),
    );
    return page.runs.find((entry) => entry.id === run.id && entry.status === 'failed');
  }, 'failed automation run');
  expect(failed.message).toMatch(MESSAGE);

  // After the grace period the sandbox is suspended though its turn and
  // queue are not done: compute removed, volume kept.
  await killSwitch().sweep(new Date(Date.now() + 16_000));
  await waitFor(
    async () => ((await sandbox(sandboxId)).status === 'sleeping' ? true : undefined),
    'suspended',
  );
  await killSwitch().drain();
  expect((await test.provider.inspect(sandboxId)).status).toBe('missing');
  expect(test.provider.removed.at(-1)).toEqual({ sandboxId, removeVolume: false });
  const asleep = await sandbox(sandboxId);
  expect(asleep.volume_ref).not.toBeNull();
  await killSwitch().sweep();
  expect(
    await test.api.json<KillSwitchState>('GET', killSwitchPath(organization.id)),
  ).toMatchObject({ engaged: true, settling: false });

  // A prompt queued now (by a background producer) asks for a wake, refused with the message.
  const sentWhileStopped = { commandId: await queueInBackground(session, 'Sent while stopped') };
  await test.server.app.get(SandboxesService).monitorTick();
  const refused = await sandbox(sandboxId);
  expect(refused.status).toBe('wake_failed');
  expect(refused.status_reason).toMatch(MESSAGE);

  // Lifting is audited, idempotent and notifies the other admins.
  const lifted = (await (
    await test.api.request('DELETE', killSwitchPath(organization.id))
  ).json()) as KillSwitchState;
  expect(lifted).toMatchObject({ engaged: false, liftedBy: { id: owner.id } });
  const liftedAgain = (await (
    await test.api.request('DELETE', killSwitchPath(organization.id))
  ).json()) as KillSwitchState;
  expect(liftedAgain.liftedAt).toBe(lifted.liftedAt);
  expect(await auditCount('organization.kill_switch.lift')).toBe(1);
  await waitFor(async () => {
    const list = NotificationListSchema.parse(await test.other.json('GET', '/api/notifications'));
    return list.notifications.find((item) => item.title === 'Agents can run again');
  }, 'lift notification');

  // Nothing restarts by itself.
  await test.server.app.get(SandboxesService).monitorTick();
  expect((await sandbox(sandboxId)).status).toBe('wake_failed');

  // The owner resumes the session: the sandbox wakes on the same volume and
  // the prompts are still there and admitted.
  await test.api.json('POST', `/api/sessions/${session.id}/prompts`, { text: 'Resume' }, [202]);
  await test.server.app.get(SandboxesService).monitorTick();
  await waitForSandboxStart(test.api, session.id);
  expect(test.provider.specs.get(sandboxId)?.existingVolumeRef).toBe(asleep.volume_ref);
  const woken = new FakeRunner(test.server.url, sandboxId, test.provider.tokenOf(sandboxId));
  test.cleanups.push(() => woken.close());
  await woken.connect([{ sessionId: session.id, lastSeq }]);
  const attemptId = test.provider.specs.get(sandboxId)?.env[SANDBOX_WAKE_ATTEMPT_ENV] ?? '';
  await woken.emit(session.id, lastSeq + 1, [
    { type: 'session.resume_result', payload: { attemptId, error: null } },
  ]);
  await test.server.app.get(SandboxesService).monitorTick();
  expect((await sandbox(sandboxId)).status).toBe('running');
  expect((await woken.nextCommand('session.prompt')).commandId).toBe(sentWhileStopped.commandId);
  const events = await history(test.api, session.id);
  expect(
    events.some(
      (event) =>
        event.type === 'prompt.cancelled' &&
        (event.payload as { commandId: string }).commandId === queued,
    ),
  ).toBe(false);
  expect((await admit(session, queued, lastSeq + 1)).status).toBe(204);
});

it('finishes the job on boot when the server stopped right after engaging', async () => {
  const { session, runner, seq } = await readySession();
  await runner.emit(session.id, seq, [{ type: 'turn.started', payload: { turnId: 'boot-turn' } }]);
  await waitForStatus(test.api, session.id, 'running');
  // Only the restarted server may do the work: stop this one's sweep.
  await killSwitch().onModuleDestroy();
  // Engaged a minute ago, then the server went down before any sweep ran.
  const engagedAt = new Date(Date.now() - 60_000);
  const values = {
    engaged_at: engagedAt,
    engaged_by: owner.id,
    engaged_by_name: owner.email,
    reason: REASON,
    lifted_at: null,
    lifted_by: null,
    lifted_by_name: null,
    settled_at: null,
  };
  await test.db
    .insertInto('organization_kill_switches')
    .values({ organization_id: organization.id, ...values })
    .onConflict((conflict) => conflict.column('organization_id').doUpdateSet(values))
    .execute();
  const restarted = await startSettingsServer(
    { ORCH_MONITOR_INTERVAL_MS: '600000' },
    { database: test.database, provider: test.provider },
  );
  try {
    // The boot sweep interrupts the turn and, past the grace period, suspends the sandbox.
    await waitFor(
      () =>
        test.db
          .selectFrom('runner_commands')
          .select('id')
          .where('session_id', '=', session.id)
          .where('kind', '=', 'session.cancel')
          .executeTakeFirst(),
      'interruption queued on boot',
    );
    await waitFor(
      async () =>
        (await sandbox(session.sandboxId ?? '')).status === 'sleeping' ? true : undefined,
      'suspended on boot',
    );
    await waitFor(async () => {
      const row = await test.db
        .selectFrom('organization_kill_switches')
        .select('settled_at')
        .where('organization_id', '=', organization.id)
        .executeTakeFirstOrThrow();
      return row.settled_at ?? undefined;
    }, 'settled on boot');
  } finally {
    await stopSettingsServer(restarted, true);
    // Later tests rely on this server's sweep again.
    killSwitch().onApplicationBootstrap();
  }
});

it('does nothing for an organization whose switch is off', async () => {
  const { session } = await readySession();
  await killSwitch().sweep(new Date(Date.now() + 60_000));
  expect((await sandbox(session.sandboxId ?? '')).status).toBe('running');
  expect(
    await test.api.json<KillSwitchState>('GET', killSwitchPath(organization.id)),
  ).toMatchObject({ engaged: false, settling: false });
});

/**
 * A ready session whose turn is running, so no sweep suspends it before the
 * grace period ends.
 * @param turnId - Turn id.
 * @returns The session.
 */
async function runningSession(turnId: string): Promise<SessionDetail> {
  return (await runningTurn(turnId)).session;
}

/**
 * A ready session whose turn is running, with its runner.
 * @param turnId - Turn id.
 * @returns The session, its runner and the runner's next event seq.
 */
async function runningTurn(turnId: string) {
  const { session, runner, seq } = await readySession();
  await runner.emit(session.id, seq, [{ type: 'turn.started', payload: { turnId } }]);
  await waitForStatus(test.api, session.id, 'running');
  return { session, runner, seq: seq + 1 };
}

async function settling(): Promise<boolean> {
  return (await test.api.json<KillSwitchState>('GET', killSwitchPath(organization.id))).settling;
}

/** Waits until a statement of this database waits on a lock, or 2 s pass. */
async function someoneWaitsOnALock(): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const { rows } = await sql<{ count: string }>`
      select count(*)::text as count from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `.execute(test.db);
    if (rows[0]?.count !== '0') return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Records a sandbox-wide access, as an admin wake does: activity with no
 * accessing session.
 * @param sandboxId - Sandbox.
 */
async function touchSandbox(sandboxId: string): Promise<void> {
  await test.db
    .updateTable('sandboxes')
    .set({ idle_activity_at: sql<Date>`clock_timestamp()`, idle_access_session_id: null })
    .where('id', '=', sandboxId)
    .execute();
}

function holdOf(sandboxId: string) {
  return test.db
    .selectFrom('kill_switch_wake_holds')
    .selectAll()
    .where('sandbox_id', '=', sandboxId)
    .executeTakeFirst();
}

function sleeping(sandboxId: string) {
  return waitFor(
    async () => ((await sandbox(sandboxId)).status === 'sleeping' ? true : undefined),
    `sandbox ${sandboxId} sleeping`,
  );
}

it('suspends each sandbox independently of a slow provider stop', async () => {
  const slow = await runningSession('slow-turn');
  const fast = await runningSession('fast-turn');
  const slowId = slow.sandboxId ?? '';
  const fastId = fast.sandboxId ?? '';
  expect((await engage()).status).toBe(200);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stop = test.provider.stop.bind(test.provider);
  const stopped = new Set<string>();
  test.provider.stop = async (id: string) => {
    if (id === slowId) await gate;
    await stop(id);
    stopped.add(id);
  };
  try {
    const pass = killSwitch().sweep(new Date(Date.now() + 16_000));
    await sleeping(fastId);
    await waitFor(
      () => (stopped.has(fastId) ? true : undefined),
      'fast sandbox stopped while the slow stop hangs',
    );
    expect(stopped.has(slowId)).toBe(false);
    release();
    await pass;
    await killSwitch().drain();
    expect(stopped.has(slowId)).toBe(true);
  } finally {
    release();
    test.provider.stop = stop;
  }
});

it('does not suspend a sandbox once the switch is lifted mid-sweep', async () => {
  const session = await runningSession('fenced-turn');
  const sandboxId = session.sandboxId ?? '';
  expect((await engage()).status).toBe(200);
  const inspect = test.provider.inspect.bind(test.provider);
  test.provider.inspect = async (id: string) => {
    if (id === sandboxId) {
      // The admin lifts it between the sweep's read and its suspension.
      test.provider.inspect = inspect;
      expect((await test.api.request('DELETE', killSwitchPath(organization.id))).status).toBe(200);
    }
    return inspect(id);
  };
  try {
    await killSwitch().sweep(new Date(Date.now() + 16_000));
    await killSwitch().drain();
  } finally {
    test.provider.inspect = inspect;
  }
  expect((await sandbox(sandboxId)).status).toBe('running');
  expect((await test.provider.inspect(sandboxId)).status).toBe('running');
});

it('keeps settling while a suspended sandbox still has compute', async () => {
  const session = await runningSession('stuck-turn');
  const sandboxId = session.sandboxId ?? '';
  expect((await engage()).status).toBe(200);
  const stop = test.provider.stop.bind(test.provider);
  test.provider.stop = (id: string) =>
    id === sandboxId ? Promise.reject(new Error('provider unavailable')) : stop(id);
  try {
    await killSwitch().sweep(new Date(Date.now() + 16_000));
    await killSwitch().drain();
  } finally {
    test.provider.stop = stop;
  }
  const stuck = await sandbox(sandboxId);
  expect(stuck.status).toBe('sleeping');
  expect(stuck.provider_ref).not.toBeNull();
  expect(
    await test.api.json<KillSwitchState>('GET', killSwitchPath(organization.id)),
  ).toMatchObject({ engaged: true, settling: true });
  // The monitor finishes the stop; the next sweep reports the switch settled.
  await test.server.app.get(SandboxesService).monitorTick();
  expect((await sandbox(sandboxId)).provider_ref).toBeNull();
  await killSwitch().sweep(new Date(Date.now() + 16_000));
  expect(
    await test.api.json<KillSwitchState>('GET', killSwitchPath(organization.id)),
  ).toMatchObject({ engaged: true, settling: false });
});

it('does not wake a suspended sandbox for work queued before the lift', async () => {
  const session = await runningSession('held-turn');
  const sandboxId = session.sandboxId ?? '';
  expect((await engage()).status).toBe(200);
  await killSwitch().sweep(new Date(Date.now() + 16_000));
  await killSwitch().drain();
  await sleeping(sandboxId);
  // Queued while stopped, and a sandbox-wide access (no session, as an
  // admin wake records it); the monitor has not run since.
  await queueInBackground(session, 'Later');
  await touchSandbox(sandboxId);
  expect((await test.api.request('DELETE', killSwitchPath(organization.id))).status).toBe(200);
  const monitor = test.server.app.get(SandboxesService);
  await monitor.monitorTick();
  expect((await sandbox(sandboxId)).status).toBe('sleeping');
  expect(await holdOf(sandboxId)).toBeDefined();
  // An access after the lift wakes it and releases the hold.
  await touchSandbox(sandboxId);
  await monitor.monitorTick();
  expect((await sandbox(sandboxId)).status).toBe('waking');
  expect(await holdOf(sandboxId)).toBeUndefined();
});

it('keeps the lift cutoff for a sandbox whose provider stop was still running', async () => {
  const session = await runningSession('in-flight-turn');
  const sandboxId = session.sandboxId ?? '';
  expect((await engage()).status).toBe(200);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stop = test.provider.stop.bind(test.provider);
  test.provider.stop = async (id: string) => {
    if (id === sandboxId) await gate;
    return stop(id);
  };
  try {
    const pass = killSwitch().sweep(new Date(Date.now() + 16_000));
    await sleeping(sandboxId);
    expect((await sandbox(sandboxId)).provider_ref).not.toBeNull();
    // Queued while stopped, then lifted while the provider stop still runs.
    await queueInBackground(session, 'Later');
    expect((await test.api.request('DELETE', killSwitchPath(organization.id))).status).toBe(200);
    release();
    await pass;
    await killSwitch().drain();
  } finally {
    release();
    test.provider.stop = stop;
  }
  const monitor = test.server.app.get(SandboxesService);
  await monitor.monitorTick();
  const held = await sandbox(sandboxId);
  expect(held.provider_ref).toBeNull();
  expect(held.status).toBe('sleeping');
  expect(await holdOf(sandboxId)).toBeDefined();
  // A prompt sent after the lift wakes it.
  await test.api.json('POST', `/api/sessions/${session.id}/prompts`, { text: 'Resume' }, [202]);
  await monitor.monitorTick();
  await waitForSandboxStart(test.api, session.id);
});

it('rolls its migration back and forward', async () => {
  const tables = async () =>
    (
      await sql<{ holds: string | null; switches: string | null }>`
        select to_regclass('kill_switch_wake_holds')::text as holds,
          to_regclass('organization_kill_switches')::text as switches
      `.execute(test.db)
    ).rows[0];
  await killSwitchMigration.down(test.db);
  expect(await tables()).toEqual({ holds: null, switches: null });
  await killSwitchMigration.up(test.db);
  expect(await tables()).toEqual({
    holds: 'kill_switch_wake_holds',
    switches: 'organization_kill_switches',
  });
});

it('lifts without deadlocking a writer that references the sandbox and the organization', async () => {
  const session = await runningSession('lock-turn');
  const sandboxId = session.sandboxId ?? '';
  expect((await engage()).status).toBe(200);
  await killSwitch().sweep(new Date(Date.now() + 16_000));
  await killSwitch().drain();
  await sleeping(sandboxId);
  let lift: Promise<number> = Promise.resolve(0);
  // A prompt with an attachment: foreign keys to the sandbox, then the organization.
  await test.db.transaction().execute(async (tx) => {
    await tx
      .selectFrom('sandboxes')
      .select('id')
      .where('id', '=', sandboxId)
      .forKeyShare()
      .execute();
    lift = test.api
      .request('DELETE', killSwitchPath(organization.id))
      .then((response) => response.status);
    await Promise.race([lift, someoneWaitsOnALock()]);
    await tx
      .selectFrom('organizations')
      .select('id')
      .where('id', '=', organization.id)
      .forKeyShare()
      .execute();
  });
  expect(await lift).toBe(200);
});

it('keeps settling while a stop or a failed-start cleanup is unfinished', async () => {
  const session = await runningSession('cleanup-turn');
  const sandboxId = session.sandboxId ?? '';
  expect((await engage()).status).toBe(200);
  const sweepUntilSettled = () =>
    waitFor(async () => {
      await killSwitch().sweep(new Date(Date.now() + 16_000));
      return (await settling()) ? undefined : true;
    }, 'settled');
  await sweepUntilSettled();
  const before = await sandbox(sandboxId);
  // A user's stop whose provider call failed: still `stopping`, compute may live.
  await test.db
    .updateTable('sandboxes')
    .set({ status: 'stopping', provider_ref: `stub-${sandboxId}` })
    .where('id', '=', sandboxId)
    .execute();
  await killSwitch().sweep(new Date(Date.now() + 16_000));
  expect(await settling()).toBe(true);
  // A failed wake whose cleanup is pending.
  await test.db
    .updateTable('sandboxes')
    .set({ status: 'wake_failed', provider_ref: before.provider_ref, cleanup_pending: true })
    .where('id', '=', sandboxId)
    .execute();
  await killSwitch().sweep(new Date(Date.now() + 16_000));
  expect(await settling()).toBe(true);
  await test.db
    .updateTable('sandboxes')
    .set({ status: before.status, cleanup_pending: false })
    .where('id', '=', sandboxId)
    .execute();
  await sweepUntilSettled();
});

it('suspends a sandbox that becomes eligible while an earlier stop is still running', async () => {
  const idle = await readySession();
  const busy = await runningTurn('late-turn');
  const idleId = idle.session.sandboxId ?? '';
  const busyId = busy.session.sandboxId ?? '';
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stop = test.provider.stop.bind(test.provider);
  test.provider.stop = async (id: string) => {
    if (id === idleId) await gate;
    return stop(id);
  };
  try {
    // The engage's own pass suspends the idle sandbox, whose stop hangs, and
    // leaves the busy one its grace period.
    expect((await engage()).status).toBe(200);
    await sleeping(idleId);
    expect((await sandbox(busyId)).status).toBe('running');
    // The busy turn ends: a later pass suspends it though the first stop hangs.
    await busy.runner.emit(busy.session.id, busy.seq, [
      {
        type: 'turn.completed',
        payload: { turnId: 'late-turn', stopReason: 'cancelled', usage: null },
      },
    ]);
    await waitFor(
      async () => ((await sandbox(busyId)).status === 'sleeping' ? true : undefined),
      'busy sandbox suspended while the idle stop hangs',
      15_000,
    );
  } finally {
    release();
    test.provider.stop = stop;
  }
});

it('refuses a new prompt before accepting it while the switch is on, and takes it after the lift', async () => {
  const { session } = await readySession();
  const sandboxId = session.sandboxId ?? '';
  expect((await engage()).status).toBe(200);
  const prompts = () =>
    test.db
      .selectFrom('runner_commands')
      .select('id')
      .where('session_id', '=', session.id)
      .where('kind', '=', 'session.prompt')
      .execute();
  const before = (await prompts()).length;
  const refused = await test.api.request('POST', `/api/sessions/${session.id}/prompts`, {
    text: 'Refused while stopped',
  });
  expect(refused.status).toBe(409);
  const body = (await refused.json()) as { code: string; message: string };
  expect(body.code).toBe('kill_switch_engaged');
  expect(body.message).toMatch(MESSAGE);
  // Nothing queued, so nothing asks the sandbox to wake and fail.
  expect(await prompts()).toHaveLength(before);
  await killSwitch().sweep(new Date(Date.now() + 16_000));
  await killSwitch().drain();
  await test.server.app.get(SandboxesService).monitorTick();
  expect((await sandbox(sandboxId)).status).not.toBe('wake_failed');
  const detail = await test.api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
  expect(detail.status).not.toBe('failed');
  expect((await test.api.request('DELETE', killSwitchPath(organization.id))).status).toBe(200);
  expect(
    (
      await test.api.request('POST', `/api/sessions/${session.id}/prompts`, {
        text: 'After the lift',
      })
    ).status,
  ).toBe(202);
});

it('refuses a prompt that races an engagement, with nothing queued', async () => {
  const { session } = await readySession();
  const prompts = async () =>
    (
      await test.db
        .selectFrom('runner_commands')
        .select('id')
        .where('session_id', '=', session.id)
        .where('kind', '=', 'session.prompt')
        .execute()
    ).length;
  const before = await prompts();
  let sent: Promise<Response> = Promise.resolve(new Response());
  // An engagement in progress: it holds the organization and has stored the
  // switch, not committed yet, when the prompt arrives.
  await test.db.transaction().execute(async (tx) => {
    await tx
      .selectFrom('organizations')
      .select('id')
      .where('id', '=', organization.id)
      .forNoKeyUpdate()
      .execute();
    const values = {
      engaged_at: new Date(),
      engaged_by: owner.id,
      engaged_by_name: owner.email,
      reason: REASON,
      lifted_at: null,
      lifted_by: null,
      lifted_by_name: null,
      settled_at: null,
    };
    await tx
      .insertInto('organization_kill_switches')
      .values({ organization_id: organization.id, ...values })
      .onConflict((conflict) => conflict.column('organization_id').doUpdateSet(values))
      .execute();
    sent = test.api.request('POST', `/api/sessions/${session.id}/prompts`, {
      text: 'Racing the engagement',
    });
    await Promise.race([sent, someoneWaitsOnALock()]);
  });
  const answer = await sent;
  expect(answer.status).toBe(409);
  expect(await answer.json()).toMatchObject({ code: 'kill_switch_engaged' });
  expect(await prompts()).toBe(before);
});
