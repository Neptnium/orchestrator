// The browser of a session against a fake DevTools endpoint (test/fake-cdp.ts):
// no browser is needed, so these run everywhere. The same module runs against
// a real Chromium in browser-real.test.ts when one is installed.
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  browserState,
  decodeBrowserFrame,
  MAX_BROWSER_FRAME_BYTES,
  MAX_BROWSER_TITLE_LENGTH,
  MAX_BROWSER_URL_LENGTH,
  type BrowserRequest,
  type BrowserRpcResult,
  type SessionEvent,
} from '@app/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserManager, type SessionBrowserHooks } from '../src/browser/browser-manager.js';
import { CdpConnection } from '../src/browser/cdp.js';
import { FRAME_QUALITIES } from '../src/browser/frames.js';
import type { BrowserLauncher } from '../src/browser/launcher.js';
import type { BrowserEventBody, BrowserTimings } from '../src/browser/session-browser.js';
import { secrets } from '../src/secrets.js';
import { FakeCdpBrowser } from './fake-cdp.js';
import { delay, Harness, testLog, waitFor } from './helpers.js';

// Short, but with margins a busy machine does not eat: a timer that is late
// must not change what a test observes.
const TIMINGS: BrowserTimings = {
  navigatedMinIntervalMs: 300,
  navigatedSettleMs: 20,
  agentIdleMs: 800,
  navigationTimeoutMs: 400,
  coldNavigationTimeoutMs: 850,
  loadTimeoutMs: 300,
};

let fake: FakeCdpBrowser;
let dataDir: string;
let manager: BrowserManager;
let hooks: SessionBrowserHooks;
let sessionId: string;
let events: BrowserEventBody[];
/** When each event was written, same index as `events`. */
let writtenAt: number[];
let frames: Uint8Array[];
const state = { turnId: null as string | null, attached: true, buffered: 0 };

async function start(
  options: { idleCloseMs?: number; noSandbox?: boolean; launcher?: BrowserLauncher } = {},
): Promise<void> {
  manager = new BrowserManager({
    dataDir,
    config: {
      executable: null,
      noSandbox: options.noSandbox ?? false,
      idleCloseMs: options.idleCloseMs ?? 60_000,
    },
    sink: {
      bufferedBytes: () => state.buffered,
      send: (frame) => {
        frames.push(frame);
        return true;
      },
    },
    log: testLog,
    launcher: options.launcher ?? fake.launcher,
    executable: '/fake/chromium',
    timings: TIMINGS,
  });
  await manager.start();
  manager.bind(sessionId, {
    emit: (body) => {
      events.push(body);
      writtenAt.push(performance.now());
      return Promise.resolve(true);
    },
    turnId: () => state.turnId,
    attached: () => state.attached,
  });
  hooks = manager.hooksFor(sessionId);
}

function ask(request: BrowserRequest): Promise<BrowserRpcResult> {
  return manager.handle({ type: 'browser.request', requestId: randomUUID(), sessionId, request });
}

/** Runs a browser tool request directly; browser-cli tests the shared socket. */
function agent(command: string, ...args: string[]) {
  return manager.handleTool(sessionId, { command, args });
}

const types = (): string[] => events.map((event) => event.type);
const ofType = <T extends BrowserEventBody['type']>(type: T) =>
  events.filter((event): event is Extract<BrowserEventBody, { type: T }> => event.type === type);
const lastNavigated = () => ofType('browser.navigated').at(-1)?.payload;
const metas = () => frames.map((frame) => decodeBrowserFrame(frame).meta);

/** The protocol's fold of what was written, to check the log stays coherent. */
function folded() {
  return browserState(
    events.map((event, index): SessionEvent => ({ ...event, seq: index + 1, ts: '' })),
  );
}

beforeEach(async () => {
  fake = await FakeCdpBrowser.start();
  dataDir = await mkdtemp(join(tmpdir(), 'orch-browser-test-'));
  sessionId = randomUUID();
  events = [];
  writtenAt = [];
  frames = [];
  Object.assign(state, { turnId: null, attached: true, buffered: 0 });
  await start();
});

afterEach(async () => {
  await manager.close();
  await fake.close();
  await rm(dataDir, { recursive: true, force: true });
});

