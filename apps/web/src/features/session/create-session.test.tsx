// @vitest-environment jsdom
import { AGENT_ACCOUNTS_SETTINGS_PAGE_PATH, MAX_SESSION_NAME_LENGTH } from '@app/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click, focused, press } from '../../../test/dom';
import { CREATED_SESSION_ID, project, workerBySlug } from '../../../test/fixtures/v2';
import { longChatPrompt } from '../../../test/fixtures/v2/chat/data';
import { error, json } from '../../../test/fixtures/v2/responses';
import {
  drivers,
  neverProbedDrivers,
  olderCatalogDrivers,
  uploadedAttachment,
} from '../../../test/fixtures/v2/session/composer/catalog';
import { createdSession } from '../../../test/fixtures/v2/session/mutations';

const SESSION_PATH = `/sessions/${CREATED_SESSION_ID}`;
const PROMPT_PATH = `/api${SESSION_PATH}/prompts`;

/**
 * Finds the shared model picker trigger.
 * @returns The model pill on the new chat page, if loaded.
 */
function picker() {
  return document.querySelector<HTMLButtonElement>('main button[aria-label^="Model:"]');
}

/**
 * Finds the message input.
 * @returns The shared composer's prompt field.
 */
function message() {
  return field<HTMLTextAreaElement>('Message')!;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('new session', () => {
  it.each([
    ['the Sessions group', '/', 'nav button'],
    ['the home card', '/', 'main a'],
    ['the top bar', '/', 'header button'],
    ['the session tab bar', `/sessions/${workerBySlug('elf-run').summary.id}`, 'header button'],
  ])('opens a focused prompt from %s', async (_entry, route, selector) => {
    const { router } = await renderApp({ route });
    click(await waitFor(() => named(selector, 'New session')));
    await waitFor(() => router.state.location.pathname === '/chat/new');
    expect(focused()).toBe(message());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(field('Name')).toBeNull();
    expect(field('Git repository (optional)')).toBeNull();
    expect(button('Attach files')).toBeTruthy();
    expect(button('Send').disabled).toBe(true);
  });

  it('creates a project-less session with the selected model and effort and sends the full prompt', async () => {
    const { router, requests } = await renderApp({ route: '/chat/new' });
    click(await waitFor(picker));
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Codex')));
    click(await waitFor(() => named('[role="option"]', 'GPT-6.2-Sol')));
    click(picker()!);
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Effort: Default')));
    click(await waitFor(() => named('[role="menuitemradio"]', 'High')));
    typeInto(message(), longChatPrompt);
    expect(press(message(), 'Enter', { shiftKey: true }).defaultPrevented).toBe(false);
    press(message(), 'Enter');

    await waitFor(() => router.state.location.pathname === SESSION_PATH);
    expect(requests.filter(({ method }) => method === 'POST')).toEqual([
      {
        method: 'POST',
        path: '/api/sessions',
        body: {
          name: longChatPrompt.slice(0, MAX_SESSION_NAME_LENGTH).trim(),
          driver: 'codex',
          model: 'gpt-6.2-sol',
          effort: 'high',
        },
      },
      { method: 'POST', path: PROMPT_PATH, body: { text: longChatPrompt } },
    ]);
  });

  it('shows the running session picker before any sandbox exists, and sends the choice at creation', async () => {
    const { router, requests } = await renderApp({ route: '/chat/new' });
    click(await waitFor(picker));
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Claude Code')));
    // Nothing started: the catalog alone says what the default model takes.
    const fast = await waitFor(() => named<HTMLButtonElement>('button', 'Fast mode'));
    expect(fast.getAttribute('aria-pressed')).toBe('false');
    expect(
      [...document.querySelectorAll('[role="radiogroup"] [role="radio"]')].map(
        (radio) => radio.textContent,
      ),
    ).toEqual(['Auto', '200k', '500k', '1M']);
    click(fast);
    click(named('[role="radio"]', '1M')!);
    click(named<HTMLButtonElement>('button', 'Effort: Default')!);
    const ultracode = await waitFor(() =>
      document.querySelector<HTMLElement>('[role="menuitemcheckbox"]'),
    );
    expect(ultracode.textContent).toBe('Ultracode');
    click(ultracode);
    click(named('[role="menuitemradio"]', 'Xhigh')!);
    // Shown as chosen: the picker reopens on the same options.
    click(picker()!);
    expect(
      (await waitFor(() => named<HTMLButtonElement>('button', 'Fast mode'))).getAttribute(
        'aria-pressed',
      ),
    ).toBe('true');
    expect(document.querySelector('[role="radiogroup"] [aria-checked="true"]')?.textContent).toBe(
      '1M',
    );
    typeInto(message(), 'Review the survey plan');
    press(message(), 'Enter');

    await waitFor(() => router.state.location.pathname === SESSION_PATH);
    expect(
      requests.find(({ method, path }) => method === 'POST' && path === '/api/sessions'),
    ).toEqual({
      method: 'POST',
      path: '/api/sessions',
      body: {
        name: 'Review the survey plan',
        driver: 'claude-code',
        model: null,
        effort: 'xhigh',
        agentOptions: { fastMode: true, ultracode: true, autoCompactWindow: '1m' },
      },
    });
  });

  it('drops in the New chat picker the options another model does not take', async () => {
    const { router, requests } = await renderApp({ route: '/chat/new' });
    click(await waitFor(picker));
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Claude Code')));
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Fast mode')));
    click(named('[role="radio"]', '200k')!);
    // Fable 5.2 has no fast mode; Sonnet 5.5 takes nothing.
    click(named('[role="option"]', 'Fable 5.2')!);
    expect(hasText('Fast mode removed: Fable 5.2 does not take it.')).toBe(true);
    click(picker()!);
    await waitFor(() => named('[role="radio"]', '200k'));
    expect(named('button', 'Fast mode')).toBeNull();
    click(named('[role="option"]', 'Sonnet 5.5')!);
    expect(hasText('Auto-compact window removed: Sonnet 5.5 does not take it.')).toBe(true);
    expect(hasText('Fast mode removed')).toBe(false);
    typeInto(message(), 'Review the survey plan');
    press(message(), 'Enter');
    await waitFor(() => router.state.location.pathname === SESSION_PATH);
    expect(
      requests.find(({ method, path }) => method === 'POST' && path === '/api/sessions')?.body,
    ).toEqual({
      name: 'Review the survey plan',
      driver: 'claude-code',
      model: 'sonnet-5.5',
      effort: null,
    });
  });

  it('offers what Codex has in the New chat picker: fast mode on the models with one', async () => {
    await renderApp({ route: '/chat/new' });
    click(await waitFor(picker));
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Codex')));
    await waitFor(() => named('[role="option"]', 'GPT-6.2-Sol'));
    // The default model has none, and Codex has neither window nor Ultracode.
    expect(named('button', 'Fast mode')).toBeNull();
    expect(document.querySelector('[role="radiogroup"]')).toBeNull();
    click(named('[role="option"]', 'GPT-6.2-Sol')!);
    click(picker()!);
    expect(await waitFor(() => named<HTMLButtonElement>('button', 'Fast mode'))).toBeTruthy();
    expect(document.querySelector('[role="radiogroup"]')).toBeNull();
    click(named<HTMLButtonElement>('button', 'Effort: Default')!);
    await waitFor(() => named('[role="menuitemradio"]', 'High'));
    expect(document.querySelector('[role="menuitemcheckbox"]')).toBeNull();
  });

  it('offers the options of an account that was never read from its agent', async () => {
    await renderApp({
      route: '/chat/new',
      respond: ({ pathname }) =>
        pathname === '/api/drivers' ? json(200, neverProbedDrivers) : undefined,
    });
    click(await waitFor(picker));
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Claude Code')));
    expect(await waitFor(() => named<HTMLButtonElement>('button', 'Fast mode'))).toBeTruthy();
    expect(document.querySelectorAll('[role="radiogroup"] [role="radio"]')).toHaveLength(4);
    click(named<HTMLButtonElement>('button', 'Effort: Default')!);
    expect(
      (await waitFor(() => document.querySelector('[role="menuitemcheckbox"]'))).textContent,
    ).toBe('Ultracode');
  });

  it('drops a chosen option when a model refresh says the model lacks it, and creates the session without it', async () => {
    // First a catalog that does not say whether Sonnet has a fast mode (the
    // driver's table offers it), then the refreshed one: it has none.
    let refreshed = false;
    const { router, requests } = await renderApp({
      route: '/chat/new',
      respond: ({ pathname }) =>
        pathname === '/api/drivers'
          ? json(200, refreshed ? drivers : olderCatalogDrivers)
          : undefined,
    });
    click(await waitFor(picker));
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Claude Code')));
    click(await waitFor(() => named('[role="option"]', 'Sonnet 5.5')));
    click(picker()!);
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Fast mode')));
    click(named('[role="radio"]', '200k')!);
    expect(picker()!.getAttribute('aria-label')).toContain('fast mode');

    refreshed = true;
    await act(() => router.options.context.queryClient.invalidateQueries());
    // The draft follows the catalog: nothing stays on that can no longer be turned off.
    await waitFor(() => !picker()!.getAttribute('aria-label')!.includes('fast mode'));
    expect(picker()!.getAttribute('aria-label')).not.toContain('auto-compact');
    expect(named('button', 'Fast mode')).toBeNull();
    // And the page says so, in one line.
    expect(
      hasText('Fast mode and auto-compact window removed: Sonnet 5.5 does not take them.'),
    ).toBe(true);

    typeInto(message(), 'Review the survey plan');
    press(message(), 'Enter');
    await waitFor(() => router.state.location.pathname === SESSION_PATH);
    expect(
      requests.find(({ method, path }) => method === 'POST' && path === '/api/sessions')?.body,
    ).toEqual({
      name: 'Review the survey plan',
      driver: 'claude-code',
      model: 'sonnet-5.5',
      effort: null,
    });
  });

  it('closes the mobile drawer when opening the chat page', async () => {
    const { router } = await renderApp({ route: '/', mobile: true });
    click(button('Open navigation'));
    await waitFor(() => document.querySelector('[aria-label="Navigation"][role="dialog"]'));
    click(named<HTMLButtonElement>('[aria-label="Navigation"] button', 'New session')!);
    await waitFor(() => router.state.location.pathname === '/chat/new');
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
    expect(focused()).not.toBe(message());
  });

  it('links to agent accounts when there are no available agents', async () => {
    const { router, requests } = await renderApp({
      route: '/chat/new',
      mock: { chatCatalog: 'unconfigured' },
    });
    await waitFor(() => hasText('No agent account connected.'));
    typeInto(message(), 'Help me plan the spring trail survey.');
    expect(button('Send').disabled).toBe(true);
    press(message(), 'Enter');
    expect(requests.some(({ method }) => method === 'POST')).toBe(false);
    click(named<HTMLAnchorElement>('main a', 'Agent accounts settings')!);
    await waitFor(() => router.state.location.pathname === AGENT_ACCOUNTS_SETTINGS_PAGE_PATH);
  });

  it('explains why sending requires a model and clears the hint when one is selected', async () => {
    const hint = 'Choose a model to send your message.';
    await renderApp({ route: '/chat/new', mock: { chatCatalog: 'requires-model' } });
    await waitFor(picker);
    typeInto(message(), 'Help me plan the spring trail survey.');
    expect(hasText(hint)).toBe(true);
    expect(button('Send').disabled).toBe(true);

    click(picker()!);
    click(await waitFor(() => named('[role="option"]', 'GPT-6.2-Sol')));
    expect(hasText(hint)).toBe(false);
    expect(button('Send').disabled).toBe(false);
  });

  it('reloads the agent catalog after an error', async () => {
    let fail = true;
    await renderApp({
      route: '/chat/new',
      respond: ({ pathname }) => {
        if (pathname !== '/api/drivers') return undefined;
        return fail ? error(503, 'Unavailable', 'Could not load agents.') : json(200, drivers);
      },
    });
    const retry = await waitFor(() => named<HTMLButtonElement>('main button', 'Retry'));
    fail = false;
    click(retry);
    await waitFor(picker);
    expect(named('main button', 'Retry')).toBeNull();
  });

  it('keeps the draft and allows retry after creation fails', async () => {
    let fail = true;
    const { router } = await renderApp({
      route: '/chat/new',
      respond: ({ method, pathname }) => {
        if (fail && method === 'POST' && pathname === '/api/sessions') {
          fail = false;
          return error(503, 'Unavailable', 'The sandbox could not be started.');
        }
        return undefined;
      },
    });
    await waitFor(picker);
    typeInto(message(), 'Help me plan the spring trail survey.');
    click(button('Send'));
    await waitFor(() => hasText('The sandbox could not be started.'));
    expect(focused()).toBe(message());
    expect(message().value).toBe('Help me plan the spring trail survey.');
    click(button('Send'));
    await waitFor(() => router.state.location.pathname === SESSION_PATH);
  });

  it('prevents duplicate sends and retries the prompt on the same session', async () => {
    let release!: () => void;
    const held = new Promise<ReturnType<typeof error>>((resolve) => {
      release = () => {
        resolve(error(503, 'Unavailable', 'Try again in a moment.'));
      };
    });
    let attempt = 0;
    const { router, requests } = await renderApp({
      route: '/chat/new',
      respond: ({ pathname }) => (pathname === PROMPT_PATH && ++attempt === 1 ? held : undefined),
    });
    await waitFor(picker);
    typeInto(message(), 'Help me plan the spring trail survey.');
    act(() => {
      message().form!.requestSubmit();
      message().form!.requestSubmit();
    });
    await waitFor(() => requests.some(({ path }) => path === PROMPT_PATH));
    expect(button('Send').disabled).toBe(true);
    expect(hasText('Sending message…')).toBe(true);
    expect(router.state.location.pathname).toBe('/chat/new');
    release();
    await waitFor(() => hasText('Try again in a moment.'));
    expect(message().value).toBe('Help me plan the spring trail survey.');
    click(button('Send'));
    await waitFor(() => router.state.location.pathname === SESSION_PATH);
    expect(requests.filter(({ method }) => method === 'POST').map(({ path }) => path)).toEqual([
      '/api/sessions',
      PROMPT_PATH,
      PROMPT_PATH,
    ]);
  });

  it('sends an uploaded attachment after the runner connects', async () => {
    class AttachmentUpload extends EventTarget {
      upload = new EventTarget();
      status = 201;
      responseText = JSON.stringify(uploadedAttachment);
      open() {}
      setRequestHeader() {}
      send() {
        this.dispatchEvent(new Event('load'));
      }
    }
    vi.stubGlobal('XMLHttpRequest', AttachmentUpload);
    const created = createdSession({ name: 'Review these survey notes' });
    const { router, requests } = await renderApp({
      route: '/chat/new',
      respond: ({ method, pathname }) =>
        method === 'GET' && pathname === `/api${SESSION_PATH}`
          ? json(200, { ...created, sandbox: { ...created.sandbox, runnerConnected: true } })
          : undefined,
    });
    await waitFor(picker);
    const file = new File(['Trail notes'], uploadedAttachment.name, { type: 'text/plain' });
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', { value: [file] });
    act(() => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => named('button', `Remove ${file.name}`));
    typeInto(message(), created.name);
    await waitFor(() => !button('Send').disabled);
    click(button('Send'));
    await waitFor(() => router.state.location.pathname === SESSION_PATH);
    const statusIndex = requests.findIndex(({ path }) => path === `/api${SESSION_PATH}`);
    const promptIndex = requests.findIndex(({ path }) => path === PROMPT_PATH);
    expect(statusIndex).toBeGreaterThan(-1);
    expect(promptIndex).toBeGreaterThan(statusIndex);
    expect(requests[promptIndex]?.body).toEqual({
      text: created.name,
      attachmentIds: [uploadedAttachment.id],
    });
  });

  it('keeps the project board task dialog', async () => {
    const { router } = await renderApp({ route: `/projects/${project.id}/board` });
    click(await waitFor(() => named<HTMLButtonElement>('header button:enabled', 'New task')));
    await waitFor(() => document.querySelector('[role="dialog"]'));
    expect(router.state.location.pathname).toBe(`/projects/${project.id}/board`);
    expect(hasText('New task', document.querySelector('[role="dialog"]')!)).toBe(true);
    expect(message()).toBeNull();
  });
});
