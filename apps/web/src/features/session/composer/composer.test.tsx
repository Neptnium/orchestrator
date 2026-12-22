// @vitest-environment jsdom
import {
  MAX_ATTACHMENT_BYTES,
  parseSessionEvent,
  SessionDetailSchema,
  type AttachmentRef,
  type SessionStatus,
} from '@app/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hasText,
  named,
  renderApp,
  settle,
  typeInto,
  waitFor,
  type RecordedRequest,
} from '../../../../test/app';
import { cleanup, click, press, render } from '../../../../test/dom';
import { makeEvent } from '../../../../test/fixtures';
import {
  composerSessionBySlug,
  fixtureId,
  mockApiResponse,
  queuedAttachment,
  sessionStreams,
  workerBySlug,
  type MockResponse,
} from '../../../../test/fixtures/v2';
import { json } from '../../../../test/fixtures/v2/responses';
import { claudeKeyAccount } from '../../agent-accounts/fixtures';
import { SessionComposer } from './SessionComposer';
import type { Uploader } from './use-attachment-drafts';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

/**
 * The message box.
 *
 * @returns The textarea.
 */
function messageBox(): HTMLTextAreaElement {
  const found = document.querySelector<HTMLTextAreaElement>('textarea');
  if (found === null) throw new Error('No message box');
  return found;
}

/**
 * The composer's alert line.
 *
 * @returns Its text, or '' when there is none.
 */
function alertText(): string {
  return document.querySelector('form [role="alert"]')?.textContent ?? '';
}

/** Returns the composer's persistent announcement region. */
function composerStatus(): HTMLElement | null {
  return document.querySelector('[role="status"][aria-label="Composer"]');
}

/**
 * Picks files with the composer's hidden file input.
 *
 * @param files - The files.
 */
function pickFiles(files: File[]): void {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (input === null) throw new Error('No file input');
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  act(() => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

/**
 * A small file, optionally claiming another size.
 *
 * @param name - File name.
 * @param size - Size to report; the content's by default.
 * @returns The file.
 */
function file(name: string, size?: number): File {
  const made = new File(['contenu'], name, { type: 'text/plain' });
  if (size !== undefined) Object.defineProperty(made, 'size', { value: size });
  return made;
}

/** An upload the test finishes by hand. */
interface PendingUpload {
  file: File;
  progress: (fraction: number) => void;
  resolve: (ref: AttachmentRef) => void;
  reject: (error: Error) => void;
  signal: AbortSignal | undefined;
}

/**
 * An uploader whose uploads the test drives.
 *
 * @returns The uploader and the uploads it started.
 */
function manualUploader(): { upload: Uploader; uploads: PendingUpload[] } {
  const uploads: PendingUpload[] = [];
  const upload: Uploader = (picked, options) =>
    new Promise((resolve, reject) => {
      uploads.push({
        file: picked,
        progress: (fraction) => {
          act(() => {
            options.onProgress?.(fraction);
          });
        },
        resolve,
        reject,
        signal: options.signal,
      });
      options.signal?.addEventListener('abort', () => {
        reject(new DOMException('Upload aborted', 'AbortError'));
      });
    });
  return { upload, uploads };
}

/**
 * The reference the server gives an uploaded file.
 *
 * @param n - Index, for the id.
 * @param name - File name.
 * @returns The reference.
 */
function refFor(n: number, name: string): AttachmentRef {
  return { ...queuedAttachment, id: fixtureId(6, 100 + n), name };
}

/**
 * Renders a `SessionComposer` for the idle Codex fixture, with `fetch`
 * answered by the mock API.
 *
 * @param upload - The uploader.
 * @param status - Session status.
 * @param hold - Delays the answer to a path while the returned promise is pending.
 * @returns The requests sent.
 */
function renderComposer(
  upload: Uploader,
  status: SessionStatus = 'ready',
  hold?: (path: string) => Promise<unknown> | undefined,
): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  vi.stubGlobal(
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        'http://localhost',
      );
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      requests.push({ method, path: url.pathname, body });
      await hold?.(url.pathname);
      const answer: MockResponse = mockApiResponse(
        { method, pathname: url.pathname, searchParams: url.searchParams, body },
        { authenticated: true },
      );
      return new Response(answer.body === '' ? null : answer.body, {
        status: answer.status,
        headers: { 'Content-Type': answer.contentType },
      });
    },
  );
  const { detail, events } = composerSessionBySlug('composer-codex');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SessionComposer
        sessionId={detail.id}
        session={{ ...detail, status }}
        status={status}
        events={events}
        replayThrough={detail.lastSeq}
        upload={upload}
      />
    </QueryClientProvider>,
  );
  return requests;
}

