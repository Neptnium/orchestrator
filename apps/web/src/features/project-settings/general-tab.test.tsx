// @vitest-environment jsdom
import { UpdateProjectRequestSchema } from '@app/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hasText,
  renderApp,
  settle,
  typeInto,
  waitFor,
  type RecordedRequest,
} from '../../../test/app';
import { cleanup, click, focused } from '../../../test/dom';
import { settingsProject, settingsUrl } from '../../../test/fixtures/v2/project-settings/data.ts';
import {
  buttonNamed,
  settingsDialog,
  settingsTitle,
} from '../../../test/fixtures/v2/project-settings/dom.ts';
import {
  settingsServer,
  type SettingsServer,
} from '../../../test/fixtures/v2/project-settings/server.ts';
import { error, json } from '../../../test/fixtures/v2/responses.ts';
import { project } from '../../../test/fixtures/v2/shared/project.ts';
import { SETTINGS_TAB_LABELS } from './settings-url';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

/**
 * Opens a settings tab over a project page (its row shows in the sidebar).
 * The rows that were on General before ST9 are on General, Repositories
 * (branch and merge rules) and Sandbox.
 *
 * @param tab - The tab.
 * @param server - The project server; a fresh one by default.
 * @returns The recorded requests and the server.
 */
async function openTab(
  tab: 'general' | 'repositories' | 'sandbox',
  server: SettingsServer = settingsServer(),
) {
  const app = await renderApp({
    route: settingsUrl(tab, `/projects/${project.id}/board`),
    respond: server.respond,
    mock: { sampleProject: server.project() },
  });
  await waitFor(() => settingsTitle() === SETTINGS_TAB_LABELS[tab]);
  return { requests: app.requests, server };
}

/**
 * Opens the General tab over a project page.
 *
 * @param server - The project server; a fresh one by default.
 * @returns The recorded requests and the server.
 */
