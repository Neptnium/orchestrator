// @vitest-environment jsdom
import { AGENT_ACCOUNTS_SETTINGS_PAGE_PATH, MAX_SESSION_NAME_LENGTH } from '@app/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click, focused, press } from '../../../test/dom';
import { CREATED_SESSION_ID, project, workerBySlug } from '../../../test/fixtures/v2';
import { longChatPrompt } from '../../../test/fixtures/v2/chat/data';
import { error, json } from '../../../test/fixtures/v2/responses';
import { drivers, uploadedAttachment } from '../../../test/fixtures/v2/session/composer/catalog';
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