it('closes the recorded browser after its runner restarts', async () => {
  const harness = await Harness.create();
  const browser = { executable: '/fake/chromium', launcher: fake.launcher, timings: TIMINGS };
  try {
    const runner = await harness.startRunner({ browser });
    await harness.attach(sessionId);
    expect(
      await harness.server.browser(sessionId, { op: 'navigate', url: 'http://localhost/' }),
    ).toEqual({ status: 'ok' });
    await harness.nth(sessionId, 'browser.navigated');
    expect(browserState(harness.storage.list(sessionId)).open).toBe(true);

    await harness.stopRunner(runner);
    const restarted = await harness.startRunner({ browser });
    expect((await harness.nth(sessionId, 'browser.closed')).payload).toEqual({ reason: 'crashed' });
    expect(browserState(harness.storage.list(sessionId)).open).toBe(false);

    await harness.stopRunner(restarted);
    await harness.startRunner({ browser });
    expect(harness.storage.ofType(sessionId, 'browser.closed')).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});

describe('user commands', () => {
  it('lets a cold browser start after the warm navigation budget', async () => {
    await manager.close();
    await start({
      launcher: async (options) => {
        await delay(TIMINGS.navigationTimeoutMs + 120);
        return fake.launcher(options);
      },
    });
    expect(await ask({ op: 'navigate', url: 'http://localhost/cold' })).toEqual({ status: 'ok' });
  });

  it('expires a cold navigation without applying it after the browser starts', async () => {
    await manager.close();
    let releaseStartup!: () => void;
    const startup = new Promise<void>((resolve) => {
      releaseStartup = resolve;
    });
    await start({
      launcher: async (options) => {
        await startup;
        return fake.launcher(options);
      },
    });
    const navigation = ask({ op: 'navigate', url: 'http://localhost/late' });
    try {
      const bounded = await Promise.race([
        navigation,
        delay(TIMINGS.coldNavigationTimeoutMs + 200),
      ]);
      expect(bounded).toMatchObject({ status: 'error', error: { code: 'navigation_failed' } });
    } finally {
      releaseStartup();
    }
    await waitFor(() => types().includes('browser.opened'), 'the browser finished starting');
    expect(await ask({ op: 'navigate', url: 'http://localhost/fresh' })).toEqual({ status: 'ok' });
    expect(fake.sent('Page.navigate')).toEqual([{ url: 'http://localhost/fresh' }]);
  });

  it("opens the browser on a user's navigate and reports the page shown", async () => {
    expect(await ask({ op: 'navigate', url: 'http://localhost:8080/scoreboard' })).toEqual({
      status: 'ok',
    });
    await waitFor(() => ofType('browser.navigated').length === 1, 'browser.navigated');
    expect(types()).toEqual(['browser.opened', 'browser.navigated']);
    expect(events[0]?.payload).toEqual({ viewport: { width: 1280, height: 800 } });
    expect(lastNavigated()).toEqual({
      url: 'http://localhost:8080/scoreboard',
      title: 'Title of http://localhost:8080/scoreboard',
      // The empty page the browser started on is not a page to go back to.
      canGoBack: false,
      canGoForward: false,
      source: 'user',
    });
    expect(fake.launches).toBe(1);
    expect(fake.launchOptions[0]).toEqual({ executable: '/fake/chromium', noSandbox: false });
    expect(folded()).toMatchObject({ open: true, url: 'http://localhost:8080/scoreboard' });
  });

  it('checks the address again in the runner and starts nothing for one it refuses', async () => {
    for (const url of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'http://user:pass@localhost/',
      'chrome://settings',
      'localhost:8080',
    ]) {
      const result = await ask({ op: 'navigate', url });
      expect(result, url).toMatchObject({ status: 'error', error: { code: 'invalid_request' } });
    }
    expect(fake.launches).toBe(0);
    expect(events).toEqual([]);
  });

  it('answers no_browser to back, forward and reload when no browser is open', async () => {
    for (const op of ['back', 'forward', 'reload'] as const) {
      expect(await ask({ op })).toMatchObject({ status: 'error', error: { code: 'no_browser' } });
    }
    expect(fake.launches).toBe(0);
  });

  it('goes back, forward and reloads, and attributes those pages to the user', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/one' });
    await ask({ op: 'navigate', url: 'http://localhost/two' });
    await waitFor(() => lastNavigated()?.url === 'http://localhost/two', 'page two');
    expect(await ask({ op: 'back' })).toEqual({ status: 'ok' });
    await waitFor(() => lastNavigated()?.url === 'http://localhost/one', 'back to page one');
    expect(lastNavigated()).toMatchObject({ canGoBack: false, canGoForward: true, source: 'user' });
    // Nothing before the first page: done, and the empty start page is not shown.
    expect(await ask({ op: 'back' })).toEqual({ status: 'ok' });
    expect(fake.sent('Page.navigateToHistoryEntry')).toHaveLength(1);
    expect(await ask({ op: 'forward' })).toEqual({ status: 'ok' });
    await waitFor(() => lastNavigated()?.url === 'http://localhost/two', 'forward to page two');
    expect(lastNavigated()).toMatchObject({ canGoForward: false, source: 'user' });
    expect(await ask({ op: 'reload' })).toEqual({ status: 'ok' });
    // Nothing to go forward to: done, and nothing changes.
    expect(await ask({ op: 'forward' })).toEqual({ status: 'ok' });
    expect(fake.sent('Page.reload')).toHaveLength(1);
  });

  it.each(['other', 'one'])(
    'fails Back when a different history entry for %s wins',
    async (page) => {
      await ask({ op: 'navigate', url: 'http://localhost/one' });
      await ask({ op: 'navigate', url: 'http://localhost/two' });
      fake.holdHistoryCommit = true;
      const back = ask({ op: 'back' });
      await waitFor(() => fake.sent('Page.navigateToHistoryEntry').length === 1, 'Back requested');
      fake.pageNavigates(`http://localhost/${page}`);
      expect(await back).toMatchObject({ status: 'error', error: { code: 'navigation_failed' } });
      expect(fake.sent('Page.stopLoading')).toEqual([]);
    },
  );

  it('shares the Back deadline with its history read and answers without waiting for cleanup', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/one' });
    await ask({ op: 'navigate', url: 'http://localhost/two' });
    fake.historyReadDelayMs = 300;
    fake.holdHistoryCommit = true;
    fake.holdStopLoading = true;
    const back = ask({ op: 'back' });
    const bounded = await Promise.race([back, delay(TIMINGS.navigationTimeoutMs + 250)]);
    expect(bounded).toMatchObject({ status: 'error', error: { code: 'navigation_failed' } });
    await waitFor(() => fake.sent('Page.stopLoading').length === 1, 'stop loading');
  });

  it.each(['fragment', 'document'])(
    'fails Reload when another %s navigation commits',
    async (kind) => {
      const url = 'http://localhost/one';
      await ask({ op: 'navigate', url });
      fake.holdReloadCommit = true;
      const reload = ask({ op: 'reload' });
      await waitFor(() => fake.sent('Page.reload').length === 1, 'Reload requested');
      if (kind === 'fragment') fake.pageFragment(`${url}#changed`);
      else fake.pageNavigates(url);
      expect(await reload).toMatchObject({ status: 'error', error: { code: 'navigation_failed' } });
      expect(fake.sent('Page.stopLoading')).toEqual([]);
    },
  );

  it('answers navigation_failed when the page does not answer in time, and stops loading it', async () => {
    const started = Date.now();
    const result = await ask({ op: 'navigate', url: 'http://slow.test/' });
    expect(result).toMatchObject({ status: 'error', error: { code: 'navigation_failed' } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(TIMINGS.navigationTimeoutMs - 20);
    await waitFor(() => fake.sent('Page.stopLoading').length === 1, 'stop loading');
    // The browser itself opened: the next command needs no new one.
    expect(await ask({ op: 'navigate', url: 'http://localhost/' })).toEqual({ status: 'ok' });
    expect(fake.launches).toBe(1);
  });

  it('answers navigation_failed with the reason when the browser cannot open the address', async () => {
    const result = await ask({ op: 'navigate', url: 'http://down.test/' });
    expect(result).toEqual({
      status: 'error',
      error: {
        code: 'navigation_failed',
        message: 'The browser could not open it: net::ERR_NAME_NOT_RESOLVED',
      },
    });
  });

  it('answers browser_unavailable when the browser does not start or the session is not attached', async () => {
    fake.failLaunch = true;
    expect(await ask({ op: 'navigate', url: 'http://localhost/' })).toMatchObject({
      status: 'error',
      error: { code: 'browser_unavailable' },
    });
    expect(events).toEqual([]);
    fake.failLaunch = false;
    state.attached = false;
    expect(await ask({ op: 'navigate', url: 'http://localhost/' })).toMatchObject({
      status: 'error',
      error: { code: 'browser_unavailable', message: 'The session is not attached' },
    });
    expect(fake.launches).toBe(0);
  });

  it('starts Chromium without its sandbox only when the configuration says so', async () => {
    await manager.close();
    await start({ noSandbox: true });
    await ask({ op: 'navigate', url: 'http://localhost/' });
    expect(fake.launchOptions.at(-1)).toMatchObject({ noSandbox: true });
  });
});

