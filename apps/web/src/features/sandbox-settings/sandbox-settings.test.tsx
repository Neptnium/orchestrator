// @vitest-environment jsdom
import {
  ADMIN_SANDBOXES_SETTINGS_PAGE_PATH,
  GIB,
  type PolicySettings,
  PolicySettingsSchema,
  SANDBOX_SETTINGS_PAGE_PATH,
  SANDBOX_SETTINGS_ROUTE,
  sandboxSizePolicyPath,
  type SandboxSettingsView,
  SandboxSettingsViewSchema,
} from '@app/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { json } from '../../../test/fixtures/v2/responses';
import {
  sandboxSettings,
  sandboxSettingsReadOnly,
  sandboxSettingsWithPolicy,
} from '../../../test/fixtures/v2/sandbox-settings/data';

const page = SANDBOX_SETTINGS_PAGE_PATH;
const policyPath = `/api/organizations/${team.id}/policies`;
const sizePath = sandboxSizePolicyPath(team.id);
const instanceAdmin = { organizationAccount: organizationAccount('owner', true) };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** An installation whose largest sandbox is 4 vCPU and 4 GiB, from its environment. */
const fourCpus: SandboxSettingsView = SandboxSettingsViewSchema.parse({
  ...sandboxSettings,
  values: {
    ...sandboxSettings.values,
    'sandboxes.resourceMax': { cpus: 4, memoryBytes: 4 * GIB },
  },
  ceiling: { cpus: 4, memoryBytes: 4 * GIB },
});

const emptyPolicy: PolicySettings = PolicySettingsSchema.parse({
  policy: {},
  instanceDefaults: {},
  sandboxResourceBounds: {
    ceiling: fourCpus.ceiling,
    inherited: {
      default: { cpus: 2, memoryBytes: 2 * GIB },
      autoApproveMax: { cpus: 2, memoryBytes: 2 * GIB },
      approvalMax: fourCpus.ceiling,
    },
  },
  affectedProjects: [],
});

/**
 * A field of the Size form.
 * @param name - `<tier>.<resource>`, as `autoApproveMax.cpus`.
 * @returns The input.
 */
function tierInput(name: string): HTMLInputElement {
  const found = document.querySelector<HTMLInputElement>(
    `form[aria-label="Size"] input[name="${name}"]`,
  );
  if (found === null) throw new Error(`Missing input ${name}`);
  return found;
}

/**
 * Opens the page on the 4 vCPU, 4 GiB server, with an organization policy.
 * @param policy - The policy's sandbox resources.
 * @returns The app, once the Size form is there.
 */
async function openSize(policy?: PolicySettings['policy']['sandboxResources']) {
  const settings = PolicySettingsSchema.parse({
    ...emptyPolicy,
    policy: policy === undefined ? {} : { sandboxResources: policy },
  });
  const app = await renderApp({
    route: page,
    mock: instanceAdmin,
    respond: (request) => {
      if (request.pathname === SANDBOX_SETTINGS_ROUTE) return json(200, fourCpus);
      if (request.pathname === sizePath && request.method === 'PUT') {
        return json(200, { ...settings, policy: { sandboxResources: request.body } });
      }
      return request.pathname === policyPath ? json(200, settings) : undefined;
    },
  });
  await waitFor(() => sizeInputs().length === 6);
  return app;
}

/**
 * The body of the size save.
 * @param app - The app.
 * @returns The body sent to the tier-only route.
 */
function sizeSave(app: Awaited<ReturnType<typeof openSize>>): unknown {
  return app.requests.find(({ method, path }) => method === 'PUT' && path === sizePath)?.body;
}

// The next five came with the tier editor from the Policies page
// (`PolicyResourceFields.test.tsx`, removed with it in ST10).

it('shows the three tiers with units, the server limit and the values a blank field gets', async () => {
  await openSize();
  for (const text of [
    'A new sandbox starts with',
    'An agent may grow it without asking, up to',
    'With a person’s approval, up to',
    'Largest sandbox this server allows:',
    '4 vCPU, 4 GiB',
  ]) {
    expect(hasText(text), text).toBe(true);
  }
  expect(
    Array.from(document.querySelectorAll('form[aria-label="Size"] label'), (label) =>
      label.textContent.trim(),
    ).slice(0, 2),
  ).toEqual(['CPU (vCPU)', 'Memory (GiB)']);
  expect(tierInput('approvalMax.cpus').placeholder).toBe('4');
  expect(tierInput('default.memoryBytes').placeholder).toBe('2');
});