async function openGeneral(server: SettingsServer = settingsServer()) {
  return openTab('general', server);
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
 * The sidebar's link to the project.
 *
 * @returns Its text.
 */
function sidebarName(): string {
  return (
    document.querySelector(`nav[aria-label="Main"] a[href="/projects/${project.id}"]`)
      ?.textContent ?? ''
  );
}

/**
 * Types into the open row editor and submits it.
 *
 * @param value - The text.
 */
function submitEditor(value: string): void {
  const input = settingsDialog()!.querySelector<HTMLInputElement>('form input:not([disabled])')!;
  typeInto(input, value);
  click(buttonNamed('Save'));
}

/** Finds a switch by the visible label it references.
 * @param label - Visible switch name.
 * @returns The switch.
 */
function settingSwitch(label: string): HTMLButtonElement {
  const toggles = settingsDialog()!.querySelectorAll<HTMLButtonElement>('[role="switch"]');
  const found = [...toggles].find(
    (candidate) =>
      document.getElementById(candidate.getAttribute('aria-labelledby') ?? '')?.textContent ===
      label,
  );
  if (found === undefined) throw new Error(`No switch named "${label}"`);
  return found;
}

describe('General tab', () => {
  it('confirms archiving, handles a refusal, and removes the archived project from the sidebar', async () => {
    const { requests, server } = await openGeneral();
    const archive = buttonNamed('Archive project');
    const dialog = () =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).find(
        (element) => element.querySelector('h2')?.textContent === 'Archive project?',
      );
    const action = (label: string) =>
      Array.from(dialog()?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(
        (button) => button.textContent === label,
      )!;

    await waitFor(() => sidebarName() === server.project().name);
    archive.focus();
    click(archive);
    await waitFor(dialog);
    expect(focused()).toBe(action('Cancel'));
    click(action('Cancel'));
    await waitFor(() => dialog() === undefined);
    expect(focused()).toBe(archive);
    expect(patches(requests)).toEqual([]);

    server.refuseNext(error(500, 'Internal Server Error', 'Archive unavailable'));
    click(archive);
    click(action('Archive project'));
    await waitFor(() =>
      dialog()?.querySelector('[role="alert"]')?.textContent.includes('Archive unavailable'),
    );
    expect(sidebarName()).toBe(server.project().name);

    click(action('Archive project'));
    await waitFor(() => dialog() === undefined && sidebarName() === '');
    await waitFor(() => focused()?.textContent === 'Project archived');
    expect(server.project().archivedAt).not.toBeNull();
    expect(patches(requests)).toEqual([{ archived: true }, { archived: true }]);
    click(buttonNamed('Close settings'));
    await waitFor(() => settingsDialog() === null && focused()?.id === 'main');
  });

  it('shows the owner avatar, falls back on image error, and saves the avatar toggle', async () => {
    const label = "Use the repository owner's avatar";
    const url = `/api/projects/${project.id}/avatar?v=abc`;
    let enabled = true;
    const avatarProject = () => ({
      ...settingsProject,
      repositoryAvatar: { enabled, url },
    });
    const server = settingsServer(avatarProject());
    const { requests } = await openGeneral({
      ...server,
      project: avatarProject,
      respond: async (request) => {
        if (request.method === 'GET' && request.pathname === '/api/projects') {
          return json(200, [avatarProject()]);
        }
        if (request.pathname === `/api/projects/${project.id}`) {
          if (request.method === 'PATCH') {
            enabled = UpdateProjectRequestSchema.parse(request.body).useRepositoryAvatar ?? true;
          }
          return json(200, avatarProject());
        }
        return server.respond(request);
      },
    });
    const selector = `img[src="${url}"]`;
    const dialog = settingsDialog()!;
    const avatar = dialog.querySelector<HTMLImageElement>(selector);
    expect(avatar).not.toBeNull();
    expect(document.querySelector(`nav[aria-label="Main"] ${selector}`)).not.toBeNull();
    expect(settingSwitch(label).getAttribute('aria-checked')).toBe('true');

    const tile = avatar?.parentElement;
    act(() => {
      avatar?.dispatchEvent(new Event('error'));
    });
    expect(tile?.textContent).toBe(settingsProject.initial);
    expect(dialog.querySelector(selector)).toBeNull();

    click(settingSwitch(label));
    await waitFor(() => !settingSwitch(label).disabled && !enabled);
    expect(settingSwitch(label).getAttribute('aria-checked')).toBe('false');
    expect(document.querySelector(selector)).toBeNull();

    click(settingSwitch(label));
    await waitFor(() => !settingSwitch(label).disabled && enabled);
    expect(dialog.querySelector(selector)).not.toBeNull();
    expect(patches(requests)).toEqual([
      { useRepositoryAvatar: false },
      { useRepositoryAvatar: true },
    ]);
  });

  it('saves and clears an explicit project agent execution mode', async () => {
    const { requests } = await openTab('sandbox');
    const select = settingsDialog()!.querySelector<HTMLSelectElement>(
      'select[aria-label="Agent execution"]',
    )!;
    expect(select.value).toBe('');
    const change = (value: string): void => {
      act(() => {
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };
    change('agent_host');
    await waitFor(() => patches(requests).length === 1 && !select.disabled);
    expect(patches(requests)[0]).toEqual({ settings: { agentExecutionMode: 'agent_host' } });
    expect(hasText('Experimental, not verified against the real agent.', settingsDialog()!)).toBe(
      true,
    );
    change('');
    await waitFor(() => patches(requests).length === 2 && !select.disabled);
    expect(patches(requests)[1]).toEqual({ settings: { agentExecutionMode: null } });
  });

  it('shows the rows the protocol maps, and leaves out the unmodelled ones', async () => {
    await openGeneral();
    const dialog = settingsDialog()!;
    for (const label of ['Project name', 'Repository', 'Session prefix']) {
      expect(hasText(label, dialog)).toBe(true);
    }
    expect(hasText('Project folder', dialog)).toBe(false);
    expect(hasText('Workers request a built-in review', dialog)).toBe(false);
    expect(hasText('Default branch', dialog)).toBe(false);
    expect(hasText(project.repoUrl, dialog)).toBe(true);
    expect(hasText('Branches are named ao/<session>/root.', dialog)).toBe(true);
  });

  it('shows the branch and pull request rows on Repositories', async () => {
    await openTab('repositories');
    const dialog = settingsDialog()!;
    await waitFor(() => hasText('Default branch', dialog));
    for (const label of ['Default branch', 'Auto review PRs', 'Default merge method']) {
      expect(hasText(label, dialog)).toBe(true);
    }
    expect(hasText('auto(main)', dialog)).toBe(true);
  });

  it('renames at once, before the server answers, everywhere the name shows', async () => {
    const server = settingsServer();
    const { requests } = await openGeneral(server);
    const held = server.hold();
    click(buttonNamed('Rename project'));
    submitEditor('cctf-3');
    await waitFor(() => sidebarName() === 'cctf-3');
    expect(hasText('cctf-3', settingsDialog()!)).toBe(true);
    held.release();
    await waitFor(() => server.project().name === 'cctf-3');
    await settle();
    expect(patches(requests)).toEqual([{ name: 'cctf-3' }]);
    expect(sidebarName()).toBe('cctf-3');
    expect(focused()).toBe(buttonNamed('Rename project'));
  });

  it('saves two quick renames in order', async () => {
    const server = settingsServer();
    const { requests } = await openGeneral(server);
    const first = server.hold();
    click(buttonNamed('Rename project'));
    submitEditor('cctf-3');
    await waitFor(() => patches(requests).length === 1 && sidebarName() === 'cctf-3');

    click(buttonNamed('Rename project'));
    submitEditor('cctf-4');
    await settle();
    const sentWhileHeld = patches(requests);
    const nameWhileHeld = sidebarName();
    first.release();

    expect(sentWhileHeld).toEqual([{ name: 'cctf-3' }]);
    expect(nameWhileHeld).toBe('cctf-3');
    await waitFor(() => server.project().name === 'cctf-4' && sidebarName() === 'cctf-4');
    expect(patches(requests)).toEqual([{ name: 'cctf-3' }, { name: 'cctf-4' }]);
  });

  it('rolls back queued failures across different rows', async () => {
    const server = settingsServer();
    const { requests } = await openGeneral(server);
    const first = server.hold();
    server.refuseNext(error(409, 'Conflict', 'A project named cctf-3 exists'));
    click(buttonNamed('Rename project'));
    submitEditor('cctf-3');
    await waitFor(() => patches(requests).length === 1 && sidebarName() === 'cctf-3');

    const second = server.hold();
    const toggle = settingSwitch("Use the repository owner's avatar");
    const before = toggle.getAttribute('aria-checked');
    click(toggle);
    await settle();
    first.release();
    await waitFor(() => hasText('A project named cctf-3 exists') && patches(requests).length === 2);
    server.refuseNext(error(400, 'Bad Request', 'Avatar updates are not supported yet'));
    second.release();

    await waitFor(() => hasText('Avatar updates are not supported yet'));
    expect(sidebarName()).toBe('cctf-2');
    expect(toggle.getAttribute('aria-checked')).toBe(before);
  });

  it('goes back when the server refuses, and reopens the edit with the reason', async () => {
    const server = settingsServer();
    await openGeneral(server);
    server.refuseNext(error(409, 'Conflict', 'A project named cctf-3 exists'));
    click(buttonNamed('Rename project'));
    submitEditor('cctf-3');
    await waitFor(() => hasText('A project named cctf-3 exists'));
    expect(sidebarName()).toBe('cctf-2');
    expect(settingsDialog()!.querySelector<HTMLInputElement>('form input')?.value).toBe('cctf-3');
  });

  it("checks each field with the protocol's schema before sending", async () => {
    const { requests } = await openGeneral();
    click(buttonNamed('Rename project'));
    submitEditor('   ');
    expect(hasText('Enter a name')).toBe(true);
    click(buttonNamed('Cancel'));

    click(buttonNamed('Edit session prefix'));
    submitEditor('AO');
    expect(hasText('Lowercase letters, digits and inner "-" only')).toBe(true);
    click(buttonNamed('Cancel'));
    expect(patches(requests)).toEqual([]);
  });

  it("checks the default branch with the protocol's schema before sending", async () => {
    const { requests } = await openTab('repositories');
    click(await waitFor(() => buttonNamed('Edit default branch')));
    click(settingsDialog()!.querySelector<HTMLButtonElement>('form [role="switch"]')!);
    submitEditor('my branch');
    expect(hasText('Branch names use letters, digits, ".", "_", "-" and "/"')).toBe(true);
    expect(patches(requests)).toEqual([]);
  });

  it('switches the default branch between a name and auto', async () => {
    const server = settingsServer();
    const { requests } = await openTab('repositories', server);
    click(await waitFor(() => buttonNamed('Edit default branch')));
    click(settingsDialog()!.querySelector<HTMLButtonElement>('form [role="switch"]')!);
    submitEditor('develop');
    await waitFor(() => server.project().defaultBranch === 'develop');
    await waitFor(
      () => hasText('develop', settingsDialog()!) && !hasText('auto(', settingsDialog()!),
    );
    click(buttonNamed('Edit default branch'));
    click(settingsDialog()!.querySelector<HTMLButtonElement>('form [role="switch"]')!);
    click(buttonNamed('Save'));
    await waitFor(() => server.project().defaultBranchAuto);
    expect(patches(requests)).toEqual([{ defaultBranch: 'develop' }, { defaultBranchAuto: true }]);
  });

  it('saves "Auto review PRs" for new workers', async () => {
    const server = settingsServer();
    const { requests } = await openTab('repositories', server);
    const toggle = settingSwitch('Auto review PRs');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    const held = server.hold();
    click(toggle);
    // On before the server answers.
    await waitFor(() => toggle.getAttribute('aria-checked') === 'true');
    expect(server.project().settings.workerAutomation.autoReview).toBe(false);
    held.release();
    await waitFor(() => server.project().settings.workerAutomation.autoReview);
    expect(patches(requests)).toEqual([{ settings: { workerAutomation: { autoReview: true } } }]);
  });

  it('saves "Agent merges", and the approved review it waits for under auto', async () => {
    const server = settingsServer();
    const { requests } = await openTab('repositories', server);
    const dialog = settingsDialog()!;
    expect(hasText('Workers cannot merge their pull requests.', dialog)).toBe(true);
    expect(() => settingSwitch('Require an approved review')).toThrow();
    const auto = [...dialog.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
      (tab) => tab.textContent === 'Auto',
    )!;
    click(auto);
    await waitFor(() => server.project().settings.merges.agentMerges === 'auto');
    const review = await waitFor(() => {
      try {
        return settingSwitch('Require an approved review');
      } catch {
        return null;
      }
    });
    expect(review.getAttribute('aria-checked')).toBe('true');
    click(review);
    await waitFor(() => !server.project().settings.merges.requireApprovedReview);
    expect(patches(requests)).toEqual([
      { settings: { merges: { agentMerges: 'auto' } } },
      { settings: { merges: { requireApprovedReview: false } } },
    ]);
  });

  it("saves the project's approvals to merge", async () => {
    const server = settingsServer();
    const { requests } = await openTab('repositories', server);
    const trigger = await waitFor(() =>
      settingsDialog()!.querySelector<HTMLButtonElement>(
        'button[aria-label="Approvals to merge: None"]',
      ),
    );
    click(trigger);
    const two = await waitFor(() =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
        (item) => item.textContent === '2 approvals',
      ),
    );
    click(two);
    await waitFor(() => server.project().settings.merges.approvalsToMerge === 2);
    expect(patches(requests)).toEqual([{ settings: { merges: { approvalsToMerge: 2 } } }]);
  });

  it('saves the project setting for shared worker sandboxes', async () => {
    const server = settingsServer();
    const { requests } = await openTab('sandbox', server);
    const toggle = settingSwitch('Share the orchestrator sandbox');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    click(toggle);
    await waitFor(() => server.project().settings.shareOrchestratorSandbox);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(patches(requests)).toEqual([{ settings: { shareOrchestratorSandbox: true } }]);
  });

  it('reports a refused settings write and rolls back the optimistic change', async () => {
    const server = settingsServer();
    await openTab('repositories', server);
    const message = 'Updating settings or defaultBranchAuto is not supported yet';
    server.refuseNext(error(400, 'Bad Request', message));
    const toggle = settingSwitch('Auto review PRs');
    click(toggle);
    await waitFor(() => hasText(message));
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });

  it('reports a server that answers without saving the setting, and shows what it holds', async () => {
    const server = settingsServer();
    await openTab('repositories', server);
    server.refuseNext(json(200, settingsProject));
    const toggle = settingSwitch('Auto review PRs');
    click(toggle);
    await waitFor(() => hasText('This server does not save this setting yet.'));
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });
});
