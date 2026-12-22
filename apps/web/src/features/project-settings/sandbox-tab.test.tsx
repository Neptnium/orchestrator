// @vitest-environment jsdom
import { GIB } from '@app/protocol';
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
 * @returns The app and the server.
 */
async function openSandbox(initial = settingsProjectInOrganization) {
  const server = settingsServer(initial);
  // The artifacts fixture owns the policies route with an empty policy.
  const policyPath = `/api/organizations/${initial.organizationId ?? ''}/policies`;
  const app = await renderApp({
    route: settingsUrl('sandbox', `/projects/${project.id}/board`),
    respond: async (request) =>
      request.method === 'GET' && request.pathname === policyPath
        ? json(200, settingsOrganizationPolicy)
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
 * A size field by its tier group and label.
 *
 * @param group - The tier's plain name.
 * @param label - The field's label.
 * @returns The input.
 */
function sizeField(group: string, label: string): HTMLInputElement {
  const groups = settingsDialog()!.querySelectorAll<HTMLElement>('[role="group"]');
  const found = [...groups].find(
    (candidate) =>
      document.getElementById(candidate.getAttribute('aria-labelledby') ?? '')?.textContent ===
      group,
  );
  const forId = [...(found?.querySelectorAll('label') ?? [])].find(
    (candidate) => candidate.textContent === label,
  )?.htmlFor;
  const input = forId === undefined ? null : document.getElementById(forId);
  if (!(input instanceof HTMLInputElement)) throw new Error(`No ${label} field in "${group}"`);
  return input;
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

const STARTS = 'A new sandbox starts with';
const GROWS = 'An agent may grow it without asking, up to';

describe('Sandbox tab inherited fields', () => {
  it("shows the organization's values in the empty size fields, with a link to their page", async () => {
    await openSandbox();
    await waitFor(() => sizeField(GROWS, 'CPU (vCPU)').placeholder === '4');
    const cpu = sizeField(GROWS, 'CPU (vCPU)');
    expect(cpu.value).toBe('');
    expect(inheritanceOf(cpu)).toBe('Organization default: 4 vCPU.');
    expect(inheritanceOf(sizeField(STARTS, 'Memory (GiB)'))).toBe('Organization default: 4 GiB.');
    expect(sizeField(STARTS, 'Memory (GiB)').placeholder).toBe('4');
    expect(inheritanceOf(sizeField("Fixed for the sandbox's life", 'Disk (GiB)'))).toBe(
      'Organization default: 20 GiB.',
    );
    const link = settingsDialog()!.querySelector<HTMLAnchorElement>(
      'section[aria-label="Size"] a',
    )!;
    expect(link.getAttribute('href')).toBe('/settings/organization/policies');
    expect(link.textContent).toBe('Set in Settings › Organization › Policies');
  });

  it('says what a set field overrides, and resets one field or the whole size', async () => {
    const { app, server } = await openSandbox();
    const cpu = await waitFor(() => {
      const field = sizeField(STARTS, 'CPU (vCPU)');
      return field.placeholder === '2' ? field : null;
    });
    expect(cpu.value).toBe('1');
    expect(inheritanceOf(cpu)).toContain('Overrides the organization default of 2 vCPU.');

    // A field's reset empties it; the form saves it with the others.
    click(buttonNamed(`Reset ${STARTS.toLowerCase()} CPU to inherited`));
    expect(sizeField(STARTS, 'CPU (vCPU)').value).toBe('');
    typeInto(sizeField(GROWS, 'Memory (GiB)'), '6');
    click(buttonNamed('Save sandbox size'));
    await waitFor(() => patches(app.requests).length === 1);
    expect(patches(app.requests)[0]).toEqual({
      settings: { sandboxResources: { autoApproveMax: { memoryBytes: 6 * GIB } } },
    });
    await waitFor(
      () => server.project().settings.sandboxResources?.autoApproveMax?.memoryBytes === 6 * GIB,
    );

    // The section's reset clears every field at once.
    click(await waitFor(() => buttonNamed('Reset the whole sandbox size to inherited')));
    await waitFor(() => server.project().settings.sandboxResources === undefined);
    expect(patches(app.requests)[1]).toEqual({ settings: { sandboxResources: null } });
    await waitFor(() => sizeField(GROWS, 'Memory (GiB)').value === '');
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

  it('follows the link to the Policies page, closing the settings', async () => {
    const { app } = await openSandbox();
    const link = await waitFor(() =>
      settingsDialog()?.querySelector<HTMLAnchorElement>('section[aria-label="Size"] a'),
    );
    click(link);
    await waitFor(() => app.router.state.location.pathname === '/settings/organization/policies');
    await waitFor(() => settingsDialog() === null);
  });

  it('names the organization level without values when the project has none', async () => {
    const { app } = await openSandbox(settingsProject);
    const cpu = sizeField(STARTS, 'CPU (vCPU)');
    expect(inheritanceOf(cpu)).toBe('Organization default.');
    expect(cpu.placeholder).toBe('Inherit');
    expect(app.requests.some(({ path }) => path.endsWith('/policies'))).toBe(false);
  });

  it('keeps the size draft and says why when a save fails', async () => {
    const { app, server } = await openSandbox();
    await waitFor(() => sizeField(GROWS, 'CPU (vCPU)').placeholder === '4');
    typeInto(sizeField(GROWS, 'CPU (vCPU)'), '3');
    // Held, so the optimistic value renders before the refusal rolls it back.
    const held = server.hold();
    server.refuseNext(error(503, 'Service Unavailable', 'The server is restarting'));
    click(buttonNamed('Save sandbox size'));
    await waitFor(() => patches(app.requests).length === 1);
    await settle();
    held.release();
    await waitFor(() => hasText('The server is restarting', settingsDialog()!));
    expect(patches(app.requests)).toHaveLength(1);
    expect(sizeField(GROWS, 'CPU (vCPU)').value).toBe('3');
    expect(sizeField(STARTS, 'CPU (vCPU)').value).toBe('1');
    expect(server.project().settings.sandboxResources).toEqual({ default: { cpus: 1 } });
    // The draft can be saved again once the server answers.
    click(buttonNamed('Save sandbox size'));
    await waitFor(() => server.project().settings.sandboxResources?.autoApproveMax?.cpus === 3);
    await waitFor(() => !hasText('The server is restarting', settingsDialog()!));
    expect(sizeField(GROWS, 'CPU (vCPU)').value).toBe('3');
  });

  it('says why resetting the whole size failed', async () => {
    const { server } = await openSandbox();
    server.refuseNext(error(403, 'Forbidden', 'Admin access or higher is required.'));
    click(await waitFor(() => buttonNamed('Reset the whole sandbox size to inherited')));
    await waitFor(() =>
      hasText(
        'Admin access or higher is required.',
        settingsDialog()!.querySelector('section[aria-label="Size"]')!,
      ),
    );
    expect(server.project().settings.sandboxResources).toEqual({ default: { cpus: 1 } });
    expect(sizeField(STARTS, 'CPU (vCPU)').value).toBe('1');
  });

  it('refuses a number the browser cannot read instead of clearing the override', async () => {
    const { app } = await openSandbox();
    const cpu = await waitFor(() => {
      const field = sizeField(STARTS, 'CPU (vCPU)');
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
