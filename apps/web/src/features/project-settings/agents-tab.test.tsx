// @vitest-environment jsdom
import { DriverInfoSchema } from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hasText,
  renderApp,
  settle,
  typeInto,
  waitFor,
  type RecordedRequest,
  type RenderAppOptions,
} from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import {
  agentRefusal,
  defaultsProject,
  settingsUrl,
} from '../../../test/fixtures/v2/project-settings/data.ts';
import {
  buttonStarting,
  buttonNamed,
  choose,
  menuEntries,
  settingsDialog,
  settingsTitle,
} from '../../../test/fixtures/v2/project-settings/dom.ts';
import {
  settingsServer,
  type SettingsServer,
} from '../../../test/fixtures/v2/project-settings/server.ts';
import { json } from '../../../test/fixtures/v2/responses.ts';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

/**
 * Opens the Agents tab.
 *
 * @param server - The project server.
 * @param options - Other `renderApp` options.
 * @returns The recorded requests.
 */
async function openAgents(server: SettingsServer, options: Partial<RenderAppOptions> = {}) {
  const app = await renderApp({
    route: settingsUrl('agents', '/'),
    respond: server.respond,
    ...options,
  });
  await waitFor(() => settingsTitle() === 'Agents');
  await waitFor(() => buttonStarting('Worker model:').textContent === 'Opus 5.5 (1M context)');
  return app.requests;
}

/**
 * The agents each PATCH sent.
 *
 * @param requests - Recorded requests.
 * @returns The `settings.agents` of each PATCH.
 */
function sentAgents(requests: readonly RecordedRequest[]): unknown[] {
  return requests
    .filter((request) => request.method === 'PATCH')
    .map((request) => (request.body as { settings: { agents: unknown } }).settings.agents);
}

