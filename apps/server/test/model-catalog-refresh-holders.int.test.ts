// What keeps "Refresh models" from running on an agent account, and what
// does not: only a container that may still run a CLI on the account's
// credential volume, a session at work, or a sign-in in progress. A session
// that ended, or one whose sandbox is suspended, holds nothing. The refusal
// names what holds the account.
import { randomBytes, randomUUID } from 'node:crypto';
import {
  agentCatalogRefreshPath,
  type AgentAccount,
  type AgentCatalogRefresh,
  type AgentLogin,
  type DriverInfo,
  type Me,
  runnerAgentLoginCodePath,
  runnerAgentLoginResultPath,
  type SessionDetail,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentLoginsService } from '../src/agent-accounts/agent-logins.service.js';
import { ModelCatalogRefreshService } from '../src/agent-accounts/model-catalog-refresh.service.js';
import { storeAccountCatalog } from '../src/agent-accounts/model-catalog.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import { type ApiClient, RUNNER_EPOCH_HEADERS, waitFor, waitForSandboxStart } from './harness.js';
import { RecordingLogger } from './import-fixtures.js';
import {
  connectRunner,
  createSession,
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
} from './settings-harness.js';

const KEY = ['sk', 'ant', `api03-Dummy${randomUUID().replaceAll('-', '')}`].join('-');
const OLD = { id: 'claude-sonnet-1', label: 'Sonnet 1', isDefault: false, supportedEfforts: [] };

let test: SettingsTestServer;
let logger: RecordingLogger;
let me: Me;

beforeEach(async () => {
  logger = new RecordingLogger('error');
  test = await startSettingsServer(
    {
      ORCH_MAX_SANDBOXES: '8',
      ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
      ORCH_SANDBOX_AGENTS_IMAGE: 'agents-image:test',
      ORCH_SANDBOX_IDLE_STOP_MINUTES: '1',
      // The tests drive the background passes themselves.
      ORCH_MONITOR_INTERVAL_MS: '3600000',
    },
    { logger },
  );
  me = await test.api.json<Me>('GET', '/api/auth/me');
});

afterEach(async () => {
  await stopSettingsServer(test);
});

/** A signed-in CLI account of the caller: its credentials live on its own volume. */
async function signedIn(agent: 'claude-code' | 'codex' = 'claude-code'): Promise<string> {
  const id = randomUUID();
  await test.db
    .insertInto('agent_accounts')
    .values({
      id,
      user_id: me.id,
      agent,
      kind: 'cli_login',
      signed_in: true,
      label: `${agent} sign-in`,
      sealed: null,
      key_id: null,
      hint: null,
      last_sign_in_at: new Date(),
    })
    .execute();
  return id;
}

/** Asks for a refresh as the button does. */
async function refresh(accountId: string, api: ApiClient = test.api) {
  const response = await api.request('POST', agentCatalogRefreshPath(accountId));
  return {
    status: response.status,
    body: (await response.json()) as Partial<AgentCatalogRefresh> & {
      message?: string;
      code?: string;
      holder?: { kind: string; sessionId?: string | null; name?: string | null };
    },
  };
}

const scan = () => test.server.app.get(ModelCatalogRefreshService).scan();

/** Makes an account's catalog old enough for the periodic refresh. */
async function stale(accountId: string): Promise<void> {
  await storeAccountCatalog(test.db, accountId, [OLD]);
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await test.db
    .updateTable('agent_account_model_catalogs')
    .set({ fetched_at: old, probed_at: old })
    .where('account_id', '=', accountId)
    .execute();
}

/** The sandbox of the account's probe, once its container exists. */
function probeOf(accountId: string): Promise<string> {
  return waitFor(async () => {
    // The pass that provisions sign-in and probe containers; this server runs none on its own.
    await test.server.app.get(AgentLoginsService).tick();
    const row = await test.db
      .selectFrom('agent_logins')
      .select('id')
      .where('account_id', '=', accountId)
      .where('model_probe', '=', true)
      .where('cleaned_at', 'is', null)
      .executeTakeFirst();
    return row !== undefined && test.provider.specs.has(row.id) ? row.id : undefined;
  }, 'probe provisioning');
}