it('shows the value a blank tier resolves to, as the server resolves it', async () => {
  await openSize();
  expect(tierInput('autoApproveMax.cpus').placeholder).toBe('2');
  typeInto(tierInput('default.cpus'), '3');
  expect(tierInput('autoApproveMax.cpus').placeholder).toBe('3');
  expect(tierInput('approvalMax.cpus').placeholder).toBe('4');
  // A default below the server's starting size keeps the automatic maximum there.
  typeInto(tierInput('default.cpus'), '1');
  expect(tierInput('autoApproveMax.cpus').placeholder).toBe('2');
  // A lower approval maximum caps the tiers under it.
  typeInto(tierInput('approvalMax.memoryBytes'), '1.5');
  expect(tierInput('autoApproveMax.memoryBytes').placeholder).toBe('1.5');
  expect(tierInput('default.memoryBytes').placeholder).toBe('1.5');
});

it('validates inline against the server limit and refuses what is not a positive number', async () => {
  await openSize();
  typeInto(tierInput('approvalMax.cpus'), '5');
  expect(hasText('The server allows 4 vCPU at most.')).toBe(true);
  expect(button('Save size').disabled).toBe(true);
  // Above the server's starting size, under its limit: accepted.
  typeInto(tierInput('approvalMax.cpus'), '');
  typeInto(tierInput('autoApproveMax.memoryBytes'), '3');
  expect(hasText('The server allows 4 GiB at most.')).toBe(false);
  expect(button('Save size').disabled).toBe(false);
  typeInto(tierInput('autoApproveMax.cpus'), '-1');
  expect(hasText('Enter a positive number.')).toBe(true);
  typeInto(tierInput('autoApproveMax.cpus'), '4');
  expect(hasText('Enter a positive number.')).toBe(false);
});

it('sends GiB fields as bytes and leaves blank fields out, inherited', async () => {
  const app = await openSize({ default: { cpus: 0.5 }, approvalMax: { memoryBytes: 3 * GIB } });
  expect(tierInput('default.cpus').value).toBe('0.5');
  expect(tierInput('approvalMax.memoryBytes').value).toBe('3');
  typeInto(tierInput('autoApproveMax.memoryBytes'), '1.5');
  click(button('Save size'));
  await waitFor(() => document.querySelector('[role=status]')?.textContent === 'Size saved.');
  expect(sizeSave(app)).toEqual({
    default: { cpus: 0.5 },
    autoApproveMax: { memoryBytes: 1.5 * GIB },
    approvalMax: { memoryBytes: 3 * GIB },
  });
});

it('keeps saved memory byte counts when another field is saved', async () => {
  const saved = {
    default: { memoryBytes: 1000 * 1024 ** 2 },
    autoApproveMax: { memoryBytes: 3 * GIB + 1 },
    approvalMax: { cpus: 1.5, memoryBytes: 3_456_789_012 },
  };
  const app = await openSize(saved);
  expect(tierInput('default.memoryBytes').value).toBe('0.9765625');
  typeInto(tierInput('default.cpus'), '1');
  click(button('Save size'));
  await waitFor(() => document.querySelector('[role=status]')?.textContent === 'Size saved.');
  expect(sizeSave(app)).toEqual({ ...saved, default: { ...saved.default, cpus: 1 } });
});

function sizeInputs(): HTMLInputElement[] {
  return Array.from(
    document.querySelectorAll<HTMLInputElement>('form[aria-label="Size"] input[type=number]'),
  );
}