describe('composer attachments', () => {
  it('uploads files with progress, waits for them, then sends them as references', async () => {
    const { upload, uploads } = manualUploader();
    const requests = renderComposer(upload);
    typeInto(messageBox(), 'Voici les traces.');
    pickFiles([file('trace-1.gpx'), file('trace-2.gpx')]);

    const chips = () => Array.from(document.querySelectorAll('ul[aria-label="Attached files"] li'));
    expect(chips().map((chip) => chip.textContent)).toEqual(['trace-1.gpx0%', 'trace-2.gpx0%']);
    uploads[0]!.progress(0.5);
    expect(chips()[0]?.textContent).toBe('trace-1.gpx50%');
    expect(
      document
        .querySelector('[role="progressbar"][aria-label="Uploading trace-1.gpx"]')
        ?.getAttribute('aria-valuenow'),
    ).toBe('50');
    const send = named<HTMLButtonElement>('button', 'Send')!;
    expect(send.disabled).toBe(true);
    expect(send.title).toBe('Wait for the files to finish uploading');

    await act(async () => {
      uploads[0]!.resolve(refFor(1, 'trace-1.gpx'));
      uploads[1]!.resolve(refFor(2, 'trace-2.gpx'));
      await Promise.resolve();
    });
    expect(chips().map((chip) => chip.textContent)).toEqual([
      'trace-1.gpx47 KiB',
      'trace-2.gpx47 KiB',
    ]);
    expect(send.disabled).toBe(false);
    click(send);
    await waitFor(() => requests.find((request) => request.path.endsWith('/prompts')));
    expect(requests.find((request) => request.path.endsWith('/prompts'))?.body).toEqual({
      text: 'Voici les traces.',
      attachmentIds: [fixtureId(6, 101), fixtureId(6, 102)],
    });
    await waitFor(() => chips().length === 0);
    expect(messageBox().value).toBe('');
  });

  it('keeps the files and text added while a send is on its way (review: pending send)', async () => {
    const { upload, uploads } = manualUploader();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests = renderComposer(upload, 'ready', (path) =>
      path.endsWith('/prompts') ? held : undefined,
    );
    typeInto(messageBox(), 'Voici la trace.');
    pickFiles([file('trace-1.gpx')]);
    await act(async () => {
      uploads[0]!.resolve(refFor(1, 'trace-1.gpx'));
      await Promise.resolve();
    });
    click(named<HTMLButtonElement>('button', 'Send')!);
    await waitFor(() => requests.find((request) => request.path.endsWith('/prompts')));

    // While the prompt is on its way: a new file and more text.
    pickFiles([file('trace-2.gpx')]);
    typeInto(messageBox(), 'Voici la trace. Et la suivante :');
    release();
    await waitFor(() => !hasText('trace-1.gpx'));
    expect(requests.find((request) => request.path.endsWith('/prompts'))?.body).toEqual({
      text: 'Voici la trace.',
      attachmentIds: [fixtureId(6, 101)],
    });
    expect(hasText('trace-2.gpx')).toBe(true);
    expect(uploads[1]?.signal?.aborted).toBe(false);
    expect(messageBox().value).toBe('Voici la trace. Et la suivante :');
  });

  it('keeps a pending send tracked when the errors are dismissed (review: dismiss)', async () => {
    const { upload } = manualUploader();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests = renderComposer(upload, 'ready', (path) =>
      path.endsWith('/prompts') ? held : undefined,
    );
    pickFiles([file('video.mov', MAX_ATTACHMENT_BYTES + 1)]);
    expect(alertText()).toContain('video.mov is larger than 25 MiB.');
    typeInto(messageBox(), 'Lance le checker.');
    click(named<HTMLButtonElement>('button', 'Send')!);
    await waitFor(() => requests.find((request) => request.path.endsWith('/prompts')));
    click(named<HTMLButtonElement>('button', 'Dismiss')!);
    expect(alertText()).toBe('');
    // Still sending: the button stays busy, a second click sends nothing.
    const send = named<HTMLButtonElement>('button', 'Send')!;
    expect(send.disabled).toBe(true);
    click(send);
    release();
    await waitFor(() => messageBox().value === '');
    expect(requests.filter((request) => request.path.endsWith('/prompts'))).toHaveLength(1);
  });

  it('refuses files over 25 MiB and beyond 10 per message, with clear errors', () => {
    const { upload, uploads } = manualUploader();
    renderComposer(upload);
    pickFiles([
      file('video.mov', MAX_ATTACHMENT_BYTES + 1),
      ...Array.from({ length: 11 }, (_, index) => file(`note-${index + 1}.txt`)),
    ]);
    expect(uploads).toHaveLength(10);
    expect(document.querySelectorAll('ul[aria-label="Attached files"] li')).toHaveLength(10);
    expect(alertText()).toContain('video.mov is larger than 25 MiB.');
    expect(alertText()).toContain('A message can carry 10 files at most: 1 file was not added.');
    click(named<HTMLButtonElement>('button', 'Dismiss')!);
    expect(alertText()).toBe('');
    pickFiles([file('one-more.txt')]);
    expect(alertText()).toBe('A message can carry 10 files at most: 1 file was not added.');
  });

  it('retries a failed upload, and removing a file aborts its upload', async () => {
    const { upload, uploads } = manualUploader();
    renderComposer(upload);
    const status = composerStatus();
    expect(status?.textContent).toBe('');
    pickFiles([file('capture.txt'), file('slow.bin')]);
    expect(status?.textContent).toBe('Uploading 2 files.');
    uploads[0]!.progress(0.5);
    expect(status?.textContent).toBe('Uploading 2 files.');
    await act(async () => {
      uploads[0]!.reject(new Error('Le serveur a refusé le fichier'));
      await Promise.resolve();
    });
    expect(alertText()).toContain(
      'capture.txt could not be uploaded: Le serveur a refusé le fichier',
    );
    expect(named('button', 'Retry uploading capture.txt')).not.toBeNull();
    click(named<HTMLButtonElement>('button', 'Retry uploading capture.txt')!);
    expect(uploads).toHaveLength(3);
    expect(uploads[2]?.file.name).toBe('capture.txt');
    expect(alertText()).toBe('');
    expect(status?.textContent).toBe('Retrying upload of capture.txt.');
    await act(async () => {
      uploads[2]!.resolve(refFor(1, 'capture.txt'));
      await Promise.resolve();
    });
    expect(status?.textContent).toBe('Uploaded capture.txt.');
    expect(composerStatus()).toBe(status);

    click(named<HTMLButtonElement>('button', 'Remove slow.bin')!);
    expect(uploads[1]?.signal?.aborted).toBe(true);
    expect(hasText('slow.bin')).toBe(false);
  });

  it('deletes an uploaded file the user removes, and never a file sent in a prompt', async () => {
    const { upload, uploads } = manualUploader();
    const requests = renderComposer(upload);
    const deletes = () =>
      requests.filter(
        ({ method, path }) => method === 'DELETE' && path.startsWith('/api/attachments/'),
      );
    pickFiles([file('draft.txt'), file('uploading.bin'), file('sent.txt')]);
    await act(async () => {
      uploads[0]!.resolve(refFor(1, 'draft.txt'));
      uploads[2]!.resolve(refFor(3, 'sent.txt'));
      await Promise.resolve();
    });
    click(named<HTMLButtonElement>('button', 'Remove draft.txt')!);
    await waitFor(() => deletes().length === 1);
    expect(deletes()[0]?.path).toBe(`/api/attachments/${refFor(1, 'draft.txt').id}`);
    // Still uploading: the upload is aborted, there is nothing to delete.
    click(named<HTMLButtonElement>('button', 'Remove uploading.bin')!);
    expect(uploads[1]?.signal?.aborted).toBe(true);

    typeInto(messageBox(), 'Here it is.');
    press(messageBox(), 'Enter');
    await waitFor(() => messageBox().value === '');
    await settle();
    expect(requests.filter((request) => request.path.endsWith('/prompts'))).toHaveLength(1);
    expect(deletes()).toHaveLength(1);
  });

  it('locks the files of a prompt on its way, so removing one cannot fail it (review: delete race)', async () => {
    const { upload, uploads } = manualUploader();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests = renderComposer(upload, 'ready', (path) =>
      path.endsWith('/prompts') ? held : undefined,
    );
    const deletes = () =>
      requests.filter(
        ({ method, path }) => method === 'DELETE' && path.startsWith('/api/attachments/'),
      );
    typeInto(messageBox(), 'Voici la trace.');
    pickFiles([file('trace-1.gpx')]);
    await act(async () => {
      uploads[0]!.resolve(refFor(1, 'trace-1.gpx'));
      await Promise.resolve();
    });
    click(named<HTMLButtonElement>('button', 'Send')!);
    await waitFor(() => requests.find((request) => request.path.endsWith('/prompts')));

    // The prompt names trace-1.gpx: deleting it now would make the server refuse the prompt.
    const locked = named<HTMLButtonElement>('button', 'Remove trace-1.gpx')!;
    expect(locked.disabled).toBe(true);
    click(locked);
    // A file added meanwhile stays editable.
    pickFiles([file('trace-2.gpx')]);
    await act(async () => {
      uploads[1]!.resolve(refFor(2, 'trace-2.gpx'));
      await Promise.resolve();
    });
    expect(named<HTMLButtonElement>('button', 'Remove trace-2.gpx')!.disabled).toBe(false);
    await settle();
    expect(deletes()).toEqual([]);

    release();
    await waitFor(() => !hasText('trace-1.gpx'));
    click(named<HTMLButtonElement>('button', 'Remove trace-2.gpx')!);
    await waitFor(() => deletes().length === 1);
    expect(deletes()[0]?.path).toBe(`/api/attachments/${refFor(2, 'trace-2.gpx').id}`);
  });

  it('gives the files back to the draft when the send fails (review: delete race)', async () => {
    const { upload, uploads } = manualUploader();
    let fail = (): void => undefined;
    const held = new Promise<void>((_resolve, reject) => {
      fail = () => {
        reject(new TypeError('Failed to fetch'));
      };
    });
    const requests = renderComposer(upload, 'ready', (path) =>
      path.endsWith('/prompts') ? held : undefined,
    );
    typeInto(messageBox(), 'Voici la trace.');
    pickFiles([file('trace-1.gpx')]);
    await act(async () => {
      uploads[0]!.resolve(refFor(1, 'trace-1.gpx'));
      await Promise.resolve();
    });
    click(named<HTMLButtonElement>('button', 'Send')!);
    await waitFor(() => requests.find((request) => request.path.endsWith('/prompts')));
    expect(named<HTMLButtonElement>('button', 'Remove trace-1.gpx')!.disabled).toBe(true);

    fail();
    await waitFor(() => !named<HTMLButtonElement>('button', 'Remove trace-1.gpx')!.disabled);
    expect(messageBox().value).toBe('Voici la trace.');
    click(named<HTMLButtonElement>('button', 'Remove trace-1.gpx')!);
    await waitFor(() =>
      requests.some(
        ({ method, path }) =>
          method === 'DELETE' && path === `/api/attachments/${refFor(1, 'trace-1.gpx').id}`,
      ),
    );
    expect(hasText('trace-1.gpx')).toBe(false);
  });

  it('keeps the settings for when the agent has started (the runner announces them)', async () => {
    const { upload } = manualUploader();
    renderComposer(upload, 'provisioning');
    await waitFor(() => hasText('GPT-6.2-Sol'));
    const pill = document.querySelector<HTMLButtonElement>('button[aria-label^="Model: "]')!;
    expect(pill.disabled).toBe(true);
    expect(pill.title).toBe('Available once the agent has started.');
    const approval = named<HTMLButtonElement>('button', 'Approval mode: Auto')!;
    expect(approval.disabled).toBe(true);
    expect(approval.title).toBe('Available once the agent has started.');
    expect(messageBox().placeholder).toBe('The sandbox is starting…');
  });

  it('disables everything once the session ended', async () => {
    const { upload } = manualUploader();
    renderComposer(upload, 'stopped');
    // Until the catalog answers, the pill shows the model id.
    await waitFor(() => hasText('GPT-6.2-Sol'));
    expect(messageBox().disabled).toBe(true);
    expect(messageBox().placeholder).toBe('This session has ended.');
    expect(named<HTMLButtonElement>('button', 'Attach files')?.disabled).toBe(true);
    const pill = document.querySelector<HTMLButtonElement>('button[aria-label^="Model: "]')!;
    expect(pill.getAttribute('aria-label')).toBe('Model: Codex, GPT-6.2-Sol, effort Low');
    expect(pill.disabled).toBe(true);
    expect(named<HTMLButtonElement>('button', 'Approval mode: Auto')?.disabled).toBe(true);
  });
});