async function finishProbe(
  probeId: string,
  models: readonly object[] = [OLD],
  incomplete = false,
): Promise<void> {
  const result = await test.api.request(
    'POST',
    runnerAgentLoginResultPath(probeId),
    { outcome: 'succeeded', models, ...(incomplete ? { modelsIncomplete: true } : {}) },
    { Authorization: `Bearer ${test.provider.tokenOf(probeId)}`, ...RUNNER_EPOCH_HEADERS },
  );
  expect(result.status).toBe(204);
}

/** A session of the account whose sandbox started (its container mounts the account's volume). */
async function started(accountId: string, name: string, driver = 'claude-code') {
  const session = await createSession(test.api, {
    name,
    driver: driver as SessionDetail['driver'],
    accountId,
  });
  await waitForSandboxStart(test.api, session.id);
  return session;
}

const sandboxRow = (id: string) =>
  test.db.selectFrom('sandboxes').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

describe('a session that ended', () => {
  it.each(['the button', 'the periodic refresh'] as const)(
    'does not keep %s from refreshing a sign-in account',
    async (trigger) => {
      const accountId = await signedIn();
      const session = await started(accountId, 'Finished work');
      expect((await refresh(accountId)).status).toBe(409);
      await test.api.json('POST', `/api/sessions/${session.id}/stop`);
      const ended = await waitFor(async () => {
        const row = await sandboxRow(session.sandboxId ?? '');
        return row.status === 'stopped' ? row : undefined;
      }, 'the sandbox to stop');
      // What the lifecycle leaves on the row: the container is gone, its
      // reference is not cleared. That is not a mounted volume.
      expect(ended.agent_home_account_id).toBe(accountId);
      expect(test.provider.removed).toContainEqual({
        sandboxId: session.sandboxId,
        removeVolume: false,
      });

      if (trigger === 'the button') {
        // One refresh a minute: the refused attempt above does not count.
        const answer = await refresh(accountId);
        expect(answer.status, JSON.stringify(answer.body)).toBe(202);
        expect(answer.body.state).toBe('refreshing');
      } else {
        expect(await scan()).toBe(1);
      }
      const probe = await probeOf(accountId);
      expect(test.provider.specs.get(probe)?.agentHome).toEqual({ accountId });
      await finishProbe(probe);
    },
  );
});