it('accepts 4 vCPU as the automatic maximum under a 4 vCPU server limit, and explains it', async () => {
  const app = await renderApp({
    route: page,
    mock: instanceAdmin,
    respond: (request) => {
      if (request.pathname === SANDBOX_SETTINGS_ROUTE) return json(200, fourCpus);
      if (request.pathname === sizePath && request.method === 'PUT') {
        return json(200, { ...emptyPolicy, policy: { sandboxResources: request.body } });
      }
      if (request.pathname !== policyPath) return undefined;
      return json(200, emptyPolicy);
    },
  });
  await waitFor(() => sizeInputs().length === 6);
  expect(hasText('Largest sandbox this server allows:')).toBe(true);
  // Default CPU, default memory, then the automatic maximum's CPU.
  const automatic = sizeInputs()[2]!;
  expect(automatic.placeholder).toBe('2');
  typeInto(automatic, '4');
  expect(hasText('Equal to the server limit (4 vCPU): accepted.')).toBe(true);
  click(button('Save size'));
  await waitFor(() => document.querySelector('[role=status]')?.textContent === 'Size saved.');
  expect(
    app.requests.find(({ method, path }) => method === 'PUT' && path === sizePath)?.body,
  ).toEqual({ autoApproveMax: { cpus: 4 } });
  // The whole policy never goes back from the browser.
  expect(app.requests.some(({ method, path }) => method === 'PUT' && path === policyPath)).toBe(
    false,
  );

  // Above the limit: refused before saving, with the way to raise it.
  typeInto(sizeInputs()[2]!, '5');
  expect(hasText('The server allows 4 vCPU at most.')).toBe(true);
  expect(button('Save size').disabled).toBe(true);
  click(button('Raise the server limit'));
  expect(document.activeElement?.id).toBe('sandbox-settings-ceiling-cpus');
});

it('saves the instance’s limits and says where each value comes from', async () => {
  const app = await renderApp({ route: page, mock: instanceAdmin });
  const running = await waitFor(() =>
    field<HTMLInputElement>('Server limit: sandboxes running at once on this server'),
  );
  expect(hasText('Imported from ORCH_MAX_SANDBOXES when the server was upgraded.')).toBe(true);
  expect(hasText('Imported from ORCH_SANDBOX_RESOURCE_MAX when the server was upgraded.')).toBe(
    true,
  );
  typeInto(running, '3');
  click(button('Save running at once'));
  await waitFor(() => named('[role=status]', 'Running at once saved.') !== null);
  expect(
    app.requests.find(({ method, path }) => method === 'PUT' && path === SANDBOX_SETTINGS_ROUTE)
      ?.body,
  ).toEqual({ 'sandboxes.maxRunning': 3 });

  // The largest sandbox cannot be half set.
  const ceilingCpu = document.getElementById('sandbox-settings-ceiling-cpus') as HTMLInputElement;
  typeInto(ceilingCpu, '');
  click(button('Save server limits'));
  await waitFor(() =>
    hasText('Enter both the CPU and the memory of the largest sandbox, or neither.'),
  );
});

it('shows the server limits read only to an organization administrator', async () => {
  await renderApp({
    route: page,
    mock: {
      organizationAccount: organizationAccount('admin', false),
      sandboxSettings: sandboxSettingsReadOnly,
    },
  });
  const running = await waitFor(() =>
    field<HTMLInputElement>('Server limit: sandboxes running at once on this server'),
  );
  expect(running.readOnly).toBe(true);
  expect(document.querySelector('button[type=submit]')?.textContent).toBe('Save size');
  expect(hasText('Only the server administrator changes this.')).toBe(true);
});

it('reports a failed read and retries', async () => {
  await renderApp({ route: page, mock: { ...instanceAdmin, sandboxSettings: 'error' } });
  await waitFor(() => document.querySelector('[role=alert]'));
  expect(button('Retry')).not.toBeNull();
});

it('links the settings and the running sandboxes both ways', async () => {
  await renderApp({ route: page, mock: instanceAdmin });
  const running = await waitFor(() => named<HTMLAnchorElement>('a', 'Running sandboxes'));
  expect(running.getAttribute('href')).toBe(ADMIN_SANDBOXES_SETTINGS_PAGE_PATH);
  expect(named<HTMLAnchorElement>('nav a', 'Sandboxes')?.getAttribute('href')).toBe(page);
  click(running);
  const back = await waitFor(() => named<HTMLAnchorElement>('main a, a', 'Sandbox settings'));
  expect(back.getAttribute('href')).toBe(page);
});