describe('browser.navigated', () => {
  it('redacts known secrets across the URL and title length limits', async () => {
    const secret = randomUUID();
    secrets.add(secret);
    const urlPrefix = 'http://localhost/'.padEnd(MAX_BROWSER_URL_LENGTH - 12, 'a');
    const titlePrefix = 'A page '.padEnd(MAX_BROWSER_TITLE_LENGTH - 12, 'a');
    await ask({ op: 'navigate', url: 'http://localhost/' });
    await waitFor(() => lastNavigated() !== undefined, 'the first page');
    fake.pageNavigates(urlPrefix + secret, titlePrefix + secret);
    await waitFor(() => ofType('browser.navigated').length === 2, 'the long URL and title');
    expect(lastNavigated()).toMatchObject({
      url: urlPrefix + '[redacted]',
      title: titlePrefix + '[redacted]',
    });
  });

  it('writes at most one event per interval, with the latest state', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/start' });
    await waitFor(() => ofType('browser.navigated').length === 1, 'the first page');
    // A chain of redirects and a title that animates: 40 changes in about a second.
    for (let step = 1; step <= 20; step++) {
      fake.pageNavigates(`http://localhost/redirect-${step}`);
      fake.pageRetitles(`Loading ${step}…`);
      await delay(50);
    }
    fake.pageRetitles('Arrived');
    await waitFor(() => lastNavigated()?.title === 'Arrived', 'the last state');
    expect(lastNavigated()).toMatchObject({ url: 'http://localhost/redirect-20', source: 'agent' });
    // Far fewer events than changes, and never two within the minimum interval.
    const times = writtenAt.filter((_, index) => events[index]?.type === 'browser.navigated');
    expect(times.length).toBeGreaterThanOrEqual(3);
    expect(times.length).toBeLessThan(20);
    for (let index = 1; index < times.length; index++) {
      expect((times[index] ?? 0) - (times[index - 1] ?? 0)).toBeGreaterThanOrEqual(
        TIMINGS.navigatedMinIntervalMs - 5,
      );
    }
  });

  it('keeps the source of a page whose title changes later', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/doc' });
    await waitFor(() => ofType('browser.navigated').length === 1, 'the page');
    await delay(TIMINGS.navigatedMinIntervalMs);
    fake.pageRetitles('Renamed');
    await waitFor(() => lastNavigated()?.title === 'Renamed', 'the new title');
    expect(lastNavigated()).toMatchObject({ url: 'http://localhost/doc', source: 'user' });
    // A navigation the page starts by itself is the agent's browser at work.
    await delay(TIMINGS.navigatedMinIntervalMs);
    fake.pageNavigates('http://localhost/elsewhere');
    await waitFor(() => lastNavigated()?.url === 'http://localhost/elsewhere', 'the redirect');
    expect(lastNavigated()?.source).toBe('agent');
  });

  it('lets a navigation settle when it commits just after a title check', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    try {
      await ask({ op: 'navigate', url: 'http://localhost/before' });
      await vi.advanceTimersByTimeAsync(TIMINGS.navigatedSettleMs);
      // The status round trip lets earlier DevTools messages finish at this clock time.
      await agent('status');
      expect(ofType('browser.navigated')).toHaveLength(1);

      // Commit halfway through the settle window that a poll at 1000 ms could start.
      await vi.advanceTimersByTimeAsync(1000 - TIMINGS.navigatedSettleMs / 2);
      fake.pageNavigates('http://localhost/after', '');
      await agent('status');
      await vi.advanceTimersByTimeAsync(TIMINGS.navigatedSettleMs - 5);
      await agent('status');
      expect(ofType('browser.navigated')).toHaveLength(1);

      fake.pageRetitles('After');
      await agent('status');
      await vi.advanceTimersByTimeAsync(5);
      await agent('status');
      expect(ofType('browser.navigated')).toHaveLength(2);
      expect(lastNavigated()).toMatchObject({ url: 'http://localhost/after', title: 'After' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('looks for unannounced title changes only while a viewer watches or just after a report', async () => {
    await manager.close();
    await start({ idleCloseMs: 3_600_000 });
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    const sent = vi.spyOn(CdpConnection.prototype, 'send');
    const titleReads = () =>
      sent.mock.calls.filter(([method]) => method === 'Page.getNavigationHistory').length;
    const idleFor = async (seconds: number) => {
      for (let second = 0; second < seconds; second += 1) {
        await vi.advanceTimersByTimeAsync(1000);
      }
    };
    // Runs timers one second at a time until `done`, letting DevTools answer in between.
    const watchUntil = (done: () => void) =>
      vi.waitFor(
        async () => {
          await vi.advanceTimersByTimeAsync(1000);
          done();
        },
        { timeout: 10_000, interval: 5 },
      );
    try {
      await ask({ op: 'navigate', url: 'http://localhost/idle' });
      await vi.advanceTimersByTimeAsync(TIMINGS.navigatedSettleMs);
      await agent('status');
      expect(ofType('browser.navigated')).toHaveLength(1);
      // The checks that follow a report end; `status` lets the last one finish.
      await idleFor(11);
      await agent('status');

      // Nobody watches: five minutes without a DevTools title read, even
      // though the title changed without an announcement.
      const idle = titleReads();
      fake.pageRetitles('Renamed quietly', false);
      await idleFor(300);
      expect(titleReads()).toBe(idle);
      expect(ofType('browser.navigated')).toHaveLength(1);

      // The first viewer gets a fresh title at once.
      const streamId = randomUUID();
      await ask({ op: 'screencast_start', streamId });
      expect(titleReads()).toBe(idle + 1);
      await watchUntil(() => {
        expect(lastNavigated()?.title).toBe('Renamed quietly');
      });

      // While it watches, checks go on past the window that follows a report.
      const watched = titleReads();
      await watchUntil(() => {
        expect(titleReads()).toBeGreaterThanOrEqual(watched + 15);
      });
      fake.pageRetitles('Renamed while watched', false);
      await watchUntil(() => {
        expect(lastNavigated()?.title).toBe('Renamed while watched');
      });

      // The last viewer leaves: the checks stop once the report's window ends.
      expect(await ask({ op: 'screencast_stop', streamId })).toEqual({ status: 'ok' });
      await idleFor(11);
      await agent('status');
      const left = titleReads();
      fake.pageRetitles('Renamed after', false);
      await idleFor(300);
      expect(titleReads()).toBe(left);
      expect(lastNavigated()?.title).toBe('Renamed while watched');
    } finally {
      sent.mockRestore();
      vi.useRealTimers();
    }
  });

  it('still reports a page whose state the browser could not give at first', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/start' });
    await waitFor(() => ofType('browser.navigated').length === 1, 'the first page');
    await delay(TIMINGS.navigatedMinIntervalMs);
    fake.refuse.set('Page.getNavigationHistory', 3);
    fake.pageNavigates('http://localhost/during-a-swap');
    await waitFor(
      () => lastNavigated()?.url === 'http://localhost/during-a-swap',
      'the page',
      5000,
    );
    expect(ofType('browser.navigated')).toHaveLength(2);
  });

  it('writes nothing for a state that did not change', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/same' });
    await waitFor(() => ofType('browser.navigated').length === 1, 'the page');
    fake.pageRetitles('Title of http://localhost/same');
    await delay(TIMINGS.navigatedMinIntervalMs + 100);
    expect(ofType('browser.navigated')).toHaveLength(1);
  });

  it('follows a page the page opens, and moves the screencast there', async () => {
    await ask({ op: 'screencast_start', streamId: randomUUID() });
    await ask({ op: 'navigate', url: 'http://localhost/first' });
    await waitFor(() => fake.casts.length === 1, 'the screencast');
    fake.popup('http://localhost/new-tab');
    await waitFor(() => lastNavigated()?.url === 'http://localhost/new-tab', 'the new page');
    expect(lastNavigated()?.source).toBe('agent');
    await waitFor(() => fake.casts.length === 2, 'the screencast of the new page');
    expect(fake.casts[1]?.session).not.toBe(fake.casts[0]?.session);
    expect(fake.castStops).toBe(1);
  });
});

