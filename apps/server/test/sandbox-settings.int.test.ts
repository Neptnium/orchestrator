import {
  GIB,
  type PolicySettings,
  SANDBOX_SETTINGS_ROUTE,
  SandboxSettingsViewSchema,
  type SandboxSettingsView,
} from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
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