/**
 * A 409 answer with the server's message.
 *
 * @param message - The message.
 * @returns The response.
 */
function conflict(message: string): MockResponse {
  return {
    status: 409,
    contentType: 'application/json',
    body: JSON.stringify({ statusCode: 409, error: 'Conflict', message }),
  };
}

/**
 * Route of a composer fixture session.
 *
 * @param slug - Fixture slug.
 * @returns The path.
 */
function routeOf(slug: string): string {
  return `/sessions/${composerSessionBySlug(slug).detail.id}`;
}

/**
 * The queue strip above the composer.
 *
 * @returns The strip, or null.
 */
function queueStrip(): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    'section[aria-label$="queued message"],section[aria-label$="queued messages"]',
  );
}

describe('composer on a session page', () => {
  it.each([
    ['opencode', 'anthropic'],
    ['aider', 'openai'],
  ] as const)(
    'offers only %s keys matching the session’s %s gateway on the default model',
    async (driver, modelGatewayApi) => {
      const { detail, events } = composerSessionBySlug('composer-codex');
      const organizationId = fixtureId(24, 1);
      const session = {
        ...detail,
        driver,
        model: null,
        accountId: null,
        accountOrganizationId: organizationId,
        accountSwitchable: true,
        modelGatewayApi,
      };
      const accounts = (['anthropic', 'openai'] as const).map((provider, index) => ({
        ...claudeKeyAccount,
        id: fixtureId(80, index + 10),
        agent: driver,
        provider,
        label: `${provider} account`,
        hint: null,
        isDefault: false,
        source: 'personal',
      }));
      await renderApp({
        route: routeOf('composer-codex'),
        streams: { [session.id]: { status: session, events: [...events] } },
        respond: ({ method, pathname }) => {
          if (method === 'GET' && pathname === `/api/sessions/${session.id}`)
            return json(200, session);
          if (
            method === 'GET' &&
            pathname === `/api/organizations/${organizationId}/agent-accounts/options`
          )
            return json(200, { accounts });
          return undefined;
        },
      });
      click(await waitFor(() => named<HTMLButtonElement>('button', 'Account')));
      const items = await waitFor(() => {
        const options = Array.from(document.querySelectorAll('[role="menuitemradio"]'));
        return options.length > 0 ? options : undefined;
      });
      expect(items).toHaveLength(1);
      expect(items[0]?.textContent).toContain(`${modelGatewayApi} account`);
    },
  );

  it('edits only the viewer’s queued message, preserves its files, and returns focus', async () => {
    const { events } = composerSessionBySlug('composer-manage-queue');
    const { requests, streams } = await renderApp({ route: routeOf('composer-manage-queue') });
    const edit = await waitFor(() =>
      queueStrip()?.querySelector<HTMLButtonElement>('button[aria-label^="Edit queued message"]'),
    );
    expect(
      queueStrip()?.querySelectorAll('button[aria-label^="Edit queued message"]'),
    ).toHaveLength(1);
    click(edit);
    const editor = () => queueStrip()!.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(document.activeElement).toBe(editor());
    expect(queueStrip()?.textContent).toContain(queuedAttachment.name);
    typeInto(editor(), 'Discard this draft');
    press(editor(), 'Escape');
    expect(document.activeElement).toBe(queueStrip()?.querySelectorAll('li')[1]);
    expect(requests.some(({ method }) => method === 'PATCH')).toBe(false);

    click(
      await waitFor(() =>
        queueStrip()?.querySelector<HTMLButtonElement>('button[aria-label^="Edit queued message"]'),
      ),
    );
    typeInto(editor(), 'Check the attached trace again.');
    press(editor(), 'Enter');
    await waitFor(() => queueStrip()?.textContent.includes('Check the attached trace again.'));
    expect(await waitFor(() => requests.find(({ method }) => method === 'PATCH'))).toMatchObject({
      body: { text: 'Check the attached trace again.' },
    });
    const accepted = fixtureId(4, 95);
    streams[0]!.emit(
      makeEvent(events.length + 1, 'prompt.edited', {
        commandId: accepted,
        promptCommandId: fixtureId(4, 2013),
        actorId: fixtureId(1, 1),
        text: 'Check the attached trace again.',
        attachments: [queuedAttachment],
      }),
    );
    await waitFor(() =>
      queueStrip()?.querySelector<HTMLButtonElement>(
        'button[aria-label^="Edit queued message"]:enabled',
      ),
    );
    expect(queueStrip()?.textContent).toContain('1file');
  });

  it('reorders focused rows with Alt+Arrow and rolls back a conflict while refreshing the log', async () => {
    let reject: (() => void) | undefined;
    const { requests } = await renderApp({
      route: routeOf('composer-manage-queue'),
      respond: ({ method, pathname }) =>
        method === 'PUT' && pathname.endsWith('/prompts/order')
          ? new Promise((resolve) => {
              reject = () => {
                resolve(conflict('The queue changed. Try moving the message again'));
              };
            })
          : undefined,
    });
    const rows = () => Array.from(queueStrip()?.querySelectorAll<HTMLLIElement>('li') ?? []);
    const first = await waitFor(() => (rows()[0]?.tabIndex === 0 ? rows()[0] : undefined));
    const second = rows()[1];
    first.focus();
    press(first, 'ArrowDown', { altKey: true });
    await waitFor(() => rows()[0] === second);
    expect(document.activeElement).toBe(first);
    expect(await waitFor(() => requests.find(({ method }) => method === 'PUT'))).toMatchObject({
      body: { promptCommandIds: [fixtureId(4, 2013), fixtureId(4, 2012)] },
    });
    await waitFor(() => reject);
    reject!();
    await waitFor(() => rows()[0] === first);
    expect(document.activeElement).toBe(first);
    await waitFor(() => hasText('The queue changed. Try moving the message again'));
    expect(
      await waitFor(() =>
        requests.find(({ method, path }) => method === 'GET' && path.endsWith('/events')),
      ),
    ).toBeDefined();
  });

  it('reorders from the drag handle and sends the full order', async () => {
    const { requests } = await renderApp({ route: routeOf('composer-manage-queue') });
    const handle = await waitFor(() =>
      queueStrip()?.querySelector<HTMLButtonElement>('button[aria-label^="Move queued message"]'),
    );
    const first = handle.closest('li');
    const second = first?.nextElementSibling;
    expect(second).toBeDefined();
    Object.defineProperty(handle, 'setPointerCapture', { value: vi.fn() });
    Object.defineProperty(document, 'elementFromPoint', {
      value: () => second,
      configurable: true,
    });
    try {
      act(() => {
        handle.dispatchEvent(
          new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, pointerId: 1 }),
        );
      });
      act(() => {
        handle.dispatchEvent(
          new PointerEvent('pointermove', { bubbles: true, isPrimary: true, pointerId: 1 }),
        );
        handle.dispatchEvent(
          new PointerEvent('pointerup', { bubbles: true, isPrimary: true, pointerId: 1 }),
        );
      });
      await waitFor(() => queueStrip()?.querySelector('li') === second);
      expect(await waitFor(() => requests.find(({ method }) => method === 'PUT'))).toMatchObject({
        body: { promptCommandIds: [fixtureId(4, 2013), fixtureId(4, 2012)] },
      });
    } finally {
      Reflect.deleteProperty(document, 'elementFromPoint');
    }
  });

  it('keeps mutation controls hidden on older runners and off unacknowledged sends', async () => {
    await renderApp({ route: routeOf('composer-queued') });
    await waitFor(queueStrip);
    expect(queueStrip()?.querySelector('button[aria-label^="Edit queued message"]')).toBeNull();
    expect(queueStrip()?.querySelector('button[aria-label^="Move queued message"]')).toBeNull();
    cleanup();
    await renderApp({ route: routeOf('composer-manage-queue') });
    await waitFor(() =>
      queueStrip()?.querySelector<HTMLButtonElement>('button[aria-label^="Edit queued message"]'),
    );
    typeInto(messageBox(), 'Just sent');
    press(messageBox(), 'Enter');
    const sentRow = await waitFor(() =>
      Array.from(queueStrip()?.querySelectorAll('li') ?? []).find((row) =>
        row.textContent.includes('Sending…'),
      ),
    );
    expect(sentRow.querySelector('button:not(:disabled)')).toBeNull();
    expect(sentRow.tabIndex).toBe(-1);
  });

  it('keeps queue replay quiet even when the last replay batch includes a live turn', async () => {
    const { detail, events } = composerSessionBySlug('composer-queued');
    const firstQueued = fixtureId(4, 2012);
    const secondQueued = fixtureId(4, 2013);
    const historicalCancellation = makeEvent(events.length + 1, 'prompt.cancelled', {
      commandId: firstQueued,
      reason: 'user',
    });
    const { streams } = await renderApp({
      route: routeOf('composer-queued'),
      streams: {
        [detail.id]: {
          status: { ...detail, lastSeq: historicalCancellation.seq },
          events: events.slice(0, -2),
        },
      },
    });
    const status = composerStatus();
    expect(status?.textContent).toBe('');

    for (const event of events.slice(-2)) streams[0]!.emit(event);
    await waitFor(() => queueStrip()?.getAttribute('aria-label') === '2 queued messages');
    expect(status?.textContent).toBe('');

    streams[0]!.emit(historicalCancellation);
    streams[0]!.emit(
      makeEvent(historicalCancellation.seq + 1, 'turn.started', {
        turnId: 'live-turn',
        commandId: secondQueued,
      }),
    );
    await waitFor(() => queueStrip() === null);
    expect(status?.textContent).toBe('Queued message started.');
  });

  it('lists the queued prompts in order above the composer, not in the conversation, and cancels one', async () => {
    const { detail, events } = composerSessionBySlug('composer-queued');
    const { requests, streams } = await renderApp({ route: routeOf('composer-queued') });
    await waitFor(() => queueStrip());
    expect(queueStrip()?.getAttribute('aria-label')).toBe('2 queued messages');
    const texts = Array.from(queueStrip()!.querySelectorAll('li')).map((row) =>
      row.textContent.slice(0, 22),
    );
    expect(texts).toEqual(['Ajoute aussi un indice', 'Puis vérifie la trace ']);
    // Each queued text is shown once: in the strip, not as a chat bubble.
    expect(document.body.textContent.split('Ajoute aussi un indice').length).toBe(2);
    expect(hasText('Ajoute un sixième challenge OSINT')).toBe(true);
    expect(messageBox().placeholder).toBe('Next message you send will be queued');

    click(
      named<HTMLButtonElement>(
        'button',
        'Cancel queued message: Ajoute aussi un indice sur la latitude dans le README.',
      )!,
    );
    const queuedId = fixtureId(4, 2012);
    await waitFor(() =>
      requests.find(
        (request) =>
          request.method === 'DELETE' &&
          request.path === `/api/sessions/${detail.id}/prompts/${queuedId}`,
      ),
    );
    expect(queueStrip()?.textContent).toContain('Cancelling…');
    streams[0]!.emit(
      makeEvent(events.length + 1, 'prompt.cancelled', { commandId: queuedId, reason: 'user' }),
    );
    await waitFor(() => queueStrip()?.getAttribute('aria-label') === '1 queued message');
    expect(queueStrip()?.textContent).toContain('Puis vérifie la trace GPX jointe');
    expect(composerStatus()?.textContent).toBe('Queued message cancelled.');
  });

  it('keeps a cancelled prompt out of the conversation (review: cancelled prompt)', async () => {
    const { events } = composerSessionBySlug('composer-queued');
    const { streams } = await renderApp({ route: routeOf('composer-queued') });
    await waitFor(() => queueStrip());
    streams[0]!.emit(
      makeEvent(events.length + 1, 'prompt.cancelled', {
        commandId: fixtureId(4, 2012),
        reason: 'user',
      }),
    );
    await waitFor(() => queueStrip()?.getAttribute('aria-label') === '1 queued message');
    expect(hasText('Ajoute aussi un indice sur la latitude')).toBe(false);
  });

  it('offers cancel only once the runner queued the prompt (review: cancel before echo)', async () => {
    const { detail, events } = composerSessionBySlug('composer-queued');
    const { requests, streams } = await renderApp({ route: routeOf('composer-queued') });
    await waitFor(() => queueStrip());
    const status = composerStatus();
    typeInto(messageBox(), 'Ajoute un test pour le checker.');
    press(messageBox(), 'Enter');
    await waitFor(() => queueStrip()?.getAttribute('aria-label') === '3 queued messages');
    const row = () => queueStrip()!.querySelectorAll('li')[2]!;
    const cancel = () => row().querySelector<HTMLButtonElement>('button')!;
    expect(row().textContent).toContain('Sending…');
    expect(row().textContent).not.toContain('Queued');
    expect(cancel().disabled).toBe(true);
    expect(cancel().title).toBe('It can be cancelled once the agent has queued it');

    streams[0]!.emit(
      makeEvent(events.length + 1, 'user.message', {
        commandId: fixtureId(4, 99),
        text: 'Ajoute un test pour le checker.',
      }),
    );
    await waitFor(() => !cancel().disabled);
    expect(row().textContent).toContain('Queued');
    expect(row().textContent).not.toContain('Sending…');
    expect(status?.textContent).toBe('Message queued.');
    click(cancel());
    await waitFor(() =>
      requests.find(
        (request) =>
          request.method === 'DELETE' &&
          request.path === `/api/sessions/${detail.id}/prompts/${fixtureId(4, 99)}`,
      ),
    );
    expect(status?.textContent).toBe('Cancelling queued message…');
    expect(composerStatus()).toBe(status);
  });

  it('bounds the queue so the composer stays reachable (review: queue height)', async () => {
    await renderApp({ route: routeOf('composer-queued') });
    await waitFor(() => queueStrip());
    // jsdom has no layout: check the list is the strip's own scroll container, capped by the viewport.
    const list = queueStrip()!.querySelector('ol')!;
    expect(list.className).toContain('overflow-y-auto');
    expect(list.className).toMatch(/max-h-\[\d+dvh\]/);
  });

  it('keeps a prompt queued behind a turn waiting for a permission, across a reload', async () => {
    const fixture = workerBySlug('toy-debug-port');
    const id = fixture.summary.id;
    const first = await renderApp({ route: `/sessions/${id}` });
    await waitFor(() => hasText('Ouvrir /dev/ttyUSB0'));
    typeInto(messageBox(), 'Note aussi le débit en bauds.');
    press(messageBox(), 'Enter');
    await waitFor(() => queueStrip()?.getAttribute('aria-label') === '1 queued message');
    const echoed = makeEvent(fixture.events.length + 1, 'user.message', {
      commandId: fixtureId(4, 99),
      text: 'Note aussi le débit en bauds.',
    });
    first.streams[0]!.emit(echoed);
    await settle();
    // Echoed but not started: still queued, not in the conversation.
    expect(queueStrip()?.textContent).toContain('Queued');
    expect(document.body.textContent.split('Note aussi le débit').length).toBe(2);

    // Reload: the queue comes back from the events alone.
    cleanup();
    const streams = sessionStreams();
    streams[id] = { ...streams[id]!, events: [...streams[id]!.events, echoed] };
    const second = await renderApp({ route: `/sessions/${id}`, streams });
    await waitFor(() => queueStrip()?.getAttribute('aria-label') === '1 queued message');
    expect(queueStrip()?.textContent).toContain('Queued');
    expect(hasText('Waiting for your answer')).toBe(true);
    expect(document.body.textContent.split('Note aussi le débit').length).toBe(2);

    // The permission is answered, the turn ends, the queued prompt runs.
    const next = echoed.seq + 1;
    for (const event of [
      makeEvent(next, 'permission.resolved', {
        turnId: 'turn-1',
        requestId: 'perm-1',
        decision: 'allow',
        optionId: 'allow',
        source: 'user',
      }),
      makeEvent(next + 1, 'turn.completed', { turnId: 'turn-1', stopReason: 'end_turn' }),
      makeEvent(next + 2, 'turn.started', { turnId: 'turn-2', commandId: fixtureId(4, 99) }),
    ]) {
      second.streams[0]!.emit(event);
    }
    await waitFor(() => queueStrip() === null);
    expect(hasText('Note aussi le débit en bauds.')).toBe(true);
  });

  it('keeps prompts dropped by a crash out of the conversation (review: crash)', async () => {
    const { events } = composerSessionBySlug('composer-queued');
    const { streams } = await renderApp({ route: routeOf('composer-queued') });
    await waitFor(() => queueStrip());
    streams[0]!.emit(
      makeEvent(events.length + 1, 'session.crashed', {
        reason: 'container_exited',
        exitCode: 137,
        oomKilled: false,
        message: 'Le conteneur s’est arrêté.',
      }),
    );
    await waitFor(() => queueStrip() === null);
    expect(hasText('Ajoute aussi un indice sur la latitude')).toBe(false);
    expect(hasText('Puis vérifie la trace GPX jointe')).toBe(false);
    expect(hasText('Ajoute un sixième challenge OSINT')).toBe(true);
  });

  it('sends approval changes one after the other, in the order chosen (review: config order)', async () => {
    const { detail, events } = composerSessionBySlug('composer-codex');
    const holds: (() => void)[] = [];
    const { requests, streams } = await renderApp({
      route: routeOf('composer-codex'),
      respond: (request) =>
        request.pathname.endsWith('/config')
          ? new Promise<undefined>((resolve) => {
              holds.push(() => {
                resolve(undefined);
              });
            })
          : undefined,
    });
    const choose = async (label: string) => {
      click(document.querySelector<HTMLButtonElement>('button[aria-label^="Approval mode: "]')!);
      click(
        await waitFor(() =>
          Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(
            (item) =>
              item.textContent.startsWith(label) &&
              !(label === 'Auto' && item.textContent.startsWith('Auto-')),
          ),
        ),
      );
    };
    await waitFor(() => named('button', 'Approval mode: Auto'));
    await choose('Never ask');
    await choose('Ask me');
    const config = `/api/sessions/${detail.id}/config`;
    await settle();
    // The second waits until the first is accepted, so the server queues them in this order.
    expect(requests.filter((request) => request.path === config).map((r) => r.body)).toEqual([
      { approvalMode: 'auto_approve' },
    ]);
    expect(named('button', 'Approval mode: Ask me, applying')).not.toBeNull();
    holds[0]!();
    await waitFor(() => requests.filter((request) => request.path === config).length === 2);
    expect(requests.filter((request) => request.path === config).map((r) => r.body)).toEqual([
      { approvalMode: 'auto_approve' },
      { approvalMode: 'approve_for_me' },
    ]);
    holds[1]!();
    streams[0]!.emit(
      makeEvent(events.length + 1, 'session.configured', {
        commandId: fixtureId(4, 97),
        model: 'gpt-6.2-sol',
        effort: 'low',
        approvalMode: 'approve_for_me',
      }),
    );
    await waitFor(() => named('button', 'Approval mode: Ask me'));
  });

  it('says a prompt already started only when its turn did start', async () => {
    const { events } = composerSessionBySlug('composer-queued');
    let answer: (() => void) | undefined;
    const { streams } = await renderApp({
      route: routeOf('composer-queued'),
      respond: (request) =>
        request.method === 'DELETE'
          ? new Promise((resolve) => {
              answer = () => {
                resolve(conflict('Prompt is not queued'));
              };
            })
          : undefined,
    });
    await waitFor(() => queueStrip());
    click(queueStrip()!.querySelector<HTMLButtonElement>('button')!);
    await waitFor(() => answer);
    // Its turn starts while the cancel is on its way; the server then refuses.
    streams[0]!.emit(
      makeEvent(events.length + 1, 'turn.started', {
        turnId: 'turn-2',
        commandId: fixtureId(4, 2012),
      }),
    );
    await waitFor(() => queueStrip()?.getAttribute('aria-label') === '1 queued message');
    answer!();
    await waitFor(() => alertText() !== '');
    expect(alertText()).toBe('That message has already started, it can no longer be cancelled.');
  });

  it("gives the server's reason when a cancel is refused for another cause (review: 409 reason)", async () => {
    await renderApp({
      route: routeOf('composer-queued'),
      respond: (request) =>
        request.method === 'DELETE'
          ? conflict('The runner does not support this feature')
          : undefined,
    });
    await waitFor(() => queueStrip());
    click(queueStrip()!.querySelector<HTMLButtonElement>('button')!);
    await waitFor(() => alertText() !== '');
    expect(alertText()).toBe(
      'The message could not be cancelled: The runner does not support this feature',
    );
    // Still queued, and it can be tried again.
    expect(queueStrip()?.getAttribute('aria-label')).toBe('2 queued messages');
    expect(queueStrip()!.querySelector<HTMLButtonElement>('button')!.disabled).toBe(false);
  });

  it('stops the running turn with the stop button', async () => {
    const { detail } = composerSessionBySlug('composer-queued');
    const { requests } = await renderApp({ route: routeOf('composer-queued') });
    await waitFor(() => named('button', 'Stop'));
    expect(
      named('img', 'Agent working') ?? document.querySelector('[aria-label="Agent working"]'),
    ).not.toBeNull();
    click(named<HTMLButtonElement>('button', 'Stop')!);
    await waitFor(() =>
      requests.find((request) => request.path === `/api/sessions/${detail.id}/cancel`),
    );
  });

  it("shows a new session's options as chosen while its sandbox starts", async () => {
    // Just created: one event, no runner, no model report. What the form
    // chose is on the session from the first second.
    const { detail, events } = composerSessionBySlug('composer-queued');
    const agentOptions = { fastMode: true, ultracode: true, autoCompactWindow: '1m' as const };
    const created = parseSessionEvent({
      ...events[0],
      payload: { ...events[0]!.payload, model: null, effort: 'high', agentOptions },
    });
    const starting = SessionDetailSchema.parse({
      ...detail,
      status: 'provisioning',
      model: null,
      effort: 'high',
      agentOptions,
      lastSeq: 1,
      sandbox: { ...detail.sandbox!, status: 'starting', runnerConnected: false },
    });
    await renderApp({
      route: routeOf('composer-queued'),
      streams: { [detail.id]: { status: starting, events: [created] } },
      respond: ({ method, pathname }) =>
        method === 'GET' && pathname === `/api/sessions/${detail.id}`
          ? json(200, starting)
          : undefined,
    });
    const pill = () => document.querySelector<HTMLButtonElement>('button[aria-label^="Model: "]')!;
    await waitFor(() => pill());
    // The default model is named from the account's catalog, as in the form;
    // nothing goes back to a default while no runner has reported yet.
    expect(pill().getAttribute('aria-label')).toBe(
      'Model: Claude Code, Opus 5.5, effort High, fast mode, Ultracode, auto-compact 1M',
    );
    // Settings change once the agent runs: until then the pill only shows them.
    expect(pill().disabled).toBe(true);
  });

  it('changes the model and the approval mode through the configure route, shown at once', async () => {
    const { detail, events } = composerSessionBySlug('composer-queued');
    const { requests, streams } = await renderApp({ route: routeOf('composer-queued') });
    const pill = () => document.querySelector<HTMLButtonElement>('button[aria-label^="Model: "]')!;
    await waitFor(() => pill());
    expect(pill().getAttribute('aria-label')).toBe(
      'Model: Claude Code, Opus 5.5, effort Xhigh, fast mode, auto-compact 500k',
    );

    click(pill());
    click(
      await waitFor(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
          (row) => row.textContent.trim() === 'Sonnet 5.5',
        ),
      ),
    );
    const config = `/api/sessions/${detail.id}/config`;
    await waitFor(() => requests.find((request) => request.path === config));
    // The session reported that Sonnet stops at High and takes no option:
    // the effort goes back to default and the options are turned off.
    expect(requests.find((request) => request.path === config)?.body).toEqual({
      model: 'sonnet-5.5',
      effort: null,
      agentOptions: { fastMode: false, autoCompactWindow: null },
    });
    expect(pill().getAttribute('aria-label')).toBe('Model: Claude Code, Sonnet 5.5, applying');

    click(named<HTMLButtonElement>('button', 'Approval mode: Auto')!);
    click(
      await waitFor(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find((item) =>
          item.textContent.startsWith('Ask me'),
        ),
      ),
    );
    await waitFor(() => requests.filter((request) => request.path === config).length === 2);
    expect(requests.filter((request) => request.path === config)[1]?.body).toEqual({
      approvalMode: 'approve_for_me',
    });
    expect(named('button', 'Approval mode: Ask me, applying')).not.toBeNull();

    // The runner applies both (the mock gives every configure command the same id).
    streams[0]!.emit(
      makeEvent(events.length + 1, 'session.configured', {
        commandId: fixtureId(4, 97),
        model: 'sonnet-5.5',
        effort: null,
        approvalMode: 'approve_for_me',
      }),
    );
    await settle();
    expect(pill().getAttribute('aria-label')).toBe('Model: Claude Code, Sonnet 5.5');
    expect(named('button', 'Approval mode: Ask me')).not.toBeNull();
  });

  it('holds new prompts until the runner applied a settings change (review: approval race)', async () => {
    const { detail, events } = composerSessionBySlug('composer-codex');
    let release = (): void => undefined;
    const held = new Promise<undefined>((resolve) => {
      release = () => {
        resolve(undefined);
      };
    });
    const { requests, streams } = await renderApp({
      route: routeOf('composer-codex'),
      respond: (request) => (request.pathname.endsWith('/config') ? held : undefined),
    });
    await waitFor(() => named('button', 'Approval mode: Auto'));
    click(named<HTMLButtonElement>('button', 'Approval mode: Auto')!);
    click(
      await waitFor(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find((item) =>
          item.textContent.startsWith('Ask me'),
        ),
      ),
    );
    // The stricter mode shows at once, marked as being applied.
    const approval = await waitFor(() =>
      named<HTMLButtonElement>('button', 'Approval mode: Ask me, applying'),
    );
    expect(approval.getAttribute('aria-busy')).toBe('true');

    typeInto(messageBox(), 'Lance le checker.');
    const send = named<HTMLButtonElement>('button', 'Send')!;
    expect(send.disabled).toBe(true);
    expect(send.title).toBe('Waiting for the agent to apply the new settings');
    press(messageBox(), 'Enter');
    // Accepted by the server is not enough: the runner has not applied it yet.
    release();
    await settle();
    expect(send.disabled).toBe(true);
    const prompts = `/api/sessions/${detail.id}/prompts`;
    expect(requests.some((request) => request.path === prompts)).toBe(false);

    streams[0]!.emit(
      makeEvent(events.length + 1, 'session.configured', {
        commandId: fixtureId(4, 97),
        model: 'gpt-6.2-sol',
        effort: 'low',
        approvalMode: 'approve_for_me',
      }),
    );
    await waitFor(() => !send.disabled);
    expect(named('button', 'Approval mode: Ask me')).not.toBeNull();
    click(send);
    await waitFor(() => requests.find((request) => request.path === prompts));
  });

  it('lets prompts go again when the settings change fails', async () => {
    await renderApp({
      route: routeOf('composer-codex'),
      respond: (request) =>
        request.pathname.endsWith('/config')
          ? {
              status: 409,
              contentType: 'application/json',
              body: JSON.stringify({
                statusCode: 409,
                error: 'Conflict',
                message: 'The session has ended',
              }),
            }
          : undefined,
    });
    await waitFor(() => named('button', 'Approval mode: Auto'));
    typeInto(messageBox(), 'Lance le checker.');
    click(named<HTMLButtonElement>('button', 'Approval mode: Auto')!);
    click(
      await waitFor(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find((item) =>
          item.textContent.startsWith('Ask me'),
        ),
      ),
    );
    await waitFor(() => alertText().includes('The session has ended'));
    expect(named('button', 'Approval mode: Auto')).not.toBeNull();
    expect(named<HTMLButtonElement>('button', 'Send')?.disabled).toBe(false);
  });

  it('reports a failed change even when another one was queued behind it (review: lost error)', async () => {
    const { events } = composerSessionBySlug('composer-codex');
    let failFirst = (): void => undefined;
    let calls = 0;
    const { requests, streams } = await renderApp({
      route: routeOf('composer-codex'),
      respond: (request) => {
        if (!request.pathname.endsWith('/config')) return undefined;
        calls += 1;
        if (calls > 1) return undefined;
        return new Promise((resolve) => {
          failFirst = () => {
            resolve({
              status: 503,
              contentType: 'application/json',
              body: JSON.stringify({
                statusCode: 503,
                error: 'Service Unavailable',
                message: 'The runner is not connected',
              }),
            });
          };
        });
      },
    });
    await waitFor(() => named('button', 'Approval mode: Auto'));
    click(named<HTMLButtonElement>('button', 'Approval mode: Auto')!);
    click(
      await waitFor(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find((item) =>
          item.textContent.startsWith('Ask me'),
        ),
      ),
    );
    click(document.querySelector<HTMLButtonElement>('button[aria-label^="Model: "]')!);
    click(
      await waitFor(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
          (row) => row.textContent.trim() === 'GPT-6.1 Terra',
        ),
      ),
    );
    failFirst();
    await waitFor(
      () => requests.filter((request) => request.path.endsWith('/config')).length === 2,
    );
    await settle();
    expect(alertText()).toBe('The setting was not changed: The runner is not connected');
    // The stricter mode was not applied: the trigger says so.
    expect(named('button', 'Approval mode: Auto')).not.toBeNull();

    // The model change applies; the failure stays reported until dismissed.
    streams[0]!.emit(
      makeEvent(events.length + 1, 'session.configured', {
        commandId: fixtureId(4, 97),
        model: 'gpt-6.1-terra',
        effort: 'low',
        approvalMode: 'auto',
      }),
    );
    await settle();
    expect(alertText()).toBe('The setting was not changed: The runner is not connected');

    // Choosing the stricter mode again, accepted this time, clears the notice.
    click(named<HTMLButtonElement>('button', 'Approval mode: Auto')!);
    click(
      await waitFor(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find((item) =>
          item.textContent.startsWith('Ask me'),
        ),
      ),
    );
    await waitFor(() => alertText() === '');
    expect(requests.filter((request) => request.path.endsWith('/config')).at(-1)?.body).toEqual({
      approvalMode: 'approve_for_me',
    });
  });

  it('puts the setting back and says so when the change is refused', async () => {
    await renderApp({
      route: routeOf('composer-queued'),
      respond: (request) =>
        request.pathname.endsWith('/config')
          ? {
              status: 503,
              contentType: 'application/json',
              body: JSON.stringify({
                statusCode: 503,
                error: 'Service Unavailable',
                message: 'The runner is not connected',
              }),
            }
          : undefined,
    });
    await waitFor(() => named('button', 'Approval mode: Auto'));
    click(named<HTMLButtonElement>('button', 'Approval mode: Auto')!);
    click(
      await waitFor(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find((item) =>
          item.textContent.startsWith('Never ask'),
        ),
      ),
    );
    await waitFor(() => alertText().includes('not connected'));
    expect(alertText()).toBe('The setting was not changed: The runner is not connected');
    expect(named('button', 'Approval mode: Auto')).not.toBeNull();
  });
});
