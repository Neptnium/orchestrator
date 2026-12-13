// @vitest-environment jsdom
import { BROWSER_ERROR_CODES, type BrowserFrameMeta, encodeBrowserFrame } from '@app/protocol';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderApp, typeInto, waitFor } from '../../../../../test/app';
import { button, cleanup, click, focused, press } from '../../../../../test/dom';
import { makeEvent } from '../../../../../test/fixtures';
import {
  BROWSER_STREAM_ID,
  BROWSER_TITLE,
  BROWSER_URL,
  browserFixture,
  browserReady,
  browserViewerError,
  type BrowserScenario,
} from '../../../../../test/fixtures/v2/session/panels/browser/fixtures';
import { fixtureId } from '../../../../../test/fixtures/v2/shared/ids';
import { browserPanelState } from './state';
import { watchBrowser } from './viewer';

const sockets: MockSocket[] = [];
const drawImage = vi.fn();
const clearRect = vi.fn();
const createBitmap = vi.fn();
let hidden = false;
const sessionId = browserFixture().status.id;
const png = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQzFoKAAH4ATnbYrd/AAAAAElFTkSuQmCC',
    'base64',
  ),
);

class MockSocket {
  binaryType = '';
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onclose: (() => void) | null = null;
  readonly close = vi.fn();
  constructor(readonly url: URL) {
    sockets.push(this);
  }
  emit(data: unknown): void {
    this.onmessage?.(new MessageEvent('message', { data }));
  }
  text(data: unknown): void {
    this.emit(JSON.stringify(data));
  }
}

function frame(seq: number, overrides: Partial<BrowserFrameMeta> = {}): ArrayBuffer {
  return new Uint8Array(
    encodeBrowserFrame(
      {
        sessionId,
        streamId: BROWSER_STREAM_ID,
        seq,
        ts: '2026-12-10T23:59:00Z',
        format: 'png',
        size: png.byteLength,
        viewport: { width: 1280, height: 800 },
        url: BROWSER_URL,
        title: BROWSER_TITLE,
        ...overrides,
      },
      png,
    ),
  ).buffer;
}

function bitmap() {
  return { width: 1, height: 1, close: vi.fn() };
}

