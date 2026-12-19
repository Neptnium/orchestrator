// @vitest-environment jsdom
import type { SessionDetail, SessionEvent } from '@app/protocol';
import { onlineManager } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasText, named, renderApp, settle, typeInto, waitFor } from '../../../test/app';
import { cleanup, click, press } from '../../../test/dom';
import { makeEvent } from '../../../test/fixtures';
import {
  fixtureId,
  sessionDetail,
  sessionEvents,
  workerBySlug,
  type MockRequest,
  type MockResponse,
  type SessionStreamFixture,
} from '../../../test/fixtures/v2';
import { error } from '../../../test/fixtures/v2/responses';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  onlineManager.setOnline(true);
});

/**
 * Route of a fixture session.
 *
 * @param slug - Fixture slug.
 * @returns The path.
 */
function routeOf(slug: string): string {
  return `/sessions/${workerBySlug(slug).summary.id}`;
}

/**
 * A JSON answer for `respond` overrides.
 *
 * @param status - HTTP status.
 * @param value - Body.
 * @returns The answer.
 */
function json(status: number, value: unknown): MockResponse {
  return { status, contentType: 'application/json', body: JSON.stringify(value) };
}

/**
 * elf-run after its sandbox was OOM-killed: the snapshot, the stream and an
 * API override that answers both (and accepts its deletion).
 *
 * @returns Streams and the `respond` override.
 */
function crashedElfRun(): {
  streams: Record<string, SessionStreamFixture>;
  respond: (request: MockRequest) => MockResponse | undefined;
} {
  const fixture = workerBySlug('elf-run');
  const base = sessionDetail(fixture);
  const detail: SessionDetail = {
    ...base,
    status: 'crashed',
    lastSeq: 11,
    sandbox:
      base.sandbox === null ? null : { ...base.sandbox, status: 'crashed', runnerConnected: false },
  };
  const events: SessionEvent[] = [
    ...sessionEvents(fixture),
    makeEvent(11, 'session.crashed', {
      reason: 'oom_killed',
      exitCode: 137,
      oomKilled: true,
      message: 'The checker used 2 GiB.',
    }),
  ];
  const path = `/api/sessions/${detail.id}`;
  return {
    streams: { [detail.id]: { status: detail, events } },
    respond: (request) => {
      if (request.pathname !== path) return undefined;
      if (request.method === 'GET') return json(200, detail);
      if (request.method === 'DELETE') return { status: 204, contentType: 'text/plain', body: '' };
      return undefined;
    },
  };
}

/**
 * The composer's message box.
 *
 * @returns The textarea.
 */
function messageBox(): HTMLTextAreaElement {
  const box = document.querySelector<HTMLTextAreaElement>('form textarea');
  if (box === null) throw new Error('No composer');
  return box;
}

/**
 * A button of the side panel, by its text.
 *
 * @param panel - The side panel.
 * @param text - Button text.
 * @returns The button.
 */
function panelButton(panel: Element, text: string): HTMLButtonElement {
  const found = Array.from(panel.querySelectorAll('button')).find(
    (button) => button.textContent === text,
  );
  if (found === undefined) throw new Error(`No panel button "${text}"`);
  return found;
}