describe('the agent', () => {
  it('turns "Agent is browsing" on at a tool call and off after the idle delay', async () => {
    state.turnId = 'turn-1';
    const reply = await agent('open', 'http://localhost:3000/');
    expect(reply).toMatchObject({ exitCode: 0 });
    expect(reply.stdout).toContain('Opened http://localhost:3000/');
    expect(reply.stdout).toContain(
      'Page: http://localhost:3000/ (Title of http://localhost:3000/)',
    );
    // Opened first: an indicator of a browser that is not open is ignored by the fold.
    expect(types().slice(0, 2)).toEqual(['browser.opened', 'browser.agent_browsing']);
    expect(events[1]?.payload).toEqual({ active: true, turnId: 'turn-1' });
    await waitFor(() => lastNavigated() !== undefined, 'browser.navigated');
    expect(lastNavigated()?.source).toBe('agent');
    expect(folded().agentBrowsing).toBe(true);
    // A second call within the delay keeps it on, without another event.
    await delay(100);
    await agent('status');
    expect(ofType('browser.agent_browsing')).toHaveLength(1);
    await waitFor(() => ofType('browser.agent_browsing').length === 2, 'the indicator off');
    expect(ofType('browser.agent_browsing')[1]?.payload).toEqual({
      active: false,
      turnId: 'turn-1',
    });
    expect(folded().agentBrowsing).toBe(false);
  });

  it('turns the indicator off when the turn ends, before the idle delay', async () => {
    state.turnId = 'turn-2';
    await agent('open', 'http://localhost/');
    await hooks.turnEnding();
    expect(ofType('browser.agent_browsing').map((event) => event.payload)).toEqual([
      { active: true, turnId: 'turn-2' },
      { active: false, turnId: 'turn-2' },
    ]);
    // The idle timer does not write a second "off".
    await delay(TIMINGS.agentIdleMs + 100);
    expect(ofType('browser.agent_browsing')).toHaveLength(2);
    // Nothing to turn off: no event.
    await hooks.turnEnding();
    expect(ofType('browser.agent_browsing')).toHaveLength(2);
  });

  it("closes the browser on the agent's close, which ends the indicator without an event", async () => {
    await agent('open', 'http://localhost/');
    expect(await agent('close')).toMatchObject({ exitCode: 0, stdout: 'Closed the browser' });
    expect(events.at(-1)).toEqual({ type: 'browser.closed', payload: { reason: 'agent' } });
    expect(ofType('browser.agent_browsing')).toHaveLength(1);
    expect(fake.stops).toBe(1);
    expect(folded()).toMatchObject({ open: false, agentBrowsing: false });
    await delay(TIMINGS.agentIdleMs + 100);
    expect(events.at(-1)?.type).toBe('browser.closed');
    expect(await agent('close')).toMatchObject({ exitCode: 0, stdout: 'No browser was open' });
  });
});

