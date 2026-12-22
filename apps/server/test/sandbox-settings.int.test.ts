import {
  GIB,
  type PolicySettings,
  SANDBOX_SETTINGS_ROUTE,
  sandboxSizePolicyPath,
  SandboxSettingsViewSchema,
  type SandboxSettingsView,
} from '@app/protocol';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { runningCounts } from '../src/budgets/budget-accounting.js';
import { sql } from 'kysely';
import { JsonLogger } from '../src/common/logger.js';
import { createDatabase } from '../src/db/database.js';
import {
  readSandboxSettings,
  readSandboxSettingsAtStart,
} from '../src/sandboxes/sandbox-settings.js';
import { testConfig } from './harness.js';
import {
  createProject,
  createSession,
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
} from './settings-harness.js';

// An installation upgraded from a release that read these variables: they
// are imported into the store at the first start, then the page decides.
const UPGRADED = {
  ORCH_SANDBOX_RESOURCE_MAX: JSON.stringify({ cpus: 4, memoryBytes: 4 * GIB }),
  ORCH_SANDBOX_IDLE_STOP_MINUTES: '45',
  ORCH_SANDBOX_ALLOWED_REGISTRIES: 'registry.example.test',
};

let test: SettingsTestServer;
let organizationId = '';

async function read(api = test.api): Promise<SandboxSettingsView> {
  return SandboxSettingsViewSchema.parse(await api.json('GET', SANDBOX_SETTINGS_ROUTE));
}

beforeAll(async () => {
  test = await startSettingsServer(UPGRADED);
  const me = await test.api.json<{ currentOrganization: { id: string } | null }>(
    'GET',
    '/api/auth/me',
  );
  organizationId = me.currentOrganization?.id ?? '';
});

afterAll(async () => {
  await stopSettingsServer(test);
});

it('keeps an upgraded installation’s values: imported from its environment, defaults elsewhere', async () => {
  const view = await read();
  expect(view.values).toMatchObject({
    'sandboxes.defaultCpus': 2,
    'sandboxes.defaultMemoryBytes': 2 * GIB,
    'sandboxes.resourceMax': { cpus: 4, memoryBytes: 4 * GIB },
    'sandboxes.idleStopMinutes': 45,
    'sandboxes.imageRegistries': ['registry.example.test'],
    // The test harness sets ORCH_MAX_SANDBOXES=100.
    'sandboxes.maxRunning': 100,
  });
  expect(view.origins['sandboxes.resourceMax']).toBe('imported');
  expect(view.origins['sandboxes.idleStopMinutes']).toBe('imported');
  expect(view.origins['sandboxes.defaultCpus']).toBe('default');
  expect(view.variables['sandboxes.resourceMax']).toBe('ORCH_SANDBOX_RESOURCE_MAX');
  expect(view.ceiling).toEqual({ cpus: 4, memoryBytes: 4 * GIB });
  expect(view.canManage).toBe(true);
});

it('accepts 4 vCPU as the automatic maximum under a 4 vCPU ceiling (the case that started the plan)', async () => {
  const path = `/api/organizations/${organizationId}/policies`;
  const saved = await test.api.json<PolicySettings>('PUT', path, {
    sandboxResources: { autoApproveMax: { cpus: 4 } },
  });
  expect(saved.policy.sandboxResources?.autoApproveMax).toEqual({ cpus: 4 });
  expect(saved.sandboxResourceBounds?.ceiling).toEqual({ cpus: 4, memoryBytes: 4 * GIB });
  // One step above the ceiling is refused, naming the ceiling.
  const refused = await test.api.request('PUT', path, {
    sandboxResources: { autoApproveMax: { cpus: 5 } },
  });
  expect(refused.status).toBe(400);
  expect(await refused.text()).toContain('above the installation ceiling (4 vCPU)');
  await test.api.json('PUT', path, {});
});

it('saves only the size tiers: a change made meanwhile to another policy field is kept', async () => {
  const path = `/api/organizations/${organizationId}/policies`;
  // The page read the policy, then another administrator changed other fields.
  await test.api.json('PUT', path, {
    requireHardenedSandbox: true,
    sandboxResources: { pidsLimit: 256, default: { cpus: 1 } },
  });
  const saved = await test.api.json<PolicySettings>('PUT', sandboxSizePolicyPath(organizationId), {
    autoApproveMax: { cpus: 4 },
  });
  expect(saved.policy).toEqual({
    requireHardenedSandbox: true,
    sandboxResources: { pidsLimit: 256, autoApproveMax: { cpus: 4 } },
  });
  // Out of order: refused, nothing changed.
  const refused = await test.api.request('PUT', sandboxSizePolicyPath(organizationId), {
    default: { cpus: 3 },
    autoApproveMax: { cpus: 2 },
  });
  expect(refused.status).toBe(400);
  expect((await test.api.json<PolicySettings>('GET', path)).policy).toEqual(saved.policy);
  // Another member may not change it.
  const other = await test.other.request('PUT', sandboxSizePolicyPath(organizationId), {});
  expect(other.status).toBe(403);
  await test.api.json('PUT', path, {});
});

