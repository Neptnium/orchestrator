import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  agentCatalogRefreshPath,
  type AgentAccount,
  type AgentCatalogRefresh,
  type DriverInfo,
  killSwitchPath,
  runnerAgentLoginResultPath,
  type Me,
  SANDBOX_SETTINGS_ROUTE,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ModelCatalogRefreshService } from '../src/agent-accounts/model-catalog-refresh.service.js';
import { storeAccountCatalog } from '../src/agent-accounts/model-catalog.js';
import { countActiveSandboxes } from '../src/budgets/budget-accounting.js';
import { RUNNER_EPOCH_HEADERS, waitFor, waitForSandboxStart } from './harness.js';
import {
  createSession,
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
} from './settings-harness.js';

const KEY = ['sk', 'ant', `api03-Dummy${randomUUID().replaceAll('-', '')}`].join('-');
const OLD = { id: 'claude-sonnet-1', label: 'Sonnet 1', isDefault: false, supportedEfforts: [] };
const CURRENT = { id: 'claude-sonnet-2', label: 'Sonnet 2' };

describe('model catalog refresh', () => {
  let test: SettingsTestServer;
  let stopServer: (() => Promise<void>) | undefined;
  let vendor: ReturnType<typeof createServer>;
  let requests: { path: string; authenticated: boolean }[];
  let refused: boolean;
  let holdVendor: ((respond: () => void) => void) | undefined;

  beforeEach(async () => {
    requests = [];
    refused = false;
    holdVendor = undefined;
    vendor = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const authenticated = request.headers['x-api-key'] === KEY;
      requests.push({ path: url.pathname, authenticated });
      if (refused || !authenticated) {
        response.writeHead(401).end();
        return;
      }
      const page = url.searchParams.has('after_id')
        ? { data: [{ id: OLD.id, display_name: OLD.label }], has_more: false }
        : {
            data: [{ id: CURRENT.id, display_name: CURRENT.label }],
            has_more: true,
            last_id: CURRENT.id,
          };
      const respond = (): void => {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(page));
      };
      if (holdVendor === undefined) respond();
      else holdVendor(respond);
    });
    await new Promise<void>((resolve) => vendor.listen(0, '127.0.0.1', resolve));
    const { port } = vendor.address() as AddressInfo;
    test = await startSettingsServer({
      ORCH_MAX_SANDBOXES: '2',
      ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
      ORCH_MODEL_GATEWAY_ANTHROPIC_URL: `http://127.0.0.1:${port.toString()}`,
    });
    stopServer = () => stopSettingsServer(test);
  });

  afterEach(async () => {
    await stopServer?.();
    stopServer = undefined;
    await new Promise<void>((resolve) => {
      vendor.close(() => {
        resolve();
      });
    });
  });

  function account(label: string): Promise<AgentAccount> {
    return test.api.json('POST', '/api/agent-accounts', {
      agent: 'claude-code',
      secret: KEY,
      label,
    });
  }

  async function settled(id: string): Promise<AgentCatalogRefresh> {
    return waitFor(async () => {
      const status = await test.api.json<AgentCatalogRefresh>('GET', agentCatalogRefreshPath(id));
      return status.state === 'refreshing' ? undefined : status;
    }, 'catalog refresh');
  }

  it('uses the vendor without a sandbox, stores arrivals, and rate-limits each account', async () => {
    const entry = await account('Manual');
    await storeAccountCatalog(test.db, entry.id, [OLD]);
    const path = agentCatalogRefreshPath(entry.id);
    expect((await test.other.request('POST', path)).status).toBe(404);
    expect((await test.api.json<AgentCatalogRefresh>('POST', path)).state).toBe('refreshing');
    const refreshed = await settled(entry.id);
    expect(refreshed.state).toBe('idle');
    expect(Date.parse(refreshed.fetchedAt ?? '')).not.toBeNaN();
    expect((await test.api.request('POST', path)).status).toBe(429);
    expect(requests).toEqual([
      { path: '/v1/models', authenticated: true },
      { path: '/v1/models', authenticated: true },
    ]);
    expect(test.provider.specs.size).toBe(0);
    const catalog = await test.api.json<DriverInfo[]>('GET', '/api/drivers');
    const claude = catalog.find(({ id }) => id === 'claude-code');
    expect(claude).toMatchObject({
      models: [
        { ...CURRENT, featured: true },
        { id: OLD.id, featured: false },
      ],
    });
    expect(Date.parse(claude?.newModelExpirations?.[CURRENT.id] ?? '')).toBeGreaterThan(Date.now());
    await storeAccountCatalog(
      test.db,
      entry.id,
      [{ ...CURRENT, isDefault: false, supportedEfforts: [] }],
      false,
    );
    const afterSession = await test.api.json<DriverInfo[]>('GET', '/api/drivers');
    expect(afterSession.find(({ id }) => id === 'claude-code')?.models.map(({ id }) => id)).toEqual(
      [CURRENT.id, OLD.id],
    );
  });

  it('scans stale accounts only and skips accounts with a running session', async () => {
    const fresh = await account('Fresh');
    const stale = await account('Stale');
    const busy = await account('Busy');
    for (const entry of [fresh, stale, busy]) await storeAccountCatalog(test.db, entry.id, [OLD]);
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await test.db
      .updateTable('agent_account_model_catalogs')
      .set({ fetched_at: old, probed_at: old })
      .where('account_id', 'in', [stale.id, busy.id])
      .execute();
    const session = await createSession(test.api, { driver: 'claude-code', accountId: busy.id });
    await test.db
      .updateTable('sessions')
      .set({ status: 'running' })
      .where('id', '=', session.id)
      .execute();
    expect((await test.api.request('POST', agentCatalogRefreshPath(busy.id))).status).toBe(409);
    expect(await test.server.app.get(ModelCatalogRefreshService).scan()).toBe(1);
    const refreshed = await settled(stale.id);
    expect(refreshed.state).toBe('idle');
    expect(Date.parse(refreshed.fetchedAt ?? '')).toBeGreaterThan(old.getTime());
    expect(requests).toHaveLength(2);
    const reservations = await test.db
      .selectFrom('agent_account_catalog_refreshes')
      .select('account_id')
      .execute();
    expect(reservations).toEqual([{ account_id: stale.id }]);
  });

  it('reserves one sandbox for a CLI probe and stops probes when the kill switch engages', async () => {
    // The limit is a setting (Settings › Sandboxes): saved like an administrator would.
    await test.api.json('PUT', SANDBOX_SETTINGS_ROUTE, { 'sandboxes.maxRunning': 1 });
    const owner = await test.api.json<Me>('GET', '/api/auth/me');
    const organization = owner.currentOrganization;
    if (organization == null) throw new Error('Missing test organization');
    const ids = [randomUUID(), randomUUID()];
    await test.db
      .insertInto('agent_accounts')
      .values(
        ids.map((id) => ({
          id,
          user_id: owner.id,
          agent: 'codex' as const,
          kind: 'cli_login' as const,
          signed_in: true,
          label: id,
          sealed: null,
          key_id: null,
          hint: null,
          last_sign_in_at: new Date(),
        })),
      )
      .execute();
    const [first, second] = ids as [string, string];
    const concurrent = await Promise.all([
      test.api.json<AgentCatalogRefresh>('POST', agentCatalogRefreshPath(first)),
      test.api.json<AgentCatalogRefresh>('POST', agentCatalogRefreshPath(first)),
    ]);
    expect(concurrent.map(({ state }) => state)).toEqual(['refreshing', 'refreshing']);
    const probe = await waitFor(async () => {
      const row = await test.db
        .selectFrom('agent_logins')
        .select('id')
        .where('account_id', '=', first)
        .executeTakeFirst();
      return row !== undefined && test.provider.specs.has(row.id) ? row.id : undefined;
    }, 'probe provisioning');
    expect(test.provider.specs.get(probe)?.agentHome).toEqual({ accountId: first });
    expect(await countActiveSandboxes(test.db)).toBe(1);
    await test.api.json('POST', agentCatalogRefreshPath(second));
    const refusedRefresh = await settled(second);
    expect(refusedRefresh.state).toBe('failed');
    expect(refusedRefresh.error).toContain('sandbox limit');
    expect(test.provider.specs.size).toBe(1);

    await test.api.json('POST', killSwitchPath(organization.id), {
      confirmName: organization.name,
      reason: 'Probe test',
    });
    await expect(settled(first)).resolves.toMatchObject({
      state: 'failed',
      error: 'The model refresh was stopped.',
    });
    await waitFor(
      async () => ((await countActiveSandboxes(test.db)) === 0 ? true : undefined),
      'probe cleanup',
    );
    expect((await test.api.request('POST', agentCatalogRefreshPath(second))).status).toBe(429);
  });

  it.each([
    { agent: 'claude-code', trigger: 'periodic' },
    { agent: 'claude-code', trigger: 'manual' },
    { agent: 'codex', trigger: 'periodic' },
    { agent: 'codex', trigger: 'manual' },
  ] as const)(
    'mounts the $agent home writable for $trigger refresh and delays competing starts',
    async ({ agent, trigger }) => {
      const owner = await test.api.json<Me>('GET', '/api/auth/me');
      const accountId = randomUUID();
      await test.db
        .insertInto('agent_accounts')
        .values({
          id: accountId,
          user_id: owner.id,
          agent,
          kind: 'cli_login',
          signed_in: true,
          label: 'CLI test account',
          sealed: null,
          key_id: null,
          hint: null,
          last_sign_in_at: new Date(),
        })
        .execute();
      if (trigger === 'periodic') {
        expect(await test.server.app.get(ModelCatalogRefreshService).scan()).toBe(1);
      } else {
        expect(
          (await test.api.json<AgentCatalogRefresh>('POST', agentCatalogRefreshPath(accountId)))
            .state,
        ).toBe('refreshing');
      }
      const probeId = await waitFor(async () => {
        const row = await test.db
          .selectFrom('agent_logins')
          .select('id')
          .where('account_id', '=', accountId)
          .executeTakeFirst();
        return row !== undefined && test.provider.specs.has(row.id) ? row.id : undefined;
      }, 'probe provisioning');
      const probe = test.provider.specs.get(probeId);
      expect(probe?.agentHome).toEqual({ accountId });
      expect(probe?.env.ORCH_AGENT_LOGIN).toBe(`probe:${agent}`);
      expect(
        (await test.api.request('POST', '/api/agent-accounts/logins', { agent, accountId })).status,
      ).toBe(409);
      const session = await createSession(test.api, { driver: agent, accountId });
      const sandboxId = session.sandboxId ?? '';
      // Wait until the session's provisioning worker has deferred its job.
      await waitFor(async () => {
        const row = await sql<{ count: number }>`select count(*)::int as count from pgboss.job
          where name = 'sandbox.provision' and data->>'sandboxId' = ${sandboxId}`.execute(test.db);
        return (row.rows[0]?.count ?? 0) > 1 ? true : undefined;
      }, 'deferred competing provisioning');
      expect(test.provider.specs.has(sandboxId)).toBe(false);
      const result = await test.api.request(
        'POST',
        runnerAgentLoginResultPath(probeId),
        { outcome: 'succeeded', models: [OLD] },
        { Authorization: `Bearer ${test.provider.tokenOf(probeId)}`, ...RUNNER_EPOCH_HEADERS },
      );
      expect(result.status).toBe(204);
      await waitForSandboxStart(test.api, session.id);
      expect(test.provider.specs.get(sandboxId)?.agentHome).toEqual({ accountId });
    },
  );

  it('allows shared members to use a sign-in catalog and reserves its refresh for managers', async () => {
    const owner = await test.api.json<Me>('GET', '/api/auth/me');
    const member = await test.other.json<Me>('GET', '/api/auth/me');
    const organizationId = owner.currentOrganization?.id;
    if (organizationId === undefined) throw new Error('Missing test organization');
    await test.db
      .updateTable('organizations')
      .set({ allow_sandbox_account_sharing: true })
      .where('id', '=', organizationId)
      .execute();
    await test.db
      .insertInto('organization_members')
      .values({ organization_id: organizationId, user_id: member.id, role: 'member' })
      .onConflict((conflict) =>
        conflict.columns(['organization_id', 'user_id']).doUpdateSet({ role: 'member' }),
      )
      .execute();
    const accountId = randomUUID();
    await test.db
      .insertInto('agent_accounts')
      .values({
        id: accountId,
        user_id: owner.id,
        agent: 'codex',
        kind: 'cli_login',
        signed_in: true,
        label: 'Shared sign-in',
        sealed: null,
        key_id: null,
        hint: null,
        last_sign_in_at: new Date(),
      })
      .execute();
    await test.db
      .insertInto('agent_account_grants')
      .values({
        account_id: accountId,
        organization_id: organizationId,
        user_id: member.id,
      })
      .execute();
    await storeAccountCatalog(test.db, accountId, [OLD]);
    const catalog = await test.other.json<DriverInfo[]>(
      'GET',
      `/api/drivers?organizationId=${organizationId}&accountId=${accountId}`,
    );
    expect(catalog.find(({ id }) => id === 'codex')).toMatchObject({
      models: [OLD],
      modelRefreshTargets: [
        {
          accountId,
          disabledReason:
            'Only the account owner or an organization admin can refresh this sign-in.',
        },
      ],
    });
    expect(
      (await test.other.request('POST', agentCatalogRefreshPath(accountId, organizationId))).status,
    ).toBe(403);
  });

  it('releases account and organization locks before contacting the vendor', async () => {
    const entry = await account('Slow vendor');
    const owner = await test.api.json<Me>('GET', '/api/auth/me');
    let release: (() => void) | undefined;
    holdVendor = (respond) => {
      holdVendor = undefined;
      release = respond;
    };
    await test.api.json('POST', agentCatalogRefreshPath(entry.id));
    const respond = await waitFor(() => release, 'held vendor response');
    try {
      await test.db.transaction().execute(async (tx) => {
        await sql`set local lock_timeout = '500ms'`.execute(tx);
        await tx
          .selectFrom('agent_accounts')
          .select('id')
          .where('id', '=', entry.id)
          .forUpdate()
          .executeTakeFirstOrThrow();
        await tx
          .selectFrom('organizations')
          .select('id')
          .where('id', '=', owner.currentOrganization?.id ?? '')
          .forNoKeyUpdate()
          .executeTakeFirstOrThrow();
      });
    } finally {
      respond();
    }
    expect((await settled(entry.id)).state).toBe('idle');
  });

  it('shows a provider refusal and backs off periodic retries', async () => {
    const entry = await account('Refused key');
    refused = true;
    await test.api.json('POST', agentCatalogRefreshPath(entry.id));
    await expect(settled(entry.id)).resolves.toMatchObject({
      state: 'failed',
      error: 'The provider rejected this API key. Check the key and try again.',
    });
    const path = agentCatalogRefreshPath(entry.id);
    await test.db
      .updateTable('agent_account_catalog_refreshes')
      .set({ finished_at: new Date(Date.now() - 1000) })
      .where('account_id', '=', entry.id)
      .execute();
    await storeAccountCatalog(test.db, entry.id, [OLD], false);
    expect((await test.api.json<AgentCatalogRefresh>('GET', path)).state).toBe('failed');
    expect(await test.server.app.get(ModelCatalogRefreshService).scan()).toBe(0);
    expect(requests).toHaveLength(1);
    await test.db
      .updateTable('agent_account_catalog_refreshes')
      .set({ requested_at: new Date(Date.now() - 120_000) })
      .where('account_id', '=', entry.id)
      .execute();
    refused = false;
    await test.api.json('POST', path);
    expect((await settled(entry.id)).state).toBe('idle');
  });
});