describe('frames', () => {
  it('sends no frame without a started stream, and frames of the stream once one is', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/' });
    fake.paint();
    await delay(50);
    expect(frames).toEqual([]);
    expect(fake.casts).toEqual([]);

    const streamId = randomUUID();
    expect(await ask({ op: 'screencast_start', streamId })).toEqual({ status: 'ok' });
    // The current picture first, without waiting for the page to change.
    await waitFor(() => frames.length === 1, 'the first frame');
    expect(fake.casts[0]).toMatchObject({
      format: 'jpeg',
      quality: FRAME_QUALITIES[0],
      maxWidth: 1280,
      maxHeight: 800,
    });
    expect(metas()[0]).toMatchObject({
      sessionId,
      streamId,
      seq: 1,
      format: 'jpeg',
      size: fake.frameBytes,
      viewport: { width: 1280, height: 800 },
      url: 'http://localhost/',
    });
    // A burst of five: four are replaced (dropped, so acknowledged), the
    // fifth waits for its turn and is acknowledged when it is sent.
    expect(fake.acks).toBe(1);
    for (let i = 0; i < 5; i++) fake.paint();
    await waitFor(() => fake.acks >= 5, 'the replaced pictures acknowledged');
    await waitFor(() => frames.length === 2, 'the latest of the burst');
    await waitFor(() => fake.acks === 6, 'the picture that was sent acknowledged');
    expect(metas().map((meta) => meta.seq)).toEqual([1, 2]);
  });

  it('acknowledges a picture only once it was sent or dropped: one waits at most', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/' });
    state.buffered = 10 * 1024 * 1024;
    const streamId = randomUUID();
    await ask({ op: 'screencast_start', streamId });
    await waitFor(() => fake.casts.length === 1, 'the screencast');
    // The link is stalled: the first picture waits, unacknowledged.
    await delay(150);
    expect(frames).toEqual([]);
    expect(fake.acks).toBe(0);
    // The browser keeps painting: each new picture frees the one before.
    for (let i = 0; i < 9; i++) {
      fake.paint();
      await delay(10);
    }
    await waitFor(() => fake.acks === 9, 'nine pictures dropped and acknowledged');
    await delay(150);
    expect(fake.acks).toBe(9);
    expect(frames).toEqual([]);
    // The link frees: the one that waited is sent, then acknowledged.
    state.buffered = 0;
    await waitFor(() => frames.length === 1, 'the latest picture');
    await waitFor(() => fake.acks === 10, 'the last acknowledgement');
    // Without a stream a picture is nobody's: acknowledged at once.
    await ask({ op: 'screencast_stop', streamId });
    expect(frames).toHaveLength(1);
  });

  it('acknowledges the picture that waited when the stream stops or the browser closes', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/' });
    state.buffered = 10 * 1024 * 1024;
    const streamId = randomUUID();
    await ask({ op: 'screencast_start', streamId });
    await waitFor(() => fake.casts.length === 1, 'the screencast');
    await delay(100);
    expect(fake.acks).toBe(0);
    await ask({ op: 'screencast_stop', streamId });
    await waitFor(() => fake.acks === 1, 'the waiting picture acknowledged at the stop');
    // A picture that waits when the browser closes is never sent afterwards.
    await ask({ op: 'screencast_start', streamId: randomUUID() });
    await waitFor(() => fake.casts.length === 2, 'the second screencast');
    await delay(100);
    await agent('close');
    state.buffered = 0;
    await delay(250);
    expect(frames).toEqual([]);
  });

  it('accepts a stream before any browser is open, and starts when one opens', async () => {
    const streamId = randomUUID();
    expect(await ask({ op: 'screencast_start', streamId })).toEqual({ status: 'ok' });
    expect(fake.launches).toBe(0);
    await delay(50);
    expect(frames).toEqual([]);
    await ask({ op: 'navigate', url: 'http://localhost/later' });
    await waitFor(() => frames.length >= 1, 'a frame');
    expect(metas()[0]).toMatchObject({ streamId, seq: 1 });
  });

  it('invites the viewer to retry while the session is attaching', async () => {
    state.attached = false;
    const streamId = randomUUID();
    expect(await ask({ op: 'screencast_start', streamId })).toMatchObject({
      status: 'error',
      error: { code: 'runner_unavailable' },
    });
    state.attached = true;
    expect(await ask({ op: 'screencast_start', streamId })).toEqual({ status: 'ok' });
    await ask({ op: 'navigate', url: 'http://localhost/' });
    await waitFor(
      () => metas().some((meta) => meta.streamId === streamId),
      'a frame after attaching',
    );
  });

  it('replaces a stream: the new one starts at 1 with the current picture', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/' });
    const first = randomUUID();
    await ask({ op: 'screencast_start', streamId: first });
    await waitFor(() => frames.length === 1, 'a frame of the first stream');
    const second = randomUUID();
    await ask({ op: 'screencast_start', streamId: second });
    await waitFor(() => frames.length === 2, 'a frame of the second stream');
    expect(metas()[1]).toMatchObject({ streamId: second, seq: 1 });
    // The screencast was already running: the picture is the one it last produced.
    expect(fake.casts).toHaveLength(1);
    // A stop for the stream that was replaced changes nothing.
    expect(await ask({ op: 'screencast_stop', streamId: first })).toEqual({ status: 'ok' });
    await delay(150);
    fake.paint();
    await waitFor(() => frames.length === 3, 'the second stream goes on');
    expect(metas()[2]).toMatchObject({ streamId: second, seq: 2 });
  });

  it('stops the screencast with the stream, and when the connection closes', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/' });
    const streamId = randomUUID();
    await ask({ op: 'screencast_start', streamId });
    await waitFor(() => frames.length === 1, 'a frame');
    expect(await ask({ op: 'screencast_stop', streamId })).toEqual({ status: 'ok' });
    await waitFor(() => fake.castStops === 1, 'Page.stopScreencast');
    fake.paint();
    await delay(150);
    expect(frames).toHaveLength(1);

    await ask({ op: 'screencast_start', streamId: randomUUID() });
    await waitFor(() => frames.length === 2, 'a frame of the new stream');
    manager.connectionClosed();
    await waitFor(() => fake.castStops === 2, 'the screencast stopped with the connection');
    fake.paint();
    await delay(150);
    expect(frames).toHaveLength(2);
  });

  it('labels a picture painted right after a navigation with the new address', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/before' });
    await ask({ op: 'screencast_start', streamId: randomUUID() });
    await waitFor(
      () => metas().at(-1)?.title === 'Title of http://localhost/before',
      'the first page',
    );
    await delay(150);
    const sent = frames.length;
    // The commit and the first paint of the new page arrive together.
    fake.pageNavigates('http://localhost/after', 'After');
    fake.paint(3000);
    await waitFor(() => frames.length > sent, 'the frame of the new page');
    // Not the address of the page before, and not its title either.
    expect(metas()[sent]).toMatchObject({ url: 'http://localhost/after', size: 3000 });
    expect(metas()[sent]?.title).not.toContain('before');
    // The page does not repaint: its picture goes once more with the title, when it is reported.
    await waitFor(() => metas().at(-1)?.title === 'After', 'the frame with the title');
    expect(metas().at(-1)).toMatchObject({
      url: 'http://localhost/after',
      title: 'After',
      size: 3000,
    });
    expect(fake.casts).toHaveLength(1);
    // seq still counts every frame sent, in order.
    expect(metas().map((meta) => meta.seq)).toEqual(metas().map((_, index) => index + 1));
  });

  it('asks again for a screencast the browser refused during a navigation', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/' });
    // What a real browser answers while a navigation replaces the page's process.
    fake.refuse.set('Page.startScreencast', 2);
    expect(await ask({ op: 'screencast_start', streamId: randomUUID() })).toEqual({ status: 'ok' });
    await waitFor(() => frames.length === 1, 'a frame after the browser accepted', 5000);
    expect(fake.sent('Page.startScreencast')).toHaveLength(3);
    expect(fake.casts).toHaveLength(1);
  });

  it('retries when Chromium refuses the lower-quality screencast', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/' });
    await ask({ op: 'screencast_start', streamId: randomUUID() });
    await waitFor(() => frames.length >= 1, 'a frame before adjustment');

    fake.refuse.set('Page.startScreencast', 1);
    fake.paint(MAX_BROWSER_FRAME_BYTES + 1);
    await waitFor(() => fake.casts.length === 2, 'Chromium to accept a retry', 2000);
    expect(fake.sent('Page.startScreencast')).toHaveLength(3);
    expect(fake.casts[1]?.quality).toBe(FRAME_QUALITIES[1]);
    await waitFor(() => frames.length >= 2, 'a frame after recovery');
  });

  it('stops asking for a refused screencast once nobody watches', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/' });
    fake.refuse.set('Page.startScreencast', 1000);
    const streamId = randomUUID();
    await ask({ op: 'screencast_start', streamId });
    await waitFor(() => fake.sent('Page.startScreencast').length >= 2, 'a second attempt', 5000);
    await ask({ op: 'screencast_stop', streamId });
    const attempts = fake.sent('Page.startScreencast').length;
    await delay(700);
    expect(fake.sent('Page.startScreencast')).toHaveLength(attempts);
    expect(frames).toEqual([]);
  });

  it('drops frames while the link is slow and sends the latest when it frees', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/' });
    state.buffered = 10 * 1024 * 1024;
    await ask({ op: 'screencast_start', streamId: randomUUID() });
    for (let i = 0; i < 10; i++) {
      fake.paint(1000 + i);
      await delay(20);
    }
    expect(frames).toEqual([]);
    state.buffered = 0;
    await waitFor(() => frames.length === 1, 'the latest frame');
    await delay(250);
    expect(metas().map((meta) => meta.size)).toEqual([1009]);
  });

  it('lowers the quality, then the size, of a picture that does not fit, and never sends it', async () => {
    fake.frameBytes = MAX_BROWSER_FRAME_BYTES + 1;
    await ask({ op: 'navigate', url: 'http://localhost/photo' });
    await ask({ op: 'screencast_start', streamId: randomUUID() });
    // Each restart produces another picture too large: down the whole ladder.
    await waitFor(() => fake.casts.length >= FRAME_QUALITIES.length + 1, 'the lower settings');
    expect(fake.casts.slice(0, FRAME_QUALITIES.length).map((cast) => cast.quality)).toEqual([
      ...FRAME_QUALITIES,
    ]);
    expect(fake.casts[FRAME_QUALITIES.length]).toMatchObject({
      quality: FRAME_QUALITIES.at(-1),
      maxWidth: 960,
      maxHeight: 600,
    });
    expect(frames).toEqual([]);
    // A picture that fits is sent.
    fake.frameBytes = MAX_BROWSER_FRAME_BYTES;
    fake.paint();
    await waitFor(() => frames.length === 1, 'a frame that fits');
    expect(metas()[0]?.size).toBe(MAX_BROWSER_FRAME_BYTES);
  });
});

