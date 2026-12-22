// @vitest-environment jsdom
import { GIB, SANDBOX_SETTINGS_PAGE_PATH, type PolicySettings } from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hasText,
  renderApp,
  settle,
  typeInto,
  waitFor,
  type RecordedRequest,
} from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import {
  settingsOrganizationPolicy,
  settingsProject,
  settingsProjectInOrganization,
  settingsUrl,
} from '../../../test/fixtures/v2/project-settings/data.ts';
import {
  buttonNamed,
  settingsDialog,
  settingsTitle,
} from '../../../test/fixtures/v2/project-settings/dom.ts';
import { organizationAccount } from '../../../test/fixtures/v2/organizations/data.ts';
import { settingsServer } from '../../../test/fixtures/v2/project-settings/server.ts';
import { error, json } from '../../../test/fixtures/v2/responses.ts';
import { project } from '../../../test/fixtures/v2/shared/project.ts';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

/**
 * Opens the Sandbox tab of a project in an organization.
 *
 * @param initial - The project as the server holds it.
 * @param policy - The organization's policy response.
 * @returns The app and the server.
 */
async function openSandbox(
  initial = settingsProjectInOrganization,
  policy: PolicySettings = settingsOrganizationPolicy,
) {
  const server = settingsServer(initial);
  // The artifacts fixture owns the policies route with an empty policy.
  const policyPath = `/api/organizations/${initial.organizationId ?? ''}/policies`;
  const app = await renderApp({
    route: settingsUrl('sandbox', `/projects/${project.id}/board`),
    respond: async (request) =>
      request.method === 'GET' && request.pathname === policyPath
        ? json(200, policy)
        : server.respond(request),
    mock: {
      sampleProject: server.project(),
      // A project in an organization is edited by its owner.
      ...(initial.organizationId === undefined
        ? {}
        : { organizationAccount: organizationAccount('owner') }),
    },
  });
  await waitFor(() => settingsTitle() === 'Sandbox');
  return { app, server };
}

/**
 * The PATCH bodies sent to the project.
 *
 * @param requests - Recorded requests.
 * @returns Their bodies.
 */
function patches(requests: readonly RecordedRequest[]): unknown[] {
  return requests
    .filter(
      (request) => request.method === 'PATCH' && request.path === `/api/projects/${project.id}`,
    )
    .map((request) => request.body);
}

/**
 * A starting size field by its label.
 *
 * @param label - The field's label.
 * @returns The input.
 */
function sizeField(label: string): HTMLInputElement {
  const section = settingsDialog()!.querySelector('section[aria-label="Size"]');
  const forId = [...(section?.querySelectorAll('label') ?? [])].find(
    (candidate) => candidate.textContent === label,
  )?.htmlFor;
  const input = forId === undefined ? null : document.getElementById(forId);
  if (!(input instanceof HTMLInputElement)) throw new Error(`No ${label} field`);
  return input;
}

/**
 * The Size section's text.
 *
 * @returns The text.
 */
function sizeText(): string {
  return settingsDialog()?.querySelector('section[aria-label="Size"]')?.textContent ?? '';
}

/**
 * The inheritance line describing a field.
 *
 * @param field - The field.
 * @returns The line's text.
 */
function inheritanceOf(field: HTMLElement): string {
  const id = field.getAttribute('aria-describedby') ?? '';
  return document.getElementById(id)?.textContent ?? '';
}

const CPU = 'CPU (vCPU)';
const MEMORY = 'Memory (GiB)';

