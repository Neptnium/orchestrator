// @vitest-environment jsdom
import { onlineManager } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { cleanup, click, focused, press } from '../../../test/dom';
import { CREATED_SESSION_ID, workerBySlug } from '../../../test/fixtures/v2';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  onlineManager.setOnline(true);
});

/**
 * The top bar's "+ Task" button.
 *
 * @returns The button.
 */
function topBarTask(): HTMLButtonElement {
  const found = document
    .querySelector('header')
    ?.querySelector<HTMLButtonElement>('button[aria-label="New task"]');
  if (found === null || found === undefined) throw new Error('No "+ Task" in the top bar');
  return found;
}

/**
 * The model row named `label` of the open picker.
 *
 * @param label - Model label.
 * @returns The option, or undefined.
 */
function option(label: string): HTMLElement | undefined {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
    (candidate) => candidate.textContent.trim() === label,
  );
}

/**
 * The open dialog.
 *
 * @returns The dialog element.
 */
function dialog(): HTMLElement {
  const found = document.querySelector<HTMLElement>('[role="dialog"]');
  if (found === null) throw new Error('No dialog');
  return found;
}

describe('new task dialog', () => {
  it('opens from "+ Task" with focus on the name, validates, and opens the new session', async () => {
    const { router, requests } = await renderApp({ route: '/' });
    const trigger = topBarTask();
    expect(trigger.textContent).toBe('Task');
    click(trigger);
    await waitFor(() => dialog());
    expect(dialog().textContent).toContain('New task');
    expect(focused()).toBe(field('Name'));

    click(await waitFor(() => named<HTMLButtonElement>('button', 'Start task')));
    expect(hasText('Enter a name (up to 100 characters).', dialog())).toBe(true);
    expect(field('Name')?.getAttribute('aria-invalid')).toBe('true');

    typeInto(field<HTMLInputElement>('Name')!, 'Carte des pistes du traîneau');
    typeInto(field<HTMLInputElement>('Git repository (optional)')!, 'http://insecure.example/repo');
    click(named<HTMLButtonElement>('button', 'Start task')!);
    expect(hasText('Enter a public https git URL without credentials.', dialog())).toBe(true);
    expect(
      requests.some((request) => request.method === 'POST' && request.path === '/api/sessions'),
    ).toBe(false);

    // Pick Codex and one of its models in the agent and model picker.
    const picker = dialog().querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
    expect(picker.textContent).toContain('Fake agent');
    click(picker);
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Codex')));
    expect(picker.textContent).toContain('Codex · GPT-6.2-Astra');
    click(await waitFor(() => option('GPT-6.2-Sol')));
    expect(picker.textContent).toContain('Codex · GPT-6.2-Sol');
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);

    // And the "Auto" approval mode.
    const approval = dialog().querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    expect(approval.textContent).toContain('Approve for me');
    click(approval);
    click(
      await waitFor(() =>
        Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')).find(
          (item) => item.textContent.startsWith('Auto') && !item.textContent.includes('approve'),
        ),
      ),
    );
    expect(approval.textContent).toContain('Auto');
    expect(hasText('Runs safe tools, asks for the rest', dialog())).toBe(true);

    typeInto(
      field<HTMLInputElement>('Git repository (optional)')!,
      'https://git.example.com/you/cctf-2.git',
    );
    click(named<HTMLButtonElement>('button', 'Start task')!);
    await waitFor(() => router.state.location.pathname === `/sessions/${CREATED_SESSION_ID}`);
    expect(
      requests.find((request) => request.method === 'POST' && request.path === '/api/sessions')
        ?.body,
    ).toEqual({
      name: 'Carte des pistes du traîneau',
      repoUrl: 'https://git.example.com/you/cctf-2.git',
      driver: 'codex',
      model: 'gpt-6.2-sol',
      effort: null,
      approvalMode: 'auto',
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('cannot be dismissed while the session is being created', async () => {
    let release = (): void => undefined;
    const held = new Promise<undefined>((resolve) => {
      release = () => {
        resolve(undefined);
      };
    });
    const { router, requests } = await renderApp({
      route: '/',
      respond: (request) =>
        request.method === 'POST' && request.pathname === '/api/sessions' ? held : undefined,
    });
    click(topBarTask());
    await waitFor(() => dialog());
    typeInto(field<HTMLInputElement>('Name')!, 'Carte des pistes du traîneau');
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Start task')));
    await waitFor(() => named('button', 'Starting…'));

    expect(named<HTMLButtonElement>('button', 'Cancel')?.disabled).toBe(true);
    expect(named<HTMLButtonElement>('[role="dialog"] button', 'Close')?.disabled).toBe(true);
    press(dialog(), 'Escape');
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    release();
    await waitFor(() => router.state.location.pathname === `/sessions/${CREATED_SESSION_ID}`);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(
      requests.filter((request) => request.method === 'POST' && request.path === '/api/sessions'),
    ).toHaveLength(1);
  });

  it('keeps one pending creation when the layout replaces the button that opened it', async () => {
    let release = (): void => undefined;
    const held = new Promise<undefined>((resolve) => {
      release = () => {
        resolve(undefined);
      };
    });
    const { router, requests, resize } = await renderApp({
      route: '/',
      mobile: true,
      respond: (request) =>
        request.method === 'POST' && request.pathname === '/api/sessions' ? held : undefined,
    });
    click(named<HTMLButtonElement>('button', 'Open navigation')!);
    await waitFor(() => document.querySelector('[role="dialog"][aria-label="Navigation"]'));
    click(named<HTMLButtonElement>('[aria-label="Navigation"] button', 'New task')!);
    await waitFor(() => named('button', 'Start task'));
    typeInto(field<HTMLInputElement>('Name')!, 'Carte des pistes du traîneau');
    click(named<HTMLButtonElement>('button', 'Start task')!);
    await waitFor(() => named('button', 'Starting…'));

    // Rotating to a wide layout removes the drawer and its button…
    resize(1440);
    await waitFor(() => document.querySelector('[aria-label="Navigation"]') === null);
    // …but the pending dialog stays, and "+ Task" cannot open a second form.
    expect(named('button', 'Starting…')).not.toBeNull();
    click(topBarTask());
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(named('button', 'Start task')).toBeNull();

    release();
    await waitFor(() => router.state.location.pathname === `/sessions/${CREATED_SESSION_ID}`);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(
      requests.filter((request) => request.method === 'POST' && request.path === '/api/sessions'),
    ).toHaveLength(1);
  });

  it('reports a lost connection instead of waiting on "Starting…"', async () => {
    let offline = false;
    await renderApp({
      route: '/',
      // What fetch does without a network: it rejects.
      respond: (request) =>
        offline && request.method === 'POST'
          ? Promise.reject(new TypeError('Failed to fetch'))
          : undefined,
    });
    click(topBarTask());
    await waitFor(() => dialog());
    typeInto(field<HTMLInputElement>('Name')!, 'Carte des pistes du traîneau');
    const start = await waitFor(() => named<HTMLButtonElement>('button', 'Start task'));
    offline = true;
    onlineManager.setOnline(false);
    click(start);
    await waitFor(() => hasText('Cannot reach the server. Check your connection.', dialog()));
    expect(named<HTMLButtonElement>('button', 'Cancel')?.disabled).toBe(false);
    expect(named<HTMLButtonElement>('button', 'Start task')?.disabled).toBe(false);
    press(dialog(), 'Escape');
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
  });

  it('shows agents this server cannot use as disabled, with the reason', async () => {
    await renderApp({
      route: '/',
      respond: (request) =>
        request.pathname === '/api/drivers'
          ? {
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify([
                { id: 'fake', available: true, reason: null },
                { id: 'claude-code', available: false, reason: 'no token configured' },
                { id: 'codex', available: true, reason: null },
              ]),
            }
          : undefined,
    });
    click(topBarTask());
    const picker = await waitFor(() =>
      dialog().querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]'),
    );
    click(picker);
    const claude = await waitFor(() => named<HTMLButtonElement>('button', 'Claude Code'));
    expect(claude.getAttribute('aria-disabled')).toBe('true');
    act(() => {
      claude.focus();
    });
    const tooltip = await waitFor(() => document.querySelector('[role="tooltip"]'));
    expect(tooltip.textContent).toBe(
      'Claude Code: Not configured on this server: no token configured',
    );
    expect(claude.getAttribute('aria-describedby')).toBe(tooltip.id);
    click(claude);
    expect(picker.textContent).toContain('Fake agent');
    // The static lists are empty: the picker says the list is not known yet.
    expect(hasText('The model list is not known yet.')).toBe(true);
  });

  it('only offers catalog agents and submits the available default when Fake is disabled', async () => {
    const { requests } = await renderApp({
      route: '/',
      respond: (request) =>
        request.pathname === '/api/drivers'
          ? {
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify([
                { id: 'claude-code', available: false, reason: 'no token configured' },
                { id: 'codex', available: true, reason: null },
              ]),
            }
          : undefined,
    });
    click(topBarTask());
    const picker = await waitFor(() =>
      dialog().querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]'),
    );
    expect(picker.textContent).toContain('Codex');
    expect(picker.querySelector('svg[fill="currentColor"][aria-hidden="true"]')).not.toBeNull();
    click(picker);
    await waitFor(() => named<HTMLButtonElement>('button', 'Claude Code'));
    expect(named('button', 'Fake agent')).toBeNull();
    click(picker);
    typeInto(field<HTMLInputElement>('Name')!, 'Use the available agent');
    click(named<HTMLButtonElement>('button', 'Start task')!);
    const request = await waitFor(() =>
      requests.find(({ method, path }) => method === 'POST' && path === '/api/sessions'),
    );
    expect(request.body).toMatchObject({ driver: 'codex' });
  });

  it('shows the connected account model catalog before any session is created', async () => {
    const { requests } = await renderApp({
      route: '/',
      respond: (request) =>
        request.pathname === '/api/drivers'
          ? {
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify([
                {
                  id: 'codex',
                  available: true,
                  reason: null,
                  modelsSource: 'reported',
                  modelsFetchedAt: '2026-12-14T10:00:00.000Z',
                  models: [
                    { id: 'account-default', label: 'Account default', isDefault: true },
                    { id: 'account-model', label: 'Account model' },
                  ],
                },
              ]),
            }
          : undefined,
    });
    click(topBarTask());
    const picker = await waitFor(() =>
      dialog().querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]'),
    );
    expect(picker.textContent).toContain('Account default');
    click(picker);
    click(await waitFor(() => option('Account model')));
    expect(picker.textContent).toContain('Account model');
    expect(requests.some(({ method, path }) => method === 'POST' && path === '/api/sessions')).toBe(
      false,
    );
  });

  it('closes on Escape and gives focus back to the button that opened it', async () => {
    await renderApp({ route: '/' });
    const trigger = topBarTask();
    trigger.focus();
    click(trigger);
    await waitFor(() => dialog());
    press(focused()!, 'Escape');
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
    expect(focused()).toBe(trigger);
  });

  it('also opens from the sidebar group and the session tab bar', async () => {
    await renderApp({ route: '/' });
    const nav = document.querySelector('nav[aria-label="Main"]')!;
    const sidebarPlus = Array.from(nav.querySelectorAll('button')).find(
      (button) => button.getAttribute('aria-label') === 'New task',
    )!;
    click(sidebarPlus);
    await waitFor(() => dialog());
    expect(dialog().textContent).toContain('New task');
    press(focused()!, 'Escape');
    await waitFor(() => document.querySelector('[role="dialog"]') === null);

    cleanup();
    await renderApp({ route: `/sessions/${workerBySlug('elf-run').summary.id}` });
    // On session pages the top bar has the `+` after the session tab, no "+ Task".
    const tabPlus = topBarTask();
    expect(tabPlus.textContent).toBe('');
    click(tabPlus);
    await waitFor(() => dialog());
  });
});