describe('lifetime', () => {
  it('reports a browser that died as crashed, and opens another on the next use', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/' });
    fake.crash();
    await waitFor(() => events.at(-1)?.type === 'browser.closed', 'browser.closed');
    expect(events.at(-1)?.payload).toEqual({ reason: 'crashed' });
    expect(folded().open).toBe(false);
    expect(await ask({ op: 'back' })).toMatchObject({ error: { code: 'no_browser' } });
    expect(await ask({ op: 'navigate', url: 'http://localhost/again' })).toEqual({ status: 'ok' });
    expect(fake.launches).toBe(2);
    expect(ofType('browser.opened')).toHaveLength(2);
  });

  it('closes a browser nobody uses or watches, but not one a viewer watches', async () => {
    await manager.close();
    await start({ idleCloseMs: 250 });
    const streamId = randomUUID();
    await ask({ op: 'screencast_start', streamId });
    await ask({ op: 'navigate', url: 'http://localhost/' });
    await delay(600);
    expect(types()).not.toContain('browser.closed');
    await ask({ op: 'screencast_stop', streamId });
    await waitFor(() => events.at(-1)?.type === 'browser.closed', 'browser.closed');
    expect(events.at(-1)?.payload).toEqual({ reason: 'idle' });
    expect(fake.stops).toBe(1);
  });

  it('closes the browser with its session, without an event, and writes nothing afterwards', async () => {
    await ask({ op: 'screencast_start', streamId: randomUUID() });
    await ask({ op: 'navigate', url: 'http://localhost/' });
    await waitFor(() => frames.length === 1, 'a frame');
    // A change is pending when the session goes.
    fake.pageNavigates('http://localhost/late');
    const written = events.length;
    await hooks.sessionClosing();
    expect(fake.stops).toBe(1);
    state.attached = false;
    await delay(TIMINGS.navigatedMinIntervalMs + 100);
    expect(events.slice(written)).toEqual([]);
    expect(types()).not.toContain('browser.closed');
    expect(await ask({ op: 'navigate', url: 'http://localhost/' })).toMatchObject({
      error: { code: 'browser_unavailable' },
    });
    expect(fake.launches).toBe(1);
  });

  it('closes every browser when the runner stops', async () => {
    await ask({ op: 'navigate', url: 'http://localhost/' });
    await manager.close();
    expect(fake.stops).toBe(1);
    expect(types()).not.toContain('browser.closed');
    expect(await ask({ op: 'navigate', url: 'http://localhost/' })).toMatchObject({
      error: { code: 'browser_unavailable' },
    });
  });

  it('has no browser, and gives the agent no command, when no binary is installed', async () => {
    await manager.close();
    manager = new BrowserManager({
      dataDir,
      config: { executable: null, noSandbox: false, idleCloseMs: 60_000 },
      sink: { bufferedBytes: () => 0, send: () => true },
      log: testLog,
      launcher: fake.launcher,
      executable: null,
    });
    await manager.start();
    manager.bind(sessionId, {
      emit: () => Promise.resolve(true),
      turnId: () => null,
      attached: () => true,
    });
    expect(manager.available).toBe(false);
    expect(await agent('status')).toMatchObject({
      exitCode: 1,
      stderr: 'No browser is installed in this sandbox',
    });
    expect(await ask({ op: 'navigate', url: 'http://localhost/' })).toEqual({
      status: 'error',
      error: { code: 'browser_unavailable', message: 'No browser is installed in this sandbox' },
    });
  });
});