describe('the state of the sandbox that mounted the account', () => {
  /** What the sandbox lifecycle writes for each state, and whether a container may still run. */
  const states: {
    name: string;
    sandbox: Record<string, unknown>;
    session: string;
    holder: string | null;
  }[] = [
    // No container: nothing can write the credential volume.
    {
      name: 'suspended, its compute stopped',
      sandbox: { status: 'sleeping', provider_ref: null },
      session: 'ready',
      holder: null,
    },
    { name: 'stopped', sandbox: { status: 'stopped' }, session: 'stopped', holder: null },
    { name: 'crashed', sandbox: { status: 'crashed' }, session: 'crashed', holder: null },
    {
      name: 'failed and cleaned up',
      sandbox: { status: 'failed', cleanup_pending: false },
      session: 'failed',
      holder: null,
    },
    {
      name: 'failed to wake and cleaned up',
      sandbox: { status: 'wake_failed', cleanup_pending: false, provider_ref: null },
      session: 'ready',
      holder: null,
    },
    // A container that runs, is about to, or may not be gone yet.
    {
      name: 'running under an idle session',
      sandbox: { status: 'running' },
      session: 'ready',
      holder: 'open_session',
    },
    {
      name: 'starting',
      sandbox: { status: 'starting' },
      session: 'provisioning',
      holder: 'running_session',
    },
    {
      name: 'being suspended',
      sandbox: { status: 'idle_stopping' },
      session: 'ready',
      holder: 'open_session',
    },
    {
      name: 'waking',
      sandbox: { status: 'waking', provider_ref: null },
      session: 'ready',
      holder: 'open_session',
    },
    {
      name: 'suspended with its stop still pending',
      sandbox: { status: 'sleeping' },
      session: 'ready',
      holder: 'sandbox_stopping',
    },
    {
      name: 'stopping',
      sandbox: { status: 'stopping' },
      session: 'stopping',
      holder: 'sandbox_stopping',
    },
    {
      name: 'failed, its container not removed yet',
      sandbox: { status: 'failed', cleanup_pending: true },
      session: 'failed',
      holder: 'sandbox_stopping',
    },
    {
      name: 'failed to wake, its container not removed yet',
      sandbox: { status: 'wake_failed', cleanup_pending: true },
      session: 'ready',
      holder: 'sandbox_stopping',
    },
  ];

  it.each(states)('$name', async ({ sandbox, session: status, holder }) => {
    const accountId = await signedIn();
    const session = await started(accountId, 'Holder');
    await test.db
      .updateTable('sandboxes')
      .set(sandbox)
      .where('id', '=', session.sandboxId ?? '')
      .execute();
    await test.db
      .updateTable('sessions')
      .set({ status: status as SessionDetail['status'] })
      .where('id', '=', session.id)
      .execute();
    await stale(accountId);

    const answer = await refresh(accountId);
    if (holder === null) {
      expect(answer.status, JSON.stringify(answer.body)).toBe(202);
      expect(answer.body.state).toBe('refreshing');
      return;
    }
    expect(answer.status, JSON.stringify(answer.body)).toBe(409);
    expect(answer.body).toMatchObject({ code: 'account_busy', holder: { kind: holder } });
    // The periodic refresh skips it for the same reason, and says so.
    expect(await scan()).toBe(0);
    const skipped = logger.lines.filter(
      ({ message, fields }) =>
        message === 'model catalog refresh skipped' && fields.includes(accountId),
    );
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.fields).toContain(holder);
    // Never a session title in the log.
    expect(skipped[0]?.fields).not.toContain('Holder');
  });
});

describe('the refusal', () => {
  it('names the running session, and only then speaks of a running session', async () => {
    const accountId = await signedIn();
    const session = await started(accountId, 'Refactor the importer');
    await test.db
      .updateTable('sessions')
      .set({ status: 'running' })
      .where('id', '=', session.id)
      .execute();
    await test.db
      .updateTable('sandboxes')
      .set({ status: 'running' })
      .where('id', '=', session.sandboxId ?? '')
      .execute();
    const running = await refresh(accountId);
    expect(running.status).toBe(409);
    expect(running.body).toMatchObject({
      code: 'account_busy',
      holder: { kind: 'running_session', sessionId: session.id, name: 'Refactor the importer' },
    });
    expect(running.body.message).toContain('has a running session');
    expect(running.body.message).toContain('Refactor the importer');

    // The turn is over: the session is idle, its sandbox still started.
    await test.db
      .updateTable('sessions')
      .set({ status: 'ready' })
      .where('id', '=', session.id)
      .execute();
    const idle = await refresh(accountId);
    expect(idle.status).toBe(409);
    expect(idle.body).toMatchObject({
      holder: { kind: 'open_session', sessionId: session.id, name: 'Refactor the importer' },
    });
    expect(idle.body.message).not.toContain('running session');
    expect(idle.body.message).toContain('Refactor the importer');
  });

  it('does not name a session the caller cannot read', async () => {
    // The administrator's key, shared with every member of the organization.
    const key = await test.api.json<AgentAccount>('POST', '/api/agent-accounts', {
      agent: 'claude-code',
      secret: KEY,
      label: 'Shared key',
    });
    const member = await test.other.json<Me>('GET', '/api/auth/me');
    const shared = await test.api.request(
      'PUT',
      `/api/organizations/${me.currentOrganization?.id ?? ''}/agent-accounts/${key.id}/sharing`,
      { everyone: false, memberIds: [member.id] },
    );
    expect(shared.status, await shared.text()).toBeLessThan(300);
    // The administrator's own chat runs on it: private to them.
    const session = await createSession(test.api, {
      name: 'Private work',
      driver: 'claude-code',
      accountId: key.id,
    });
    await test.db
      .updateTable('sessions')
      .set({ status: 'running' })
      .where('id', '=', session.id)
      .execute();
    const mine = await refresh(key.id);
    expect(mine.body).toMatchObject({
      holder: { kind: 'running_session', sessionId: session.id, name: 'Private work' },
    });
    const theirs = await refresh(key.id, test.other);
    expect(theirs.status).toBe(409);
    expect(theirs.body).toMatchObject({
      code: 'account_busy',
      holder: { kind: 'running_session', sessionId: null, name: null },
    });
    expect(JSON.stringify(theirs.body)).not.toContain('Private work');
    expect(JSON.stringify(theirs.body)).not.toContain(session.id);
  });
});