it('sends only the settings edited in a card, so a change made meanwhile in another tab is kept', async () => {
  const app = await renderApp({ route: page, mock: instanceAdmin });
  const toggle = await waitFor(() =>
    document.querySelector<HTMLButtonElement>('form[aria-label="Project images"] [role=switch]'),
  );
  click(toggle);
  click(button('Save project images'));
  await waitFor(() => named('[role=status]', 'Project images saved.') !== null);
  expect(
    app.requests.find(({ method, path }) => method === 'PUT' && path === SANDBOX_SETTINGS_ROUTE)
      ?.body,
  ).toEqual({
    'sandboxes.dockerfileBuilds': true,
    fold: ['sandboxes.dockerfileBuilds'],
    expected: sandboxSettings.policy,
  });
});

it('shows the automatic maximum a blank field inherits from the default being set', async () => {
  // Server: starts at 2 vCPU, allows 8. The organization's default is 4 vCPU.
  const eight = SandboxSettingsViewSchema.parse({
    ...sandboxSettings,
    values: {
      ...sandboxSettings.values,
      'sandboxes.resourceMax': { cpus: 8, memoryBytes: 8 * GIB },
    },
    ceiling: { cpus: 8, memoryBytes: 8 * GIB },
  });
  const policy = PolicySettingsSchema.parse({
    ...emptyPolicy,
    policy: { sandboxResources: { default: { cpus: 4 } } },
    sandboxResourceBounds: {
      ceiling: eight.ceiling,
      inherited: {
        default: { cpus: 2, memoryBytes: 2 * GIB },
        autoApproveMax: { cpus: 2, memoryBytes: 2 * GIB },
        approvalMax: eight.ceiling,
      },
    },
  });
  await renderApp({
    route: page,
    mock: instanceAdmin,
    respond: (request) => {
      if (request.pathname === SANDBOX_SETTINGS_ROUTE) return json(200, eight);
      if (request.pathname === policyPath) return json(200, policy);
      return undefined;
    },
  });
  await waitFor(() => sizeInputs().length === 6);
  // The server resolves a blank automatic maximum to the default, 4 vCPU.
  expect(sizeInputs()[2]!.placeholder).toBe('4');
  // And follows the draft: a default of 6 makes it 6.
  typeInto(sizeInputs()[0]!, '6');
  expect(sizeInputs()[2]!.placeholder).toBe('6');
});

it('shows the saved settings in the fields it did not edit', async () => {
  // Another tab removed registry.example.com meanwhile: the save's answer has it gone.
  const afterSave = SandboxSettingsViewSchema.parse({
    ...sandboxSettings,
    values: {
      ...sandboxSettings.values,
      'sandboxes.imageRegistries': ['ghcr.io'],
      'sandboxes.dockerfileBuilds': true,
    },
  });
  await renderApp({
    route: page,
    mock: instanceAdmin,
    respond: (request) =>
      request.pathname === SANDBOX_SETTINGS_ROUTE && request.method === 'PUT'
        ? json(200, afterSave)
        : undefined,
  });
  const registries = await waitFor(() =>
    field<HTMLTextAreaElement>('Registries projects may pull their image from'),
  );
  expect(registries.value).toBe('ghcr.io\nregistry.example.com');
  click(
    document.querySelector<HTMLButtonElement>('form[aria-label="Project images"] [role=switch]')!,
  );
  click(button('Save project images'));
  await waitFor(() => named('[role=status]', 'Project images saved.') !== null);
  expect(field<HTMLTextAreaElement>('Registries projects may pull their image from')!.value).toBe(
    'ghcr.io',
  );
});

it('checks the order of the tiers before saving, as the server does', async () => {
  await renderApp({
    route: page,
    mock: instanceAdmin,
    respond: (request) => {
      if (request.pathname === SANDBOX_SETTINGS_ROUTE) return json(200, fourCpus);
      if (request.pathname === policyPath) return json(200, emptyPolicy);
      return undefined;
    },
  });
  await waitFor(() => sizeInputs().length === 6);
  // Starting CPU 3, automatic maximum 2: refused under the field, not saved.
  typeInto(sizeInputs()[0]!, '3');
  typeInto(sizeInputs()[2]!, '2');
  expect(hasText('Must be at least the starting size (3 vCPU).')).toBe(true);
  expect(button('Save size').disabled).toBe(true);
  // The approval maximum is checked against the nearest typed tier below it.
  typeInto(sizeInputs()[2]!, '');
  typeInto(sizeInputs()[4]!, '2');
  expect(hasText('Must be at least the starting size (3 vCPU).')).toBe(true);
  typeInto(sizeInputs()[4]!, '4');
  expect(button('Save size').disabled).toBe(false);
});