it('raises the ceiling from the page, with no restart, and audits the change', async () => {
  const saved = SandboxSettingsViewSchema.parse(
    await test.api.json('PUT', SANDBOX_SETTINGS_ROUTE, {
      'sandboxes.resourceMax': { cpus: 8, memoryBytes: 16 * GIB },
    }),
  );
  expect(saved.origins['sandboxes.resourceMax']).toBe('user');
  expect(saved.ceiling).toEqual({ cpus: 8, memoryBytes: 16 * GIB });
  const path = `/api/organizations/${organizationId}/policies`;
  const policy = await test.api.json<PolicySettings>('PUT', path, {
    sandboxResources: { autoApproveMax: { cpus: 6 } },
  });
  expect(policy.sandboxResourceBounds?.ceiling.cpus).toBe(8);
  await test.api.json('PUT', path, {});

  const events = await test.db
    .selectFrom('audit_events')
    .select(['metadata', 'actor_kind'])
    .where('action', '=', 'settings.update')
    .execute();
  expect(events).toEqual([
    { actor_kind: 'user', metadata: { settings: ['sandboxes.resourceMax'] } },
  ]);
});

it('refuses a largest sandbox below the starting size, and keeps the saved values', async () => {
  const response = await test.api.request('PUT', SANDBOX_SETTINGS_ROUTE, {
    'sandboxes.defaultCpus': 10,
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    code: 'sandbox_settings_invalid',
    message: 'The largest sandbox (8 vCPU) is below the starting size (10 vCPU).',
  });
  expect((await read()).values['sandboxes.defaultCpus']).toBe(2);
});

it('refuses hardened isolation the sandbox provider cannot run, before saving it', async () => {
  // As Docker without seccomp: the provider's own start-up check fails.
  Object.assign(test.provider, {
    checkPrerequisites: (profile: string) =>
      profile === 'hardened'
        ? Promise.reject(new Error('hardened sandboxes require Docker seccomp support'))
        : Promise.resolve(),
  });
  const response = await test.api.request('PUT', SANDBOX_SETTINGS_ROUTE, {
    'sandboxes.isolation': 'hardened',
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    code: 'sandbox_isolation_unsupported',
    message:
      'Hardened isolation is not available: hardened sandboxes require Docker seccomp support',
  });
  expect((await read()).values['sandboxes.isolation']).toBe('standard');
  // Standard still saves: the check is for hardened only.
  await test.api.json('PUT', SANDBOX_SETTINGS_ROUTE, { 'sandboxes.isolation': 'standard' });
  Object.assign(test.provider, { checkPrerequisites: undefined });
});

it('does not wait at start-up behind a lock on the settings: the environment applies', async () => {
  // A maintenance session holds the table, as when the import timed out.
  const other = createDatabase(test.database.url);
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let held!: () => void;
  const holding = new Promise<void>((resolve) => (held = resolve));
  const transaction = other.transaction().execute(async (tx) => {
    await sql`lock table installation_settings in access exclusive mode`.execute(tx);
    held();
    await released;
  });
  await holding;
  try {
    const warnings: unknown[] = [];
    const logger = new (class extends JsonLogger {
      override warn(message: unknown): void {
        warnings.push(message);
      }
    })('error');
    const started = Date.now();
    const settings = await readSandboxSettingsAtStart(test.db, test.config, logger, {
      lockTimeoutMs: 200,
    });
    expect(Date.now() - started).toBeLessThan(5000);
    // The environment's values: ORCH_MAX_SANDBOXES=100 from the harness.
    expect(settings.maxActive).toBe(100);
    expect(warnings).toEqual(['sandbox settings could not be read: the environment values apply']);
  } finally {
    release();
    await transaction;
    await other.destroy();
  }
});