describe('a sign-in of the account', () => {
  const signIn = (accountId: string) =>
    test.api.json<AgentLogin>('POST', '/api/agent-accounts/logins', {
      agent: 'claude-code',
      accountId,
    });

  it('holds the account while it is in progress', async () => {
    const accountId = await signedIn();
    const login = await signIn(accountId);
    await test.server.app.get(AgentLoginsService).tick();
    const answer = await refresh(accountId);
    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ code: 'account_busy', holder: { kind: 'sign_in' } });
    expect(answer.body.message).toContain('sign-in');
    expect(answer.body.message).not.toContain('running session');
    expect(login.status).not.toBe('succeeded');
  });

  it('is ended and removed once it is past its lifetime, and no longer holds the account', async () => {
    const accountId = await signedIn();
    const login = await signIn(accountId);
    await test.server.app.get(AgentLoginsService).tick();
    expect(test.provider.specs.has(login.id)).toBe(true);
    // Abandoned: nobody finished it, and the background pass has not run since.
    await test.db
      .updateTable('agent_logins')
      .set({ expires_at: new Date(Date.now() - 60_000) })
      .where('id', '=', login.id)
      .execute();

    const answer = await refresh(accountId);
    expect(answer.status, JSON.stringify(answer.body)).toBe(202);
    expect(answer.body.state).toBe('refreshing');
    // Its container was removed before the probe may mount the volume.
    const row = await test.db
      .selectFrom('agent_logins')
      .select(['status', 'cleaned_at'])
      .where('id', '=', login.id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe('expired');
    expect(row.cleaned_at).not.toBeNull();
    expect(test.provider.removed).toContainEqual({ sandboxId: login.id, removeVolume: true });
    await finishProbe(await probeOf(accountId));
  });
});