it('shows each control with the value in effect, the policy included, and saves one place', async () => {
  const app = await renderApp({
    route: page,
    mock: { ...instanceAdmin, sandboxSettings: sandboxSettingsWithPolicy },
  });
  const registries = await waitFor(() =>
    field<HTMLTextAreaElement>('Registries projects may pull their image from'),
  );
  // In effect: the server's list narrowed by the policy's, Dockerfile builds
  // forbidden by the policy, hardened required by it, the lower process cap.
  expect(registries.value).toBe('ghcr.io');
  expect(
    document
      .querySelector('form[aria-label="Project images"] [role=switch]')
      ?.getAttribute('aria-checked'),
  ).toBe('false');
  expect(
    document.querySelector<HTMLSelectElement>('form[aria-label="Isolation"] select')?.value,
  ).toBe('hardened');
  expect(field<HTMLInputElement>('Disk of one sandbox (GiB)')!.value).toBe('20');
  expect(
    hasText('Set by the workspace policy (Policies page): saving here makes this the one setting.'),
  ).toBe(true);

  // One place: the value saved is the server's, and the save says it replaces
  // the policy's (fold); a wider list is said before saving.
  typeInto(registries, 'ghcr.io\nregistry.example.com');
  expect(
    hasText(
      'This replaces the workspace restriction: projects may pull images from registry.example.com.',
    ),
  ).toBe(true);
  click(button('Save project images'));
  await waitFor(() => named('[role=status]', 'Project images saved.') !== null);
  typeInto(field<HTMLInputElement>('Disk of one sandbox (GiB)')!, '');
  click(button('Save server limits'));
  await waitFor(() => named('[role=status]', 'Server limits saved.') !== null);
  const saves = app.requests.filter(
    ({ method, path }) => method === 'PUT' && path === SANDBOX_SETTINGS_ROUTE,
  );
  expect(saves.map(({ body }) => body)).toEqual([
    {
      'sandboxes.imageRegistries': ['ghcr.io', 'registry.example.com'],
      fold: ['sandboxes.imageRegistries'],
      expected: sandboxSettingsWithPolicy.policy,
    },
    { diskBytes: null },
  ]);
});

it('keeps a policy process cap the setting cannot hold, and never raises it', async () => {
  // A Docker workspace whose policy caps processes at 8 (the setting starts at 16).
  const eight = SandboxSettingsViewSchema.parse({
    ...sandboxSettings,
    policy: { ...sandboxSettings.policy, pidsLimit: 8 },
  });
  const app = await renderApp({ route: page, mock: { ...instanceAdmin, sandboxSettings: eight } });
  const processes = await waitFor(() => field<HTMLInputElement>('Processes in one sandbox'));
  // The field edits the server's own cap; the policy's 8 stays in effect.
  expect(processes.value).toBe('512');
  expect(
    hasText(
      'The workspace policy caps processes at 8, below the 16 this field accepts: that cap stays in effect.',
    ),
  ).toBe(true);
  typeInto(processes, '1024');
  expect(hasText('This replaces the workspace restriction')).toBe(false);
  click(button('Save server limits'));
  await waitFor(() => named('[role=status]', 'Server limits saved.') !== null);
  expect(
    app.requests.find(({ method, path }) => method === 'PUT' && path === SANDBOX_SETTINGS_ROUTE)
      ?.body,
  ).toEqual({ 'sandboxes.pidsLimit': 1024 });
});

it('only lets a disk cap be removed where the provider cannot enforce it', async () => {
  const docker = SandboxSettingsViewSchema.parse({
    ...sandboxSettings,
    policy: { ...sandboxSettings.policy, diskBytes: 10 * GIB },
  });
  const app = await renderApp({ route: page, mock: { ...instanceAdmin, sandboxSettings: docker } });
  const disk = await waitFor(() => field<HTMLInputElement>('Disk of one sandbox (GiB)'));
  expect(disk.readOnly).toBe(true);
  expect(
    hasText(
      'This provider cannot enforce a disk cap, and sessions are refused while one is set: empty it.',
    ),
  ).toBe(true);
  click(button('Remove the disk cap'));
  click(button('Save server limits'));
  await waitFor(() => named('[role=status]', 'Server limits saved.') !== null);
  expect(
    app.requests.find(({ method, path }) => method === 'PUT' && path === SANDBOX_SETTINGS_ROUTE)
      ?.body,
  ).toEqual({ diskBytes: null });
});