describe('Agents tab', () => {
  it('shows each role with its agent, model, effort and approval', async () => {
    await openAgents(settingsServer());
    expect(buttonStarting('Worker agent:').getAttribute('aria-label')).toBe(
      'Worker agent: Claude Code',
    );
    expect(buttonStarting('Orchestrator model:').getAttribute('aria-label')).toBe(
      'Orchestrator model: Opus 5.5 (1M context)',
    );
    expect(buttonStarting('Worker effort:').textContent).toBe('High effort');
    expect(buttonStarting('Reviewer agent:').getAttribute('aria-label')).toBe(
      'Reviewer agent: Codex',
    );
    expect(buttonStarting('Reviewer model:').textContent).toBe('GPT-6.2-Sol');
    expect(buttonStarting('Reviewer effort:').textContent).toBe('Default effort');
    expect(buttonStarting('Worker approval:').getAttribute('aria-label')).toBe(
      'Worker approval: Auto',
    );
  });

  it('resets model and effort when the driver changes, as a new session resolves them', async () => {
    const server = settingsServer();
    const requests = await openAgents(server);
    choose('Reviewer agent', 'Claude Code');
    await waitFor(() => server.project().settings.agents.reviewer.driver === 'claude-code');
    expect(sentAgents(requests)).toEqual([
      { reviewer: { driver: 'claude-code', model: null, effort: null, approvalMode: 'auto' } },
    ]);
    await waitFor(() => buttonStarting('Reviewer model:').textContent === 'Default model');
  });

  it('disables the pickers for a queued role until its choices are saved', async () => {
    const server = settingsServer();
    const requests = await openAgents(server);
    const first = server.hold();
    choose('Reviewer agent', 'Claude Code');
    await waitFor(() => sentAgents(requests).length === 1);
    choose('Worker model', 'Sonnet 5.5');
    await settle();
    const workerWaiting = buttonStarting('Worker approval:').disabled;
    const orchestratorAvailable = !buttonStarting('Orchestrator approval:').disabled;
    const sentWhileHeld = sentAgents(requests).length;
    first.release();

    expect(workerWaiting).toBe(true);
    expect(orchestratorAvailable).toBe(true);
    expect(sentWhileHeld).toBe(1);
    await waitFor(() => !buttonStarting('Worker approval:').disabled);
    expect(server.project().settings.agents.worker.model).toBe('sonnet-5.5');
  });

  it('keeps a queued role guarded after switching away and back', async () => {
    const server = settingsServer();
    const app = await renderApp({ route: settingsUrl('general', '/'), respond: server.respond });
    await waitFor(() => settingsTitle() === 'General');
    const held = server.hold();
    click(buttonNamed('Rename project'));
    typeInto(settingsDialog()!.querySelector<HTMLInputElement>('form input')!, 'cctf-3');
    click(buttonNamed('Save'));
    await waitFor(() => app.requests.some(({ method }) => method === 'PATCH'));

    click(
      await waitFor(() =>
        settingsDialog()?.querySelector<HTMLElement>('a[href$="settingsTab=agents"]'),
      ),
    );
    await waitFor(() => settingsTitle() === 'Agents');
    choose('Worker agent', 'Codex');
    await waitFor(() => buttonStarting('Worker approval:').disabled);
    click(
      await waitFor(() =>
        settingsDialog()?.querySelector<HTMLElement>('a[href$="settingsTab=general"]'),
      ),
    );
    await waitFor(() => settingsTitle() === 'General');
    click(
      await waitFor(() =>
        settingsDialog()?.querySelector<HTMLElement>('a[href$="settingsTab=agents"]'),
      ),
    );
    await waitFor(() => settingsTitle() === 'Agents');
    const workerWaiting = buttonStarting('Worker approval:').disabled;
    const reviewerAvailable = !buttonStarting('Reviewer approval:').disabled;
    held.release();

    expect(workerWaiting).toBe(true);
    expect(reviewerAvailable).toBe(true);
    await waitFor(
      () =>
        !buttonStarting('Worker approval:').disabled &&
        server.project().settings.agents.worker.driver === 'codex',
    );
  });

  it('resets the effort when the model changes, and keeps it otherwise', async () => {
    const server = settingsServer();
    const requests = await openAgents(server);
    choose('Worker model', 'Sonnet 5.5');
    await waitFor(() => server.project().settings.agents.worker.model === 'sonnet-5.5');
    choose('Worker effort', 'Low');
    await waitFor(() => server.project().settings.agents.worker.effort === 'low');
    choose('Worker approval', 'Ask me');
    await waitFor(() => server.project().settings.agents.worker.approvalMode === 'approve_for_me');
    expect(sentAgents(requests)).toEqual([
      {
        worker: { driver: 'claude-code', model: 'sonnet-5.5', effort: null, approvalMode: 'auto' },
      },
      {
        worker: { driver: 'claude-code', model: 'sonnet-5.5', effort: 'low', approvalMode: 'auto' },
      },
      {
        worker: {
          driver: 'claude-code',
          model: 'sonnet-5.5',
          effort: 'low',
          approvalMode: 'approve_for_me',
        },
      },
    ]);
  });

  it('takes "Default" as a choice, naming the model it stands for', async () => {
    const server = settingsServer();
    const requests = await openAgents(server);
    click(buttonStarting('Worker model:'));
    expect(menuEntries('Worker model')[0]).toEqual({
      label: 'Default',
      description: 'Opus 5.5',
      disabled: false,
    });
    click(buttonStarting('Worker model:'));
    choose('Worker model', 'Default');
    await waitFor(() => server.project().settings.agents.worker.model === null);
    expect(sentAgents(requests)).toEqual([
      { worker: { driver: 'claude-code', model: null, effort: null, approvalMode: 'auto' } },
    ]);
  });

  it("shows the server's 422 problems on the field they name, and goes back", async () => {
    const server = settingsServer();
    await openAgents(server);
    server.refuseNext(json(422, agentRefusal));
    choose('Reviewer model', 'GPT-6.1 Terra');
    await waitFor(() => hasText('Codex did not report this model.'));
    const model = buttonStarting('Reviewer model:');
    expect(model.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(model.getAttribute('aria-describedby') ?? '')?.textContent).toBe(
      'Codex did not report this model.',
    );
    expect(model.textContent).toBe('GPT-6.2-Sol');
    expect(buttonStarting('Worker model:').getAttribute('aria-invalid')).toBeNull();
    expect(server.project().settings.agents.reviewer.model).toBe('gpt-6.2-sol');
  });

  it('names the refused driver even after restoring the saved one', async () => {
    const server = settingsServer();
    await openAgents(server);
    server.refuseNext(
      json(422, {
        ...agentRefusal,
        problems: [{ role: 'reviewer', field: 'driver', code: 'driver_unavailable' }],
      }),
    );
    choose('Reviewer agent', 'Claude Code');
    await waitFor(() => buttonStarting('Reviewer agent:').getAttribute('aria-invalid') === 'true');
    expect(buttonStarting('Reviewer agent:').getAttribute('aria-label')).toBe(
      'Reviewer agent: Codex',
    );
    expect(hasText('Claude Code is not available on this server.')).toBe(true);
  });

  it('names the refused effort even after restoring the saved effort', async () => {
    const server = settingsServer();
    await openAgents(server);
    server.refuseNext(
      json(422, {
        ...agentRefusal,
        problems: [{ role: 'worker', field: 'effort', code: 'unsupported_effort' }],
      }),
    );
    choose('Worker effort', 'Low');
    await waitFor(() => buttonStarting('Worker effort:').getAttribute('aria-invalid') === 'true');
    expect(buttonStarting('Worker effort:').textContent).toBe('High effort');
    expect(hasText('does not support Low effort.')).toBe(true);
  });

  it('selects the first available driver for unset roles when Fake is off', async () => {
    const server = settingsServer(defaultsProject);
    const { requests } = await renderApp({
      route: settingsUrl('agents', '/'),
      respond: (request) =>
        request.pathname === '/api/drivers'
          ? json(200, [
              { id: 'claude-code', available: false, reason: 'No credentials configured' },
              { id: 'codex', available: true, reason: null },
            ])
          : server.respond(request),
    });
    await waitFor(() => buttonStarting('Worker agent:').textContent === 'Codex');
    expect(buttonStarting('Orchestrator agent:').textContent).toBe('Codex');
    expect(buttonStarting('Reviewer agent:').textContent).toBe('Codex');
    click(buttonStarting('Worker agent:'));
    expect(menuEntries('Worker agent').map(({ label }) => label)).toEqual(['Claude Code', 'Codex']);
    expect(requests.filter(({ method }) => method === 'PATCH')).toEqual([]);
  });

  it('starts from the defaults, and disables drivers the server cannot run', async () => {
    const catalog = DriverInfoSchema.array().parse([
      { id: 'fake', available: true, reason: null },
      { id: 'claude-code', available: false, reason: 'No credentials configured' },
      { id: 'codex', available: true, reason: null, modelsSource: 'reported' },
    ]);
    const server = settingsServer(defaultsProject);
    const requests = await renderApp({
      route: settingsUrl('agents', '/'),
      respond: (request) =>
        request.pathname === '/api/drivers' ? json(200, catalog) : server.respond(request),
    }).then((app) => app.requests);
    await waitFor(
      () =>
        buttonStarting('Worker agent:').getAttribute('aria-label') === 'Worker agent: Fake agent',
    );
    expect(buttonStarting('Worker model:').textContent).toBe('Default model');
    // A role the project never set offers Auto, as a new session gets it.
    expect(buttonStarting('Worker approval:').textContent).toBe('Auto');
    click(buttonStarting('Worker agent:'));
    expect(menuEntries('Worker agent')).toEqual([
      { label: 'Fake agent', disabled: false, description: '' },
      { label: 'Claude Code', disabled: true, description: 'No credentials configured' },
      { label: 'Codex', disabled: false, description: '' },
    ]);
    click(buttonStarting('Worker agent:'));
    expect(requests.filter((request) => request.method === 'PATCH')).toEqual([]);
  });
});