it('applies a lower limit of sandboxes running at once to the next session', async () => {
  await test.api.json('PUT', SANDBOX_SETTINGS_ROUTE, { 'sandboxes.maxRunning': 1 });
  const project = await createProject(test.api);
  await createSession(test.api, { projectId: project.id });
  const refused = await test.api.request('POST', '/api/sessions', {
    name: 'second',
    projectId: project.id,
  });
  expect(refused.status).toBe(429);
  expect(await refused.json()).toMatchObject({ code: 'sandbox_limit_reached' });
});

it('lets only administrators read the settings, and only the instance administrator save them', async () => {
  expect((await test.other.request('GET', SANDBOX_SETTINGS_ROUTE)).status).toBe(403);
  const save = await test.other.request('PUT', SANDBOX_SETTINGS_ROUTE, {
    'sandboxes.idleStopMinutes': 5,
  });
  expect(save.status).toBe(403);
});

it('keeps the saved values when the server restarts with other variables', async () => {
  await stopSettingsServer(test, true);
  test = await startSettingsServer(
    { ...UPGRADED, ORCH_SANDBOX_RESOURCE_MAX: JSON.stringify({ cpus: 2, memoryBytes: 2 * GIB }) },
    { database: test.database },
  );
  const view = await read();
  expect(view.values['sandboxes.resourceMax']).toEqual({ cpus: 8, memoryBytes: 16 * GIB });
  expect(view.values['sandboxes.maxRunning']).toBe(1);
});

it('uses the environment, never the default, while the import has not marked the area', async () => {
  // As after an upgrade whose first import timed out: no mark, and only the
  // largest sandbox saved in the app.
  await test.db
    .deleteFrom('installation_settings_imports')
    .where('area', '=', 'sandboxes')
    .execute();
  await test.db
    .deleteFrom('installation_settings')
    .where('key', 'like', 'sandboxes.%')
    .where('key', '<>', 'sandboxes.resourceMax')
    .execute();
  const environment = testConfig(test.database.url, {
    ORCH_MAX_SANDBOXES: '7',
    ORCH_SANDBOX_RESOURCE_MAX: JSON.stringify({ cpus: 6, memoryBytes: 6 * GIB }),
  });
  const settings = await readSandboxSettings(test.db, environment);
  expect(settings.maxActive).toBe(7);
  // A value saved in the app before the import still decides.
  expect(settings.resourceMax).toEqual({ cpus: 8, memoryBytes: 16 * GIB });
  const view = await read();
  // This server's own environment: the harness's ORCH_MAX_SANDBOXES=100.
  expect(view.values['sandboxes.maxRunning']).toBe(100);
  expect(view.origins['sandboxes.maxRunning']).toBe('environment');
  expect(view.values['sandboxes.idleStopMinutes']).toBe(45);
  expect(view.origins['sandboxes.resourceMax']).toBe('user');
});

it('counts only what a limit applies to: no session count for a sandbox limit, nothing without a limit', async () => {
  await test.api.json('PUT', SANDBOX_SETTINGS_ROUTE, {
    'sandboxes.maxRunning': 100,
    'sandboxes.runningTotal': null,
    'sandboxes.runningPerPerson': null,
    'sandboxes.runningPerProject': 5,
    'sandboxes.sessionsTotal': null,
    'sandboxes.sessionsPerPerson': null,
  });
  const sessions = vi.spyOn(runningCounts, 'sessions');
  const sandboxes = vi.spyOn(runningCounts, 'sandboxes');
  try {
    const project = await createProject(test.api);
    // Only the per-project sandbox limit: the sandbox count, no session count.
    await createSession(test.api, { projectId: project.id });
    expect(sandboxes).toHaveBeenCalledTimes(1);
    expect(sessions).not.toHaveBeenCalled();

    // No limit at all: no count.
    await test.api.json('PUT', SANDBOX_SETTINGS_ROUTE, { 'sandboxes.runningPerProject': null });
    sandboxes.mockClear();
    await createSession(test.api, { projectId: project.id });
    expect(sandboxes).not.toHaveBeenCalled();
    expect(sessions).not.toHaveBeenCalled();

    // A session limit: its own count only (the total stays unread).
    await test.api.json('PUT', SANDBOX_SETTINGS_ROUTE, { 'sandboxes.sessionsPerPerson': 50 });
    await createSession(test.api, { projectId: project.id });
    expect(sessions).toHaveBeenCalledTimes(1);
    expect(sessions.mock.calls[0]?.[1]).not.toBeNull();
    expect(sandboxes).not.toHaveBeenCalled();
  } finally {
    sessions.mockRestore();
    sandboxes.mockRestore();
    await test.api.json('PUT', SANDBOX_SETTINGS_ROUTE, { 'sandboxes.sessionsPerPerson': null });
  }
});