function visibility(next: boolean): void {
  hidden = !next;
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

function address(): HTMLInputElement {
  return document.querySelector<HTMLInputElement>('input[aria-label="Search or enter a URL"]')!;
}

async function submitAddress(value: string): Promise<void> {
  typeInto(address(), value);
  await act(async () => {
    address().form!.requestSubmit();
    await Promise.resolve();
  });
}

function currentSocket(): MockSocket {
  return sockets.at(-1)!;
}

function ready(id = sessionId): void {
  act(() => {
    currentSocket().text(browserReady(id));
  });
}

async function renderBrowser(scenario: BrowserScenario = 'open', mobile = false) {
  const { status } = browserFixture(scenario);
  const app = await renderApp({ route: `/sessions/${status.id}`, mobile });
  if (mobile) {
    click(button('Show the session panel'));
    click(button('Browser'));
  } else {
    click(button('Browser'));
  }
  await waitFor(() => sockets.length > 0);
  return app;
}

beforeEach(() => {
  hidden = false;
  sockets.length = 0;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  localStorage.clear();
  vi.stubGlobal('WebSocket', MockSocket);
  vi.stubGlobal('createImageBitmap', createBitmap);
  createBitmap.mockReset().mockImplementation(() => Promise.resolve(bitmap()));
  drawImage.mockClear();
  clearRect.mockClear();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage,
    clearRect,
  } as unknown as CanvasRenderingContext2D);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Browser side panel', () => {
  it('only attaches while selected, open and visible, reusing the existing session stream', async () => {
    const app = await renderApp({ route: `/sessions/${sessionId}` });
    expect(sockets).toHaveLength(0);
    click(button('Browser'));
    await waitFor(() => address().value === 'localhost:8080/challenges/speed-trap');
    const socket = currentSocket();
    expect(socket.url.pathname).toBe(`/api/sessions/${sessionId}/browser/stream`);
    expect(socket.binaryType).toBe('arraybuffer');
    expect(address().closest('header')).not.toBeNull();

    visibility(false);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain('Browser viewer paused.');
    visibility(true);
    expect(currentSocket()).not.toBe(socket);

    const afterVisibility = currentSocket();
    click(button('Info'));
    expect(afterVisibility.close).toHaveBeenCalledOnce();
    click(button('Browser'));
    const afterSwitch = currentSocket();
    click(button('Browser'));
    expect(afterSwitch.close).toHaveBeenCalledOnce();
    expect(app.streams).toHaveLength(1);
  });

  it('attaches from the mobile sheet and returns focus when it closes', async () => {
    await renderBrowser('open', true);
    expect(address().closest('[aria-modal="true"]')).not.toBeNull();
    const socket = currentSocket();
    press(address(), 'Escape');
    expect(socket.close).toHaveBeenCalledOnce();
    expect(focused()?.getAttribute('aria-label')).toBe('Show the session panel');
  });

  it('follows browsing events before a picture and clears the indicator at turn end', async () => {
    const app = await renderBrowser();
    await waitFor(() => document.body.textContent.includes('Agent is browsing'));
    expect(document.body.textContent).toContain('Connecting to the browser…');
    const { lastSeq } = browserFixture().status;
    act(() => {
      app.streams[0]!.emit(
        makeEvent(lastSeq + 1, 'turn.completed', {
          turnId: 't-1',
          stopReason: 'end_turn',
        }),
      );
    });
    await waitFor(() => !document.body.textContent.includes('Agent is browsing'));
  });

  it('shows a live frame, then clears the canvas and releases the viewer at session end', async () => {
    const app = await renderBrowser();
    await waitFor(() => address().value !== '');
    ready();
    await act(async () => {
      currentSocket().emit(frame(1));
      await Promise.resolve();
    });
    const canvas = document.querySelector('canvas')!;
    expect(canvas.getAttribute('aria-hidden')).toBe('false');
    expect(drawImage).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain(BROWSER_TITLE);
    const socket = currentSocket();
    act(() => {
      app.streams[0]!.emit(
        makeEvent(browserFixture().status.lastSeq + 1, 'session.stopped', { reason: 'user' }),
      );
    });
    await waitFor(() =>
      document.body.textContent.includes('Session ended. The last frame was not kept.'),
    );
    expect(socket.close).toHaveBeenCalledOnce();
    expect(canvas.width).toBe(0);
    expect(canvas.getAttribute('aria-hidden')).toBe('true');
    expect(address().disabled).toBe(true);
  });

  it('reconnects the browser viewer after the orchestrator sandbox restarts', async () => {
    const fixture = browserFixture();
    const status = { ...fixture.status, role: 'orchestrator' as const };
    const app = await renderApp({
      route: `/sessions/${sessionId}`,
      streams: { [sessionId]: { ...fixture, status } },
    });
    click(button('Browser'));
    await waitFor(() => address().value !== '');
    const socket = currentSocket();
    const stream = app.streams[0]!;
    const stopped = makeEvent(status.lastSeq + 1, 'session.stopped', { reason: 'user' });
    act(() => {
      stream.emit(stopped);
    });
    await waitFor(() => document.body.textContent.includes('Session ended.'));
    expect(socket.close).toHaveBeenCalledOnce();

    const sandboxId = fixtureId(24, 2);
    const restarted = makeEvent(stopped.seq + 1, 'session.restarted', { sandboxId });
    act(() => {
      stream.send('status', {
        ...status,
        status: 'provisioning',
        activity: 'starting',
        sandboxId,
        lastSeq: restarted.seq,
      });
      stream.emit(restarted);
    });
    await waitFor(() => currentSocket() !== socket);
    const replacement = currentSocket();
    ready();
    expect(document.body.textContent).toContain('No browser open yet.');
    expect(app.streams).toHaveLength(1);

    act(() => {
      stream.emit(makeEvent(restarted.seq + 1, 'session.stopped', { reason: 'user' }));
    });
    await waitFor(() => document.body.textContent.includes('Session ended.'));
    expect(replacement.close).toHaveBeenCalledOnce();
  });

  it.each(['open', 'empty'] as const)(
    'follows agent navigation after focusing an untouched address with the browser %s',
    async (scenario) => {
      const app = await renderBrowser(scenario);
      const { lastSeq } = browserFixture(scenario).status;
      const field = address();
      act(() => {
        field.focus();
      });
      expect(field.value).toBe(scenario === 'open' ? BROWSER_URL : '');
      const newUrl = 'http://localhost:8080/scoreboard';
      act(() => {
        if (scenario === 'empty') {
          app.streams[0]!.emit(
            makeEvent(lastSeq + 1, 'browser.opened', { viewport: { width: 1280, height: 800 } }),
          );
        }
        app.streams[0]!.emit(
          makeEvent(lastSeq + 2, 'browser.navigated', {
            url: newUrl,
            title: 'Scoreboard',
            canGoBack: true,
            canGoForward: false,
            source: 'agent',
          }),
        );
      });
      await waitFor(() => field.title === newUrl);
      act(() => {
        field.blur();
      });
      expect(field.value).toBe('localhost:8080/scoreboard');

      act(() => {
        field.focus();
      });
      typeInto(field, 'web:3000/still-editing');
      act(() => {
        app.streams[0]!.emit(
          makeEvent(lastSeq + 3, 'browser.navigated', {
            url: BROWSER_URL,
            title: BROWSER_TITLE,
            canGoBack: true,
            canGoForward: false,
            source: 'agent',
          }),
        );
      });
      await waitFor(() => field.title === BROWSER_URL);
      act(() => {
        field.blur();
      });
      expect(field.value).toBe('web:3000/still-editing');
      act(() => {
        field.focus();
      });
      press(field, 'Escape');
      expect(field.value).toBe(BROWSER_URL);
    },
  );

  it('validates addresses, normalizes local hosts and sends each navigation command during agent browsing', async () => {
    const app = await renderBrowser();
    await waitFor(() => document.body.textContent.includes('Agent is browsing'));
    ready();
    const calls = () =>
      app.requests.filter(({ path }) => path.endsWith('/browser/commands')).map(({ body }) => body);

    for (const invalid of [
      'file:///notes',
      'javascript:alert(1)',
      'http://user:pass@example.com',
      'search words',
    ]) {
      await submitAddress(invalid);
      expect(document.body.textContent).toContain(
        'Only http and https URLs without credentials can be opened',
      );
    }
    expect(calls()).toEqual([]);
    await submitAddress('web:3000/challenges');
    expect(calls()).toEqual([{ op: 'navigate', url: 'http://web:3000/challenges' }]);

    await act(async () => {
      click(button('Back'));
      await Promise.resolve();
    });
    expect(button('Forward').getAttribute('aria-description')).toBe('No next page.');
    click(button('Forward'));
    expect(calls()).toHaveLength(2);
    act(() => {
      app.streams[0]!.emit(
        makeEvent(browserFixture().status.lastSeq + 1, 'browser.navigated', {
          url: BROWSER_URL,
          title: BROWSER_TITLE,
          canGoBack: false,
          canGoForward: true,
          source: 'user',
        }),
      );
    });
    await waitFor(() => button('Forward').getAttribute('aria-disabled') === 'false');
    await act(async () => {
      click(button('Forward'));
      await Promise.resolve();
    });
    await act(async () => {
      click(button('Reload'));
      await Promise.resolve();
    });
    expect(calls()).toEqual([
      { op: 'navigate', url: 'http://web:3000/challenges' },
      { op: 'back' },
      { op: 'forward' },
      { op: 'reload' },
    ]);
  });

  it.each(['empty', 'closed'] as const)(
    'shows the %s state and lets an address open the browser',
    async (scenario) => {
      const app = await renderBrowser(scenario);
      ready(browserFixture(scenario).status.id);
      expect(document.body.textContent).toContain('No browser open yet.');
      expect(document.body.textContent.includes('localhost:8080/challenges/speed-trap')).toBe(
        scenario === 'closed',
      );
      expect(button('Back').getAttribute('aria-description')).toBe('No browser is open.');
      expect(address().disabled).toBe(false);
      await submitAddress('localhost:8080');
      expect(app.requests.at(-1)?.body).toEqual({ op: 'navigate', url: 'http://localhost:8080' });
    },
  );

  it('gracefully disables commands on a server that returns 404', async () => {
    const app = await renderApp({
      route: `/sessions/${sessionId}`,
      mock: { browserCommandError: 'not_configured' },
    });
    click(button('Browser'));
    await waitFor(() => document.body.textContent.includes('Agent is browsing'));
    await submitAddress('localhost:8080');
    expect(app.requests.at(-1)?.method).toBe('POST');
    expect(document.body.textContent).toContain('Browser commands are unavailable on this server.');
    expect(address().disabled).toBe(true);
  });

  it('differentiates runner disconnection from a viewer routed to another server instance', async () => {
    await renderBrowser('disconnected');
    act(() => {
      currentSocket().text(browserViewerError('runner_unavailable'));
    });
    expect(document.body.textContent).toContain('Runner disconnected.');
    expect(address().disabled).toBe(true);
  });

  it.each(BROWSER_ERROR_CODES)('handles the %s viewer error', async (code) => {
    await renderBrowser();
    await waitFor(() => document.body.textContent.includes('Agent is browsing'));
    const closed = currentSocket();
    act(() => {
      closed.text(browserViewerError(code));
    });
    const notices: Partial<Record<typeof code, string>> = {
      too_many_viewers: 'Browser viewer limit reached.',
      runner_unavailable: 'This server instance cannot serve the live browser.',
      session_closed: 'Session ended. The last frame was not kept.',
      unsupported: 'This runner does not support the live browser.',
    };
    expect(document.body.textContent).toContain(
      notices[code] ?? `Browser request failed (${code}).`,
    );
    expect(closed.close).toHaveBeenCalledOnce();
    if (code === 'too_many_viewers') {
      expect(address().disabled).toBe(false);
      click(button('Retry'));
      expect(currentSocket()).not.toBe(closed);
    }
  });
});