describe('session page', () => {
  it('fits a phone session to the visual viewport and keeps the draft across resizing', async () => {
    const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
    vi.stubGlobal('visualViewport', viewport);
    vi.stubGlobal('innerHeight', 844);
    const { resize } = await renderApp({ route: routeOf('elf-run'), mobile: true });
    const box = messageBox();
    const layout = box.closest('main')!.parentElement!;
    const height = () => layout.style.getPropertyValue('--session-viewport-height');
    const top = () => layout.style.getPropertyValue('--session-viewport-top');
    typeInto(box, 'Draft in progress');
    expect(height()).toBe('');

    viewport.height = 505;
    viewport.dispatchEvent(new Event('resize'));
    expect(height()).toBe('505px');
    viewport.offsetTop = 42;
    viewport.dispatchEvent(new Event('scroll'));
    expect(top()).toBe('42px');

    viewport.scale = 2;
    viewport.dispatchEvent(new Event('resize'));
    expect(height()).toBe('');
    expect(top()).toBe('');

    Object.assign(viewport, { height: 844, offsetTop: 0, scale: 1 });
    viewport.dispatchEvent(new Event('resize'));
    expect(height()).toBe('');
    viewport.height = 505;
    viewport.dispatchEvent(new Event('resize'));
    expect(height()).toBe('505px');

    resize(1440);
    expect(height()).toBe('');
    viewport.dispatchEvent(new Event('resize'));
    expect(height()).toBe('');
    expect(messageBox()).toBe(box);
    expect(box.value).toBe('Draft in progress');
  });

  it('shows the live conversation as V2 chat blocks and expands a tool call', async () => {
    await renderApp({ route: routeOf('elf-run') });
    await waitFor(() => hasText('Le checker valide le flag.'));
    // The display title (title, else name), not the session name (the branch slug).
    const elfRun = workerBySlug('elf-run');
    expect(elfRun.summary.name).not.toBe(elfRun.title);
    expect(hasText(elfRun.title, document.querySelector('header')!)).toBe(true);
    expect(document.querySelector('main h1')?.textContent).toBe(elfRun.title);
    expect(document.title.startsWith(elfRun.title)).toBe(true);
    expect(hasText("Crée le challenge OSINT easy « footing de l'elfe »")).toBe(true);
    expect(hasText('Workspace ready')).toBe(true);

    const line = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
    ).find((button) => button.textContent.includes('pnpm --filter elf-run test'));
    expect(line?.getAttribute('aria-expanded')).toBe('false');
    const details = document.getElementById(line!.getAttribute('aria-controls')!)!;
    expect(details.hidden).toBe(true);
    click(line!);
    expect(line?.getAttribute('aria-expanded')).toBe('true');
    expect(details.hidden).toBe(false);
    expect(details.textContent).toContain('✓ flag accepted by checker (412 ms)');

    // The running turn's last message is still streaming: the indicator says it is writing.
    const thinking = Array.from(document.querySelectorAll('[role="status"]')).find((element) =>
      element.textContent.includes('Writing'),
    );
    expect(thinking).toBeDefined();
  });

  it('renders inline code as chips and sums up a finished turn', async () => {
    await renderApp({ route: routeOf('star-trails') });
    const chip = await waitFor(() =>
      Array.from(document.querySelectorAll('p .mono')).find(
        (element) => element.textContent === 'solve.py',
      ),
    );
    expect(chip.closest('p')?.textContent).toBe(
      'Je relis solve.py et je lance le checker sur la photo de référence.',
    );
    expect(hasText('Worked for 51s · 18,420 in · 1,310 out tokens')).toBe(true);
    expect(hasText('Thinking')).toBe(false);
    expect(messageBox().placeholder).toBe('Message the agent');
  });

  it('answers a permission request', async () => {
    const id = workerBySlug('toy-debug-port').summary.id;
    const { requests } = await renderApp({ route: routeOf('toy-debug-port') });
    await waitFor(() => hasText('Ouvrir /dev/ttyUSB0 à 115200 bauds'));
    expect(hasText('Waiting for your answer')).toBe(true);
    click(named<HTMLButtonElement>('button', 'Allow')!);
    await waitFor(() =>
      requests.find((request) => request.path === `/api/sessions/${id}/permissions/perm-1`),
    );
    expect(requests.at(-1)?.body).toEqual({ decision: 'allow' });
    await waitFor(() => hasText('Allowing…'));
    expect(named<HTMLButtonElement>('button', 'Deny')?.disabled).toBe(true);
  });

  it('sends a prompt with Enter and lists it above the composer until the agent echoes it', async () => {
    const id = workerBySlug('star-trails').summary.id;
    const { requests, streams } = await renderApp({ route: routeOf('star-trails') });
    await waitFor(() => hasText('Worked for'));
    expect(named<HTMLButtonElement>('button', 'Send')?.disabled).toBe(true);
    typeInto(messageBox(), 'Ajoute un indice pour la latitude.');
    expect(named<HTMLButtonElement>('button', 'Send')?.disabled).toBe(false);
    press(messageBox(), 'Enter');
    await waitFor(() => document.querySelector('section[aria-label="1 queued message"]'));
    expect(
      requests.find((request) => request.path === `/api/sessions/${id}/prompts`)?.body,
    ).toEqual({ text: 'Ajoute un indice pour la latitude.' });
    expect(messageBox().value).toBe('');

    // The mock accepts every prompt as command fixtureId(4, 99); the runner echoes it.
    streams[0]!.emit(
      makeEvent(14, 'user.message', {
        commandId: fixtureId(4, 99),
        text: 'Ajoute un indice pour la latitude.',
      }),
    );
    // Echoed, it is in the runner's queue until its turn starts.
    await waitFor(() => document.querySelector('section[aria-label="1 queued message"]'));
    streams[0]!.emit(
      makeEvent(15, 'turn.started', { turnId: 'turn-2', commandId: fixtureId(4, 99) }),
    );
    await waitFor(() => document.querySelector('section[aria-label$="queued message"]') === null);
    expect(hasText('Ajoute un indice pour la latitude.')).toBe(true);
  });

  it('stops the running turn from the composer, and queues a message instead when there is text', async () => {
    const id = workerBySlug('elf-run').summary.id;
    const { requests } = await renderApp({ route: routeOf('elf-run') });
    await waitFor(() => hasText('Le checker valide le flag.'));
    expect(messageBox().placeholder).toBe('Next message you send will be queued');
    click(named<HTMLButtonElement>('button', 'Stop')!);
    await waitFor(() => requests.find((request) => request.path === `/api/sessions/${id}/cancel`));
    typeInto(messageBox(), 'Pense au README.');
    expect(named('button', 'Stop')).toBeNull();
    expect(named<HTMLButtonElement>('button', 'Queue message')?.disabled).toBe(false);
  });

  it('follows live events from the stream', async () => {
    const { streams } = await renderApp({ route: routeOf('elf-run') });
    await waitFor(() => hasText('Le checker valide le flag.'));
    streams[0]!.emit(
      makeEvent(11, 'assistant.delta', {
        turnId: 'turn-1',
        messageId: 'msg-2',
        text: ' Je relis maintenant `README.md`.',
      }),
    );
    await waitFor(() =>
      Array.from(document.querySelectorAll('p .mono')).some(
        (element) => element.textContent === 'README.md',
      ),
    );
  });

  it('settles on its error page for a session the server does not know', async () => {
    // A session just created elsewhere, or deleted: 404, and no stream.
    const unknown = fixtureId(2, 999);
    const { requests } = await renderApp({ route: `/sessions/${unknown}` });
    await waitFor(() => hasText('This session could not be loaded'));
    for (let round = 0; round < 5; round += 1) await settle();
    expect(hasText('This session could not be loaded')).toBe(true);
    // Read once (and again when the stream gives up), not in a loop of remounts.
    const reads = requests.filter(
      (request) => request.method === 'GET' && request.path === `/api/sessions/${unknown}`,
    );
    expect(reads.length).toBeLessThanOrEqual(2);
  });

  it('shows how the session ended, disables the composer and lets you delete it', async () => {
    const crashed = crashedElfRun();
    localStorage.setItem('shell.sidePanelOpen', 'true');
    const { router, requests, streams } = await renderApp({
      route: routeOf('elf-run'),
      ...crashed,
    });
    await waitFor(() =>
      hasText('Crashed: the sandbox ran out of memory (exit code 137, OOM killed).'),
    );
    expect(hasText('The checker used 2 GiB.')).toBe(true);
    expect(messageBox().disabled).toBe(true);
    expect(messageBox().placeholder).toBe('This session has ended.');
    expect(streams[0]?.closed()).toBe(true);

    const panel = document.querySelector('aside')!;
    expect(hasText('Crashed', panel)).toBe(true);
    expect(named<HTMLButtonElement>('button', 'Stop')?.disabled).toBe(true);
    const deleteButton = Array.from(panel.querySelectorAll('button')).find(
      (button) => button.textContent === 'Delete',
    )!;
    expect(deleteButton.disabled).toBe(false);
    click(deleteButton);
    const dialog = await waitFor(() => document.querySelector('[role="dialog"]'));
    expect(dialog.textContent).toContain('Delete this session?');
    expect(document.activeElement?.textContent).toBe('Cancel');
    click(named<HTMLButtonElement>('button', 'Delete session')!);
    await waitFor(() => router.state.location.pathname === '/');
    expect(
      requests.some(
        (request) =>
          request.method === 'DELETE' && request.path.endsWith(workerBySlug('elf-run').summary.id),
      ),
    ).toBe(true);
  });

  it('stops a session after confirmation, from the Info panel', async () => {
    const id = workerBySlug('elf-run').summary.id;
    const { requests } = await renderApp({ route: routeOf('elf-run') });
    // The panel starts closed below 1200px; the Info switch opens it.
    click(named<HTMLButtonElement>('button', 'Info')!);
    const panel = await waitFor(() => document.querySelector('aside'));
    expect(hasText('Running', panel)).toBe(true);
    expect(hasText('runner connected', panel)).toBe(true);
    expect(hasText('https://git.example.com/you/cctf-2.git', panel)).toBe(true);
    const deleteButton = Array.from(panel.querySelectorAll('button')).find(
      (button) => button.textContent === 'Delete',
    );
    expect(deleteButton?.disabled).toBe(true);

    const stop = Array.from(panel.querySelectorAll('button')).find(
      (button) => button.textContent === 'Stop',
    )!;
    click(stop);
    await waitFor(() => document.querySelector('[role="dialog"]'));
    click(named<HTMLButtonElement>('button', 'Stop session')!);
    await waitFor(() => requests.find((request) => request.path === `/api/sessions/${id}/stop`));
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
    await settle();
    expect(hasText('Stopping', panel)).toBe(true);
  });

  it('reports a lost connection in the Stop confirmation and lets it close', async () => {
    let offline = false;
    await renderApp({
      route: routeOf('elf-run'),
      respond: (request) =>
        offline && request.method === 'POST'
          ? Promise.reject(new TypeError('Failed to fetch'))
          : undefined,
    });
    click(named<HTMLButtonElement>('button', 'Info')!);
    const panel = await waitFor(() => document.querySelector('aside'));
    click(
      Array.from(panel.querySelectorAll('button')).find((button) => button.textContent === 'Stop')!,
    );
    const dialog = await waitFor(() => document.querySelector<HTMLElement>('[role="dialog"]'));
    offline = true;
    onlineManager.setOnline(false);
    click(named<HTMLButtonElement>('button', 'Stop session')!);
    await waitFor(() => hasText('Cannot reach the server. Check your connection.', dialog));
    expect(named<HTMLButtonElement>('button', 'Cancel')?.disabled).toBe(false);
    press(dialog, 'Escape');
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
  });

  it('shows the sandbox peers and keeps their lifecycle separate in the Stop dialog', async () => {
    const fixture = workerBySlug('elf-run');
    const peer = workerBySlug('santa-badge').summary;
    const original = sessionDetail(fixture);
    const detail: SessionDetail = {
      ...original,
      sandboxSharing: {
        limit: 4,
        sessions: [
          { id: original.id, status: 'ready', title: 'This task' },
          { id: peer.id, status: 'running', title: 'Other task in this sandbox' },
        ],
      },
    };
    await renderApp({
      route: routeOf('elf-run'),
      streams: { [detail.id]: { status: detail, events: sessionEvents(fixture) } },
      respond: ({ method, pathname }) =>
        method === 'GET' && pathname === `/api/sessions/${detail.id}`
          ? json(200, detail)
          : undefined,
    });
    click(named<HTMLButtonElement>('button', 'Info')!);
    const panel = await waitFor(() => document.querySelector('aside'));
    const link = await waitFor(() =>
      named<HTMLAnchorElement>('aside a', 'Other task in this sandbox'),
    );
    expect(link.getAttribute('href')).toBe(`/sessions/${peer.id}`);
    expect(hasText('2 / 4 active sessions', panel)).toBe(true);
    click(panelButton(panel, 'Stop'));
    await waitFor(() => hasText('Other sessions can keep using the sandbox.'));
  });

  it('shows a requested stop on Stop, the composer and the task strip before the status does', async () => {
    const fixture = workerBySlug('santa-badge');
    const detail = sessionDetail(fixture);
    const path = `/api/sessions/${detail.id}`;
    // Snapshot and reopened streams (the Info tab follows an ended session) show the last status sent.
    const stream: SessionStreamFixture = { status: detail, events: sessionEvents(fixture) };
    let answer!: (response: MockResponse) => void;
    const { streams } = await renderApp({
      route: routeOf('santa-badge'),
      streams: { [detail.id]: stream },
      respond: ({ method, pathname }) => {
        if (method === 'GET' && pathname === path) return json(200, stream.status);
        if (method !== 'POST' || pathname !== `${path}/stop`) return undefined;
        return new Promise<MockResponse>((resolve) => {
          answer = resolve;
        });
      },
    });
    const showStatus = (status: 'stopping' | 'stopped') => {
      stream.status = { ...detail, status, activity: status };
      act(() => {
        streams[0]?.send('status', stream.status);
      });
    };
    click(named<HTMLButtonElement>('button', 'Info')!);
    const panel = await waitFor(() => document.querySelector('aside'));
    await waitFor(() => named('button', 'Stop task'));
    expect(messageBox().disabled).toBe(false);
    click(panelButton(panel, 'Stop'));
    await waitFor(() => document.querySelector('[role="dialog"]'));
    click(named<HTMLButtonElement>('button', 'Stop session')!);

    // From the click, while the request is on its way.
    await waitFor(() => messageBox().disabled);
    expect(messageBox().placeholder).toBe('The session is stopping…');
    expect(named('button', 'Stop task')).toBeNull();

    // The server answers with the status from before the runner detaches.
    answer(json(202, detail));
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
    await settle();
    const stop = panelButton(panel, 'Stopping…');
    expect(stop.disabled).toBe(true);
    expect(stop.getAttribute('aria-busy')).toBe('true');
    expect(hasText('Stopping the agent, then removing the sandbox.', panel)).toBe(true);
    expect(messageBox().disabled).toBe(true);
    expect(messageBox().placeholder).toBe('The session is stopping…');
    expect(named('button', 'Stop task')).toBeNull();

    showStatus('stopping');
    await settle();
    expect(panelButton(panel, 'Stopping…').disabled).toBe(true);
    expect(messageBox().disabled).toBe(true);
    showStatus('stopped');
    await waitFor(() => panelButton(panel, 'Stop').disabled);
    expect(messageBox().placeholder).toBe('This session has ended.');
  });

  it('restores Stop, the composer and the task strip when the stop request fails', async () => {
    const detail = sessionDetail(workerBySlug('santa-badge'));
    await renderApp({
      route: routeOf('santa-badge'),
      respond: ({ method, pathname }) =>
        method === 'POST' && pathname === `/api/sessions/${detail.id}/stop`
          ? error(503, 'Service Unavailable', 'The server is shutting down')
          : undefined,
    });
    click(named<HTMLButtonElement>('button', 'Info')!);
    const panel = await waitFor(() => document.querySelector('aside'));
    await waitFor(() => named('button', 'Stop task'));
    click(panelButton(panel, 'Stop'));
    const dialog = await waitFor(() => document.querySelector<HTMLElement>('[role="dialog"]'));
    click(named<HTMLButtonElement>('button', 'Stop session')!);

    await waitFor(() => hasText('The server is shutting down', dialog));
    const stop = panelButton(panel, 'Stop');
    expect(stop.disabled).toBe(false);
    expect(stop.hasAttribute('aria-busy')).toBe(false);
    expect(messageBox().disabled).toBe(false);
    expect(named('button', 'Stop task')).not.toBeNull();
  });

  it('links a truncated tool output to its full text', async () => {
    const fixture = workerBySlug('elf-run');
    const events = sessionEvents(fixture).map((event) =>
      event.type === 'tool.result'
        ? { ...event, payload: { ...event.payload, truncated: true, blobKey: 'blob-1' } }
        : event,
    );
    const resultSeq = events.find((event) => event.type === 'tool.result')!.seq;
    await renderApp({
      route: routeOf('elf-run'),
      streams: { [fixture.summary.id]: { status: sessionDetail(fixture), events } },
    });
    // The command block is drawn once the call is opened.
    const line = await waitFor(() =>
      Array.from(document.querySelectorAll('button')).find((button) =>
        button.textContent.includes('pnpm --filter elf-run test'),
      ),
    );
    click(line);
    const link = await waitFor(() => named<HTMLAnchorElement>('a', 'Open the full output'));
    expect(link.getAttribute('href')).toBe(
      `/api/sessions/${fixture.summary.id}/events/${resultSeq}/output`,
    );
    expect(link.target).toBe('_blank');
  });
});