it('removes a process cap of the policy that Kubernetes cannot enforce', async () => {
  const kubernetes = SandboxSettingsViewSchema.parse({
    ...sandboxSettings,
    provider: 'kubernetes',
    policy: { ...sandboxSettings.policy, pidsLimit: 300 },
  });
  const app = await renderApp({
    route: page,
    mock: { ...instanceAdmin, sandboxSettings: kubernetes },
  });
  const cap = await waitFor(() => field<HTMLInputElement>('Process cap of the workspace policy'));
  expect(cap.readOnly).toBe(true);
  expect(cap.value).toBe('300');
  click(button('Remove the process cap'));
  click(button('Save server limits'));
  await waitFor(() => named('[role=status]', 'Server limits saved.') !== null);
  expect(
    app.requests.find(({ method, path }) => method === 'PUT' && path === SANDBOX_SETTINGS_ROUTE)
      ?.body,
  ).toEqual({ removePolicyPidsLimit: true });
});

it('reloads the settings when a fold meets a policy changed since the page was read', async () => {
  let reads = 0;
  await renderApp({
    route: page,
    mock: instanceAdmin,
    respond: (request) => {
      if (request.pathname !== SANDBOX_SETTINGS_ROUTE) return undefined;
      if (request.method === 'PUT') {
        return json(409, {
          statusCode: 409,
          error: 'Conflict',
          message:
            'The workspace policy changed since this page was read: reload it to see what applies now.',
          code: 'sandbox_policy_changed',
        });
      }
      reads += 1;
      return json(200, sandboxSettings);
    },
  });
  const toggle = await waitFor(() =>
    document.querySelector<HTMLButtonElement>('form[aria-label="Project images"] [role=switch]'),
  );
  click(toggle);
  click(button('Save project images'));
  await waitFor(() =>
    hasText(
      'The workspace policy changed since this page was read: reload it to see what applies now.',
    ),
  );
  await waitFor(() => reads >= 2);
});

it('shows the limits moved from the budgets, sessions under Advanced, and saves an empty one as no limit', async () => {
  const app = await renderApp({ route: page, mock: instanceAdmin });
  const perPerson = await waitFor(() => field<HTMLInputElement>('Sandboxes per person'));
  expect(perPerson.value).toBe('2');
  expect(
    hasText('Set from the budgets and the policy when the server was upgraded: check it.'),
  ).toBe(true);
  // No session limit is set: Advanced stays closed.
  const advanced = Array.from(document.querySelectorAll('details')).find((details) =>
    details.querySelector('summary')?.textContent.startsWith('Advanced · sessions'),
  )!;
  expect(advanced.open).toBe(false);
  expect(field<HTMLInputElement>('Sandboxes in total')!.placeholder).toBe('No limit');

  typeInto(perPerson, '');
  typeInto(field<HTMLInputElement>('Sessions per person')!, '3');
  click(button('Save running at once'));
  await waitFor(() => named('[role=status]', 'Running at once saved.') !== null);
  expect(
    app.requests.find(({ method, path }) => method === 'PUT' && path === SANDBOX_SETTINGS_ROUTE)
      ?.body,
  ).toEqual({ 'sandboxes.runningPerPerson': null, 'sandboxes.sessionsPerPerson': 3 });
});

it('opens Advanced when a session limit is set', async () => {
  const sessions = SandboxSettingsViewSchema.parse({
    ...sandboxSettings,
    values: { ...sandboxSettings.values, 'sandboxes.sessionsTotal': 20 },
  });
  await renderApp({ route: page, mock: { ...instanceAdmin, sandboxSettings: sessions } });
  await waitFor(() => field<HTMLInputElement>('Sessions in total'));
  const advanced = Array.from(document.querySelectorAll('details')).find((details) =>
    details.querySelector('summary')?.textContent.startsWith('Advanced · sessions'),
  )!;
  expect(advanced.open).toBe(true);
});