describe('a suspended session that wakes during a refresh', () => {
  it('waits for the probe to release the account, then starts', async () => {
    const accountId = await signedIn();
    const session = await started(accountId, 'Sleeper');
    const sandboxId = session.sandboxId ?? '';
    const runner = await connectRunner(test, session, ['sandbox.sleep', 'command.receipts']);
    await runner.nextCommand('session.attach');
    await runner.emit(session.id, 2, [
      {
        type: 'session.ready',
        payload: { workdir: '/data/workspace', driver: 'claude-code', runnerVersion: 'test' },
      },
    ]);
    // Idle long enough: the monitor asks the runner to sleep, which it confirms.
    const past = sql<Date>`clock_timestamp() - interval '2 minutes'`;
    await test.db
      .updateTable('sessions')
      .set({ updated_at: past })
      .where('id', '=', session.id)
      .execute();
    await test.db
      .updateTable('sandboxes')
      .set({ idle_activity_at: past })
      .where('id', '=', sandboxId)
      .execute();
    await test.db
      .updateTable('runner_commands')
      .set({ created_at: past })
      .where('sandbox_id', '=', sandboxId)
      .execute();
    const sandboxes = test.server.app.get(SandboxesService);
    await sandboxes.monitorTick();
    const sleep = await runner.nextCommand('sandbox.sleep');
    await runner.emit(session.id, 3, [
      { type: 'session.sleeping', payload: { commandId: sleep.commandId } },
    ]);
    await sandboxes.monitorTick();
    await waitFor(
      async () => ((await sandboxRow(sandboxId)).status === 'sleeping' ? true : undefined),
      'the sandbox to sleep',
    );
    expect((await test.provider.inspect(sandboxId)).status).toBe('missing');

    // Suspended: the refresh runs, and its probe holds the account's volume.
    const answer = await refresh(accountId);
    expect(answer.status, JSON.stringify(answer.body)).toBe(202);
    const probe = await probeOf(accountId);
    const containers = test.provider.specs.size;

    // A new prompt wakes the session: its sandbox must not start beside the probe.
    await test.api.json('POST', `/api/sessions/${session.id}/prompts`, { text: 'wake up' });
    await sandboxes.monitorTick();
    await waitFor(async () => {
      const row = await sql<{ count: number }>`select count(*)::int as count from pgboss.job
        where name = 'sandbox.provision' and data->>'sandboxId' = ${sandboxId}
          and created_on > now() - interval '1 minute' and data->>'resume' = 'true'`.execute(
        test.db,
      );
      return (row.rows[0]?.count ?? 0) > 1 ? true : undefined;
    }, 'the wake to be deferred behind the probe');
    expect((await test.provider.inspect(sandboxId)).status).toBe('missing');
    expect(test.provider.specs.size).toBe(containers);
    // The wake that waits has no container: it does not stop the probe it
    // waits for, whose runner now asks to start the CLI.
    const code = await test.api.request(
      'POST',
      runnerAgentLoginCodePath(probe),
      {},
      { Authorization: `Bearer ${test.provider.tokenOf(probe)}`, ...RUNNER_EPOCH_HEADERS },
    );
    expect(code.status).toBe(200);
    expect(await code.json()).toEqual({ state: 'probe', token: null });

    await finishProbe(probe);
    await waitFor(
      async () =>
        (await test.provider.inspect(sandboxId)).status === 'running' ? true : undefined,
      'the sandbox to wake once the probe is done',
    );
    expect(test.provider.specs.get(sandboxId)?.agentHome).toEqual({ accountId });
  });
});

