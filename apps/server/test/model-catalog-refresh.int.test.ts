import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  agentCatalogRefreshPath,
  type AgentAccount,
  type AgentCatalogRefresh,
  type DriverInfo,
  killSwitchPath,
  type Me,
} from '@app/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ModelCatalogRefreshService } from '../src/agent-accounts/model-catalog-refresh.service.js';
import { storeAccountCatalog } from '../src/agent-accounts/model-catalog.js';
import { countActiveSandboxes } from '../src/budgets/budget-accounting.js';
import { waitFor } from './harness.js';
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

  beforeEach(async () => {
    requests = [];
    refused = false;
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
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(page));
    });
    await new Promise<void>((resolve) => vendor.listen(0, '127.0.0.1', resolve));
    const { port } = vendor.address() as AddressInfo;
    test = await startSettingsServer({
      ORCH_MAX_SANDBOXES: '1',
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
    expect(test.provider.specs.get(probe)?.agentHome).toEqual({ accountId: first, readOnly: true });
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

  it('shows a provider refusal and backs off periodic retries', async () => {
    const entry = await account('Refused key');
    refused = true;
    await test.api.json('POST', agentCatalogRefreshPath(entry.id));
    await expect(settled(entry.id)).resolves.toMatchObject({
      state: 'failed',
      error: 'The provider rejected this API key. Check the key and try again.',
    });
    expect(await test.server.app.get(ModelCatalogRefreshService).scan()).toBe(0);
    expect(requests).toHaveLength(1);
  });
});