describe('browser viewer', () => {
  it('keeps only the latest valid frame during a burst and checks stream identity and sequence', async () => {
    const image = bitmap();
    let finish!: (value: ReturnType<typeof bitmap>) => void;
    createBitmap.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const onState = vi.fn();
    const stop = watchBrowser(sessionId, document.createElement('canvas'), true, onState);
    const socket = currentSocket();
    socket.text(browserReady(sessionId));
    socket.emit(frame(1));
    for (let seq = 2; seq <= 8; seq++) socket.emit(frame(seq, { title: `Picture ${seq}` }));
    socket.emit(frame(4));
    socket.emit(frame(9, { streamId: fixtureId(24, 99) }));
    socket.emit(frame(9, { sessionId: fixtureId(23, 99) }));
    socket.emit(new Uint8Array([0, 0, 0, 0]).buffer);
    expect(createBitmap).toHaveBeenCalledOnce();
    finish(image);
    await vi.waitFor(() => {
      expect(drawImage).toHaveBeenCalledTimes(2);
    });
    expect(onState).toHaveBeenLastCalledWith({
      kind: 'live',
      picture: { title: 'Picture 8', url: BROWSER_URL, viewport: { width: 1280, height: 800 } },
    });
    expect(image.close).toHaveBeenCalledOnce();
    socket.emit(frame(8));
    socket.emit(frame(9, { streamId: fixtureId(24, 99) }));
    socket.emit(frame(9, { sessionId: fixtureId(23, 99) }));
    socket.emit(new Uint8Array([0, 0, 0, 0]).buffer);
    expect(createBitmap).toHaveBeenCalledTimes(2);
    socket.emit(frame(10, { title: 'Scoreboard' }));
    await vi.waitFor(() => {
      expect(drawImage).toHaveBeenCalledTimes(3);
    });
    expect(onState).toHaveBeenLastCalledWith({
      kind: 'live',
      picture: { title: 'Scoreboard', url: BROWSER_URL, viewport: { width: 1280, height: 800 } },
    });
    stop();
  });

  it('paints the replacement stream’s first frame when an older decode settles', async () => {
    const image = bitmap();
    let finish!: (value: ReturnType<typeof bitmap>) => void;
    createBitmap.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const onState = vi.fn();
    const stop = watchBrowser(sessionId, document.createElement('canvas'), true, onState);
    const socket = currentSocket();
    socket.text(browserReady(sessionId));
    socket.emit(frame(1));
    socket.emit(frame(2));
    const streamId = fixtureId(24, 2);
    socket.text({ type: 'ready', sessionId, streamId });
    socket.emit(frame(1, { streamId, title: 'Replacement' }));
    socket.emit(frame(3));
    expect(createBitmap).toHaveBeenCalledOnce();
    finish(image);
    await vi.waitFor(() => {
      expect(drawImage).toHaveBeenCalledOnce();
    });
    expect(image.close).toHaveBeenCalledOnce();
    expect(createBitmap).toHaveBeenCalledTimes(2);
    expect(onState).toHaveBeenLastCalledWith({
      kind: 'live',
      picture: { title: 'Replacement', url: BROWSER_URL, viewport: { width: 1280, height: 800 } },
    });
    stop();
  });

  it('clears the old picture when a new stream is ready and ignores an in-flight decode after disposal', async () => {
    const canvas = document.createElement('canvas');
    const stop = watchBrowser(sessionId, canvas, true, vi.fn());
    const socket = currentSocket();
    socket.text(browserReady(sessionId));
    socket.emit(frame(5));
    await vi.waitFor(() => {
      expect(drawImage).toHaveBeenCalledOnce();
    });
    const streamId = fixtureId(24, 2);
    socket.text({ type: 'ready', sessionId, streamId });
    expect(canvas.width).toBe(0);
    socket.emit(frame(6));
    expect(createBitmap).toHaveBeenCalledOnce();
    const image = bitmap();
    let finish!: (value: ReturnType<typeof bitmap>) => void;
    createBitmap.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    socket.emit(frame(1, { streamId }));
    socket.emit(frame(2, { streamId }));
    stop();
    finish(image);
    await vi.waitFor(() => {
      expect(image.close).toHaveBeenCalledOnce();
    });
    expect(drawImage).toHaveBeenCalledOnce();
  });

  it('revokes an image URL immediately when the fallback decoder is still drawing', async () => {
    const revoke = vi.fn();
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.stubGlobal('createImageBitmap', undefined);
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override createObjectURL = () => 'blob:frame';
        static override revokeObjectURL = revoke;
      },
    );
    vi.stubGlobal(
      'Image',
      class {
        src = '';
        decode = () => finished;
        removeAttribute = vi.fn();
      },
    );

    const stop = watchBrowser(sessionId, document.createElement('canvas'), true, vi.fn());
    currentSocket().text(browserReady(sessionId));
    currentSocket().emit(frame(1));
    expect(revoke).not.toHaveBeenCalled();
    stop();
    expect(revoke).toHaveBeenCalledWith('blob:frame');
    finish();
    await finished;
    expect(drawImage).not.toHaveBeenCalled();
  });

  it('backs off after failed attachments, resets on ready, and cancels retries on disposal', () => {
    vi.useFakeTimers();
    const stop = watchBrowser(sessionId, document.createElement('canvas'), true, vi.fn());
    currentSocket().text(browserViewerError('runner_unavailable'));
    vi.advanceTimersByTime(499);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);
    currentSocket().onclose?.();
    vi.advanceTimersByTime(999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
    currentSocket().text(browserReady(sessionId));
    currentSocket().onclose?.();
    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(4);
    currentSocket().onclose?.();
    stop();
    vi.advanceTimersByTime(20_000);
    expect(sockets).toHaveLength(4);
  });
});

it('folds a replay into navigation and browsing state, preserving the last address on close', () => {
  const open = browserFixture();
  const closed = browserFixture('closed');
  expect(browserPanelState(open.events)).toMatchObject({
    browser: {
      open: true,
      canGoBack: true,
      canGoForward: false,
      agentBrowsing: true,
      url: BROWSER_URL,
    },
    lastUrl: BROWSER_URL,
  });
  const lateNavigation = makeEvent(closed.status.lastSeq + 1, 'browser.navigated', {
    url: 'http://localhost:8080/late',
    title: 'Late event',
    canGoBack: true,
    canGoForward: false,
    source: 'agent',
  });
  expect(browserPanelState([...closed.events, lateNavigation])).toMatchObject({
    browser: { open: false, agentBrowsing: false, url: null },
    lastUrl: BROWSER_URL,
  });
});