describe('Sandbox tab inherited fields', () => {
  it("shows only the starting size, inherited from the workspace's, and how far it may go", async () => {
    await openSandbox();
    const memory = await waitFor(() => {
      const field = sizeField(MEMORY);
      return field.placeholder === '4' ? field : null;
    });
    // The workspace starts at 2 vCPU and 4 GiB; its automatic maximum is 4 vCPU and 8 GiB.
    expect(memory.value).toBe('');
    expect(inheritanceOf(memory)).toBe('Workspace starting size: 4 GiB.');
    expect(sizeText()).toContain('A new sandbox starts with');
    expect(sizeText()).toContain(
      'Inherited from Settings › Sandboxes › Size. Type a value to use another starting size in this project, up to 4 vCPU and 8 GiB.',
    );
    const link = settingsDialog()!.querySelector<HTMLAnchorElement>(
      'section[aria-label="Size"] a',
    )!;
    expect(link.getAttribute('href')).toBe(SANDBOX_SETTINGS_PAGE_PATH);
    expect(link.textContent).toBe('Settings › Sandboxes › Size');
    // The removed per-project caps are gone.
    for (const gone of ['without asking', "person's approval", 'Disk', 'Processes']) {
      expect(sizeText()).not.toContain(gone);
    }
    expect(settingsDialog()!.querySelectorAll('section[aria-label="Size"] input')).toHaveLength(2);
  });

  it('saves a starting size above the workspace one, and resets a field to inherited', async () => {
    const { app, server } = await openSandbox();
    const cpu = await waitFor(() => {
      const field = sizeField(CPU);
      return field.placeholder === '2' ? field : null;
    });
    expect(cpu.value).toBe('1');
    expect(inheritanceOf(cpu)).toContain('Overrides the workspace starting size of 2 vCPU.');

    // Higher than the workspace's 2 vCPU, at its automatic maximum of 4.
    typeInto(cpu, '4');
    typeInto(sizeField(MEMORY), '6');
    click(buttonNamed('Save sandbox size'));
    await waitFor(() => patches(app.requests).length === 1);
    expect(patches(app.requests)[0]).toEqual({
      settings: { sandboxResources: { default: { cpus: 4, memoryBytes: 6 * GIB } } },
    });
    await waitFor(() => server.project().settings.sandboxResources?.default?.cpus === 4);

    // Both resets empty the fields; saving inherits the workspace's size again.
    click(await waitFor(() => buttonNamed('Reset the starting CPU to inherited')));
    click(buttonNamed('Reset the starting memory to inherited'));
    expect(sizeField(CPU).value).toBe('');
    click(buttonNamed('Save sandbox size'));
    await waitFor(() => server.project().settings.sandboxResources === undefined);
    expect(patches(app.requests)[1]).toEqual({ settings: { sandboxResources: null } });
  });

  it('saves a value under a maximum another administrator raised since the tab read it', async () => {
    // The tab read 4 vCPU; the server now allows more and accepts 5.
    const { app, server } = await openSandbox();
    const cpu = await waitFor(() => {
      const field = sizeField(CPU);
      return field.placeholder === '2' ? field : null;
    });
    typeInto(cpu, '5');
    click(buttonNamed('Save sandbox size'));
    await waitFor(() => server.project().settings.sandboxResources?.default?.cpus === 5);
    expect(patches(app.requests)).toEqual([
      { settings: { sandboxResources: { default: { cpus: 5 } } } },
    ]);
  });

  it('lets the server decide a value above the cached maximum, and rereads the maximum', async () => {
    // Another administrator may have raised the maximum since the tab read it.
    const { app, server } = await openSandbox();
    const cpu = await waitFor(() => {
      const field = sizeField(CPU);
      return field.placeholder === '2' ? field : null;
    });
    const policyReads = () => app.requests.filter(({ path }) => path.endsWith('/policies')).length;
    const before = policyReads();
    const refusal =
      "A project's sandboxes can start with 4 vCPU of CPU at most (requested 5 vCPU): the automatic approval maximum, set in Settings › Sandboxes › Size.";
    server.refuseNext(error(400, 'Bad Request', refusal));
    typeInto(cpu, '5');
    click(buttonNamed('Save sandbox size'));
    await waitFor(() => sizeText().includes(refusal));
    expect(patches(app.requests)).toEqual([
      { settings: { sandboxResources: { default: { cpus: 5 } } } },
    ]);
    expect(sizeField(CPU).value).toBe('5');
    await waitFor(() => policyReads() > before);
    // Accepted when the server allows it.
    click(buttonNamed('Save sandbox size'));
    await waitFor(() => server.project().settings.sandboxResources?.default?.cpus === 5);
  });

  it('shows a memory maximum the GiB field can save', async () => {
    const odd = Math.round(1.236 * GIB);
    const { app, server } = await openSandbox(settingsProjectInOrganization, {
      ...settingsOrganizationPolicy,
      policy: {
        sandboxResources: {
          default: { cpus: 2, memoryBytes: GIB },
          autoApproveMax: { cpus: 4, memoryBytes: odd },
        },
      },
    });
    await waitFor(() => sizeText().includes('up to 4 vCPU and 1.236 GiB.'));
    typeInto(sizeField(MEMORY), '1.236');
    click(buttonNamed('Save sandbox size'));
    await waitFor(() => patches(app.requests).length === 1);
    await waitFor(() => server.project().settings.sandboxResources?.default?.memoryBytes === odd);
  });

  it('shows a tiny memory maximum exactly, not as 0 GiB', async () => {
    await openSandbox(settingsProjectInOrganization, {
      ...settingsOrganizationPolicy,
      policy: {
        sandboxResources: {
          default: { cpus: 2, memoryBytes: 1024 ** 2 },
          autoApproveMax: { cpus: 4, memoryBytes: 1024 ** 2 },
        },
      },
    });
    await waitFor(() => sizeText().includes('up to 4 vCPU and 0.0009765625 GiB.'));
  });

  it('says which size applies when the workspace lowered its maximum below the saved one', async () => {
    await openSandbox({
      ...settingsProjectInOrganization,
      settings: {
        ...settingsProjectInOrganization.settings,
        sandboxResources: { default: { cpus: 6 } },
      },
    });
    await waitFor(() =>
      sizeText().includes(
        "The workspace's automatic approval maximum is now 4 vCPU: new sandboxes start with 4 vCPU, not the 6 vCPU saved here.",
      ),
    );
    expect(sizeField(CPU).value).toBe('6');
  });

  it('resets the idle timeout to the server default, which it names', async () => {
    const { app, server } = await openSandbox();
    const dialog = settingsDialog()!;
    expect(hasText('After 30 min', dialog)).toBe(true);
    expect(hasText('Overrides the server default.', dialog)).toBe(true);
    click(buttonNamed('Reset idle stop to inherited'));
    await waitFor(() => server.project().settings.sandboxIdleStopMinutes === null);
    expect(patches(app.requests)).toEqual([{ settings: { sandboxIdleStopMinutes: null } }]);
    await waitFor(() => hasText('Server default.Set by the server administrator.', dialog));
  });

  it('resets the image to the server default', async () => {
    const { app, server } = await openSandbox({
      ...settingsProjectInOrganization,
      settings: {
        ...settingsProjectInOrganization.settings,
        sandboxImage: { kind: 'dockerfile', path: 'Dockerfile' },
      },
    });
    click(await waitFor(() => buttonNamed('Reset the sandbox image to inherited')));
    await waitFor(() => server.project().settings.sandboxImage === null);
    expect(patches(app.requests)).toEqual([{ settings: { sandboxImage: null } }]);
  });

  it('no longer offers where agents run, even for a project that stored the removed mode', async () => {
    // As an older server could still send it.
    const legacy = { ...settingsProjectInOrganization.settings, agentExecutionMode: 'agent_host' };
    await openSandbox({ ...settingsProjectInOrganization, settings: legacy });
    const dialog = settingsDialog()!;
    expect(hasText('Share the orchestrator sandbox', dialog)).toBe(true);
    expect(dialog.querySelector('select[aria-label="Agent execution"]')).toBeNull();
    expect(hasText('Agent execution', dialog)).toBe(false);
  });

  it('follows the link to the Sandboxes page, closing the settings', async () => {
    const { app } = await openSandbox();
    const link = await waitFor(() =>
      settingsDialog()?.querySelector<HTMLAnchorElement>('section[aria-label="Size"] a'),
    );
    click(link);
    await waitFor(() => app.router.state.location.pathname === SANDBOX_SETTINGS_PAGE_PATH);
    await waitFor(() => settingsDialog() === null);
  });

  it('names the workspace level without values when the project has none', async () => {
    const { app } = await openSandbox(settingsProject);
    const cpu = sizeField(CPU);
    expect(inheritanceOf(cpu)).toBe('Workspace starting size.');
    expect(cpu.placeholder).toBe('Inherit');
    expect(sizeText()).toContain("up to the workspace's automatic approval maximum.");
    expect(app.requests.some(({ path }) => path.endsWith('/policies'))).toBe(false);
  });

  it('keeps the size draft and says why when a save fails', async () => {
    const { app, server } = await openSandbox();
    await waitFor(() => sizeField(CPU).placeholder === '2');
    typeInto(sizeField(CPU), '3');
    // Held, so the optimistic value renders before the refusal rolls it back.
    const held = server.hold();
    server.refuseNext(error(503, 'Service Unavailable', 'The server is restarting'));
    click(buttonNamed('Save sandbox size'));
    await waitFor(() => patches(app.requests).length === 1);
    await settle();
    held.release();
    await waitFor(() => hasText('The server is restarting', settingsDialog()!));
    expect(patches(app.requests)).toHaveLength(1);
    expect(sizeField(CPU).value).toBe('3');
    expect(server.project().settings.sandboxResources).toEqual({ default: { cpus: 1 } });
    // The draft can be saved again once the server answers.
    click(buttonNamed('Save sandbox size'));
    await waitFor(() => server.project().settings.sandboxResources?.default?.cpus === 3);
    await waitFor(() => !hasText('The server is restarting', settingsDialog()!));
    expect(sizeField(CPU).value).toBe('3');
  });

  it('refuses a number the browser cannot read instead of clearing the override', async () => {
    const { app } = await openSandbox();
    const cpu = await waitFor(() => {
      const field = sizeField(CPU);
      return field.value === '1' ? field : null;
    });
    // "1e" in a number field: the browser exposes an empty value and badInput.
    Object.defineProperty(cpu, 'validity', { value: { badInput: true, valid: false } });
    typeInto(cpu, '');
    click(buttonNamed('Save sandbox size'));
    await waitFor(() => hasText('Enter a number in CPU (vCPU)', settingsDialog()!));
    expect(patches(app.requests)).toEqual([]);
  });
});