describe('what a refresh of a signed-in account stores', () => {
  it('keeps the reported names and the older versions, also once a session reports its own list', async () => {
    const accountId = await signedIn();
    await stale(accountId);
    expect((await refresh(accountId)).status).toBe(202);
    // What the runner's probe reports: the adapter's names with their version,
    // the default named after the model it runs, and the versions Claude Code
    // knows outside its picker.
    const picker = [
      { id: 'default', label: 'Default (Opus 5.5)', isDefault: true, featured: true },
      { id: 'opus', label: 'Opus 5.5', featured: true, supportedEfforts: ['high'] },
    ];
    const older = [
      { id: 'claude-opus-5-4', label: 'Opus 5.4', featured: false },
      { id: 'claude-opus-4-8', label: 'Opus 4.8', featured: false },
    ];
    await finishProbe(await probeOf(accountId), [...picker, ...older]);
    const listed = async () =>
      (await test.api.json<DriverInfo[]>('GET', `/api/drivers?accountId=${accountId}`))
        .find(({ id }) => id === 'claude-code')
        ?.models.map(({ id, label, featured }) => [id, label, featured]);
    const stored = [
      ['default', 'Default (Opus 5.5)', true],
      ['opus', 'Opus 5.5', true],
      ['claude-opus-5-4', 'Opus 5.4', false],
      ['claude-opus-4-8', 'Opus 4.8', false],
    ];
    await waitFor(
      async () => ((await listed())?.length === stored.length ? true : undefined),
      'the probe result to be stored',
    );
    expect(await listed()).toEqual(stored);

    // A session reports the picker's rows only (no `featured`): the older
    // versions of the account stay after them.
    await storeAccountCatalog(
      test.db,
      accountId,
      [
        { id: 'default', label: 'Default (Opus 5.5)', isDefault: true, supportedEfforts: [] },
        { id: 'opus', label: 'Opus 5.5', isDefault: false, supportedEfforts: ['high'] },
      ],
      false,
    );
    expect(await listed()).toEqual([
      ['default', 'Default (Opus 5.5)', undefined],
      ['opus', 'Opus 5.5', undefined],
      ['claude-opus-5-4', 'Opus 5.4', false],
      ['claude-opus-4-8', 'Opus 4.8', false],
    ]);
  });

  it('says what each model takes before any session, and keeps it when a session reports less', async () => {
    const accountId = await signedIn();
    await stale(accountId);
    expect((await refresh(accountId)).status).toBe(202);
    const windows = ['200k', '500k', '1m'];
    // What the runner's probe reports: it selected every row in its own session.
    const probed = [
      {
        id: 'default',
        label: 'Default (Opus 5.6)',
        isDefault: true,
        featured: true,
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        supportedOptions: { fastMode: true, ultracode: true, autoCompactWindows: windows },
      },
      {
        id: 'sonnet',
        label: 'Sonnet 5.6',
        featured: true,
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        supportedOptions: { fastMode: false, ultracode: true, autoCompactWindows: windows },
      },
      {
        id: 'haiku',
        label: 'Haiku 5.5',
        featured: true,
        supportedEfforts: ['low', 'medium', 'high'],
        supportedOptions: { fastMode: false, ultracode: false, autoCompactWindows: [] },
      },
    ];
    await finishProbe(await probeOf(accountId), probed);
    const taken = async () =>
      Object.fromEntries(
        (
          (await test.api.json<DriverInfo[]>('GET', `/api/drivers?accountId=${accountId}`)).find(
            ({ id }) => id === 'claude-code',
          )?.models ?? []
        ).map(({ id, supportedEfforts, supportedOptions }) => [
          id,
          { supportedEfforts, supportedOptions },
        ]),
      );
    const fromProbe = Object.fromEntries(
      probed.map(({ id, supportedEfforts, supportedOptions }) => [
        id,
        { supportedEfforts, supportedOptions },
      ]),
    );
    await waitFor(
      async () => (Object.keys(await taken()).length === probed.length ? true : undefined),
      'the probe result to be stored',
    );
    // The catalog a new chat reads, with no session and no sandbox.
    expect(await taken()).toEqual(fromProbe);

    // A session reports: it selected Sonnet only, and now Sonnet has a fast
    // mode. It says nothing of the fast mode and Ultracode of the other rows.
    await storeAccountCatalog(
      test.db,
      accountId,
      [
        {
          id: 'default',
          label: 'Default (Opus 5.6)',
          isDefault: true,
          supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
          supportedOptions: { autoCompactWindows: ['200k', '500k', '1m'] },
        },
        {
          id: 'sonnet',
          label: 'Sonnet 5.6',
          isDefault: false,
          supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
          supportedOptions: {
            fastMode: true,
            ultracode: true,
            autoCompactWindows: ['200k', '500k', '1m'],
          },
        },
        {
          id: 'haiku',
          label: 'Haiku 5.5',
          isDefault: false,
          supportedEfforts: ['low', 'medium', 'high'],
          supportedOptions: { autoCompactWindows: [] },
        },
      ],
      false,
    );
    expect(await taken()).toEqual({
      ...fromProbe,
      // What the session read wins; what it did not say is kept.
      sonnet: {
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        supportedOptions: { fastMode: true, ultracode: true, autoCompactWindows: windows },
      },
    });
  });

  it('keeps the older versions when a later refresh could not ask for them, and drops them on a real answer', async () => {
    const accountId = await signedIn();
    const byDefault = {
      id: 'default',
      label: 'Default (Opus 5.5)',
      isDefault: true,
      featured: true,
    };
    const picker = [byDefault, { id: 'opus', label: 'Opus 5.5', featured: true }];
    const older = [{ id: 'claude-opus-4-8', label: 'Opus 4.8', featured: false }];
    const ids = async () =>
      (await test.api.json<DriverInfo[]>('GET', `/api/drivers?accountId=${accountId}`))
        .find(({ id }) => id === 'claude-code')
        ?.models.map(({ id }) => id);
    /** Makes the stored catalog due for the periodic refresh, without touching its models. */
    const due = async () => {
      const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
      await test.db
        .updateTable('agent_account_model_catalogs')
        .set({ fetched_at: old, probed_at: old })
        .where('account_id', '=', accountId)
        .execute();
      await test.db
        .deleteFrom('agent_account_catalog_refreshes')
        .where('account_id', '=', accountId)
        .execute();
    };
    const settled = (expected: string[]) =>
      waitFor(
        async () => ((await ids())?.join() === expected.join() ? true : undefined),
        `the catalog to list ${expected.join()}`,
      );

    await stale(accountId);
    expect(await scan()).toBe(1);
    await finishProbe(await probeOf(accountId), [...picker, ...older]);
    await settled(['default', 'opus', 'claude-opus-4-8']);

    // Claude Code could not be asked this time (timeout, refusal): the picker's
    // rows are replaced, the older version the account had stays.
    await due();
    expect(await scan()).toBe(1);
    await finishProbe(
      await probeOf(accountId),
      [byDefault, { id: 'sonnet', label: 'Sonnet 5.5', featured: true }],
      true,
    );
    await settled(['default', 'sonnet', 'claude-opus-4-8']);
    // It still counts as a refresh: the account is not probed again at once.
    const status = await test.api.json<AgentCatalogRefresh>(
      'GET',
      agentCatalogRefreshPath(accountId),
    );
    expect(status).toMatchObject({ state: 'idle', error: null });
    expect(Date.now() - Date.parse(status.fetchedAt ?? '')).toBeLessThan(60_000);
    expect(await scan()).toBe(0);

    // An answer without it: Claude Code no longer knows that version.
    await due();
    expect(await scan()).toBe(1);
    await finishProbe(await probeOf(accountId), picker);
    await settled(['default', 'opus']);
  });

  it('keeps the older versions at a sign-in, which leaves the account due: the next periodic pass asks', async () => {
    const accountId = await signedIn();
    const byDefault = { id: 'default', label: 'Default (Opus 5.5)', isDefault: true };
    const ids = async () =>
      (await test.api.json<DriverInfo[]>('GET', `/api/drivers?accountId=${accountId}`))
        .find(({ id }) => id === 'claude-code')
        ?.models.map(({ id }) => id);
    await storeAccountCatalog(test.db, accountId, [
      { ...byDefault, featured: true, supportedEfforts: [] },
      { id: 'opus', label: 'Opus 5.5', isDefault: false, featured: true, supportedEfforts: [] },
      {
        id: 'claude-opus-4-8',
        label: 'Opus 4.8',
        isDefault: false,
        featured: false,
        supportedEfforts: [],
      },
    ]);
    // Just refreshed: nothing to do for the periodic pass.
    expect(await scan()).toBe(0);

    // The owner signs the same account in again. A sign-in reports the
    // picker's rows only: it never waits for the versions outside it.
    const login = await test.api.json<AgentLogin>('POST', '/api/agent-accounts/logins', {
      agent: 'claude-code',
      accountId,
    });
    await test.server.app.get(AgentLoginsService).tick();
    const result = await test.api.request(
      'POST',
      runnerAgentLoginResultPath(login.id),
      { outcome: 'succeeded', models: [byDefault], modelsIncomplete: true },
      { Authorization: `Bearer ${test.provider.tokenOf(login.id)}`, ...RUNNER_EPOCH_HEADERS },
    );
    expect(result.status).toBe(204);
    expect(await ids()).toEqual(['default', 'claude-opus-4-8']);

    // Once the sign-in's container is gone, the periodic pass probes the
    // account without waiting a day, and the probe's answer is the whole list.
    await waitFor(async () => {
      await test.server.app.get(AgentLoginsService).tick();
      return (await scan()) === 1 ? true : undefined;
    }, 'the account to be due for a refresh');
    await finishProbe(await probeOf(accountId), [
      { ...byDefault, featured: true },
      { id: 'claude-opus-5-4', label: 'Opus 5.4', featured: false },
    ]);
    await waitFor(
      async () => ((await ids())?.join() === 'default,claude-opus-5-4' ? true : undefined),
      'the probe result to be stored',
    );
    // Probed now: not due again.
    expect(await scan()).toBe(0);
  });
});
