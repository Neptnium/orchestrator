// The live browser against a real headless Chromium, through the whole runner:
// the fake server sends `browser.request` over the WebSocket, the runner
// starts the browser, writes events and sends binary frames.
//
// Runs only when a Chromium or Chrome is installed (findBrowserExecutable),
// which is the case in the sandbox image and on most developer machines. No
// test ever downloads a browser. Without one this file is skipped and
// browser-session.test.ts covers the same rules against a fake DevTools
// endpoint. ORCH_TEST_BROWSER=none skips it on purpose; another value is the
// path of the binary to use; ORCH_TEST_BROWSER_NO_SANDBOX=1 starts it without
// its sandbox (a CI container); ORCH_TEST_BROWSER_SLOW_START=1 allows for a
// machine where Chromium starts slowly (hosted CI, see warmUp).
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import {
  browserState,
  BROWSER_FRAME_MIN_INTERVAL_MS,
  decodeBrowserFrame,
  MAX_BROWSER_FRAME_BYTES,
  type BrowserFrameMeta,
  type BrowserRequest,
  type SessionEvent,
} from '@app/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrowserManager, type BrowserOverrides } from '../src/browser/browser-manager.js';
import { CdpConnection } from '../src/browser/cdp.js';
import { BROWSER_VIEWPORT, findBrowserExecutable } from '../src/browser/config.js';
import { launchBrowser, type BrowserProcess } from '../src/browser/launcher.js';
import { secrets } from '../src/secrets.js';
import { toolPaths } from '../src/tools/install.js';
import { BUNDLE_HOOK_TIMEOUT_MS, buildBundles, type Bundles } from './bundles.js';
import { delay, Harness, promptCommand, testLog, TOKEN, waitFor } from './helpers.js';

const configured = process.env.ORCH_TEST_BROWSER;
const executable =
  configured === 'none'
    ? null
    : findBrowserExecutable(configured === undefined ? null : configured);
const noSandbox = process.env.ORCH_TEST_BROWSER_NO_SANDBOX === '1';

if (executable === null) {
  console.warn(
    'browser-real.test.ts: no Chromium installed; skipped (see browser-session.test.ts)',
  );
}

const SECRET = `page-secret-${randomUUID()}`;
const execFileAsync = promisify(execFile);

/** Pages served on the loopback interface: nothing leaves the machine. */
function servePages(retitle = Promise.resolve()): Promise<Server> {
  const page = (title: string, body: string): string =>
    `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:sans-serif">${body}</body></html>`;
  const server = createServer((request, response) => {
    const path = (request.url ?? '/').split('?')[0];
    response.setHeader('content-type', 'text/html; charset=utf-8');
    switch (path) {
      case '/moving':
        response.end(
          page(
            'Moving',
            // Repainted from a script at every animation frame.
            `<h1>Moving</h1><p id="count"></p><div id="box" style="width:120px;height:120px;background:#c2410c;position:absolute;top:200px"></div>
             <script>let n = 0; const tick = () => { n += 1; document.getElementById('count').textContent = String(n);
               document.getElementById('box').style.left = String((n * 7) % 900) + 'px'; requestAnimationFrame(tick); }; tick();</script>`,
          ),
        );
        return;
      case '/retitle':
        response.end(
          page(
            'Before',
            `<h1>Retitle</h1><script>
              window.addEventListener('load', async () => {
                await fetch('/retitle-ready');
                document.title = 'After';
              });
            </script>`,
          ),
        );
        return;
      case '/retitle-ready':
        void retitle.then(() => response.writeHead(204).end());
        return;
      case '/tab':
        response.end(
          page('Tab', `<a id="tab" target="_blank" href="/still">Open in a new tab</a>`),
        );
        return;
      case '/hang':
        // Never answered: the navigation cannot commit.
        return;
      default:
        response.end(page(`Page ${path}`, `<h1>Still</h1><p>Nothing moves on ${path}.</p>`));
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(server);
    });
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// On a hosted CI machine the first Chromium start can take more than 30 s,
// and Chromium prints its DevTools line before it can finish a DevTools
// handshake: the runner's own 5 s deadline for that handshake then fails the
// first test, and the tests after it, which build on its browser (X14).
// Starts after the first take a few seconds there. Generous budgets with
// ORCH_TEST_BROWSER_SLOW_START=1, the usual ones elsewhere.
const slowStart = process.env.ORCH_TEST_BROWSER_SLOW_START === '1';
// Longest the warm-up browser may take to print its DevTools endpoint.
const WARM_UP_START_MS = slowStart ? 120_000 : 45_000;
// Longest a started browser may take to answer on DevTools, and the warm-up
// page to load and be pictured.
const DEVTOOLS_READY_MS = slowStart ? 30_000 : 10_000;
const WARM_UP_HOOK_TIMEOUT_MS = WARM_UP_START_MS + 3 * DEVTOOLS_READY_MS + 10_000;
const WARM_UP_TEXT = 'Warm-up';
// Longest a browser a test starts may take to print its DevTools endpoint.
const LAUNCH_START_MS = 45_000;
// Budget of a user's first navigation, which also starts the browser: the
// start, the readiness wait on CI, then attachment and the navigation itself.
const COLD_NAVIGATION_MS = LAUNCH_START_MS + (slowStart ? DEVTOOLS_READY_MS : 0) + 10_000;
// How long the fake server waits for the answer to that navigation.
const COLD_NAVIGATION_RPC_MS = COLD_NAVIGATION_MS + 5000;
// How long a navigation of an open browser may take to commit: short here,
// so a page that never answers fails fast; on CI long enough for a slow
// resolver to fail a host that does not exist (a lookup with no answer at
// all takes about 10 s with glibc's defaults).
const NAVIGATION_MS = slowStart ? 20_000 : 2500;

const failure = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Connects to a browser's DevTools endpoint once it answers: a handshake and
 * a command, tried again until the deadline.
 */
async function devToolsReady(endpoint: string, timeoutMs: number): Promise<CdpConnection> {
  const deadline = performance.now() + timeoutMs;
  const left = (): number => Math.max(1, deadline - performance.now());
  for (;;) {
    let cdp: CdpConnection | null = null;
    try {
      cdp = await CdpConnection.connect(endpoint, left());
      await cdp.send('Browser.getVersion', {}, undefined, left());
      return cdp;
    } catch (error) {
      cdp?.close();
      if (performance.now() >= deadline) {
        throw new Error(
          `DevTools did not answer on ${endpoint} within ${timeoutMs} ms: ${failure(error)}`,
          { cause: error },
        );
      }
      await delay(200);
    }
  }
}

/**
 * Starts Chromium, shows a page of text, takes its picture and stops it:
 * whatever the first start of a fresh machine costs (a binary read from a
 * cold disk, per-user caches created in HOME) is paid here, under its own
 * budget, and not inside a test.
 */
async function warmUp(executable: string): Promise<void> {
  const begin = performance.now();
  const profileRoot = await mkdtemp(join(tmpdir(), 'orch-browser-warm-up-'));
  let browser: BrowserProcess | null = null;
  let cdp: CdpConnection | null = null;
  try {
    browser = await launchBrowser({
      executable,
      noSandbox,
      viewport: BROWSER_VIEWPORT,
      profileRoot,
      log: testLog,
      startTimeoutMs: WARM_UP_START_MS,
    }).catch((error: unknown) => {
      throw new Error(`Chromium (${executable}) did not start: ${failure(error)}`, {
        cause: error,
      });
    });
    const printed = performance.now();
    const live = await devToolsReady(browser.endpoint, DEVTOOLS_READY_MS);
    cdp = live;
    const ready = performance.now();
    // A renderer, its fonts and a JPEG: what the first test's page needs.
    const { targetId } = await live.send<{ targetId: string }>('Target.createTarget', {
      url: 'about:blank',
    });
    const { sessionId } = await live.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    const html = `<!doctype html><p style="font-family:sans-serif">${WARM_UP_TEXT}</p>`;
    await live.send(
      'Page.navigate',
      { url: `data:text/html,${encodeURIComponent(html)}` },
      sessionId,
      DEVTOOLS_READY_MS,
    );
    await waitFor(
      async () => {
        const value = await live
          .send<{ result: { value?: unknown } }>(
            'Runtime.evaluate',
            {
              expression: `document.readyState === 'complete' && document.body.innerText`,
              returnByValue: true,
            },
            sessionId,
          )
          .then(
            ({ result }) => result.value,
            // While the page commits, its context may be gone for a moment.
            () => undefined,
          );
        return value === WARM_UP_TEXT;
      },
      'the warm-up page',
      DEVTOOLS_READY_MS,
    );
    await live.send('Page.captureScreenshot', { format: 'jpeg' }, sessionId, DEVTOOLS_READY_MS);
    const ms = (from: number, to: number): string => `${Math.round(to - from)} ms`;
    console.info(
      `Chromium warm-up: DevTools line after ${ms(begin, printed)}, answered ${ms(printed, ready)} later, first picture ${ms(ready, performance.now())} later`,
    );
  } finally {
    cdp?.close();
    await browser?.stop();
    await rm(profileRoot, { recursive: true, force: true });
  }
}

// Before the first test of the file, whichever suite it is in. When Chromium
// does not start, Vitest runs none of the suites, and the launcher's message
// is the only error.
if (executable !== null) beforeAll(() => warmUp(executable), WARM_UP_HOOK_TIMEOUT_MS);

// Generous timeouts: starting a browser and spawning the command take seconds
// on a machine that runs other test suites at the same time.
const REAL_BROWSER_TEST_TIMEOUT_MS = COLD_NAVIGATION_MS + 65_000;

/**
 * Longest wait for a screencast picture. Chromium's compositor produces it,
 * not a runner timer (the title check plays no part): it arrives in a few
 * milliseconds on an idle machine, but compositing can stall for more than
 * 10 s on a merge-trial machine that builds images and runs every suite.
 * Within the test's own budget.
 */
const FRAME_WAIT_MS = 45_000;

describe.skipIf(executable === null)(
  'live browser with a real Chromium',
  { timeout: REAL_BROWSER_TEST_TIMEOUT_MS },
  () => {
    let h: Harness;
    let pages: Server;
    let origin: string;
    let bundles: Bundles;
    let sessionId: string;
    const started: BrowserProcess[] = [];
    let releaseTitle!: () => void;
    const retitle = new Promise<void>((resolve) => {
      releaseTitle = resolve;
    });
    const savedPath = process.env.PATH;

    const overrides: BrowserOverrides = {
      executable,
      // Records every browser started, to check afterwards that none is left.
      launcher: async (options) => {
        const browser = await launchBrowser({ ...options, startTimeoutMs: LAUNCH_START_MS });
        started.push(browser);
        // Hosted CI: the runner's 5 s handshake starts once DevTools answers.
        if (slowStart) {
          try {
            (await devToolsReady(browser.endpoint, DEVTOOLS_READY_MS)).close();
          } catch (error) {
            await browser.stop();
            throw error;
          }
        }
        return browser;
      },
      // The indicator's delay is long: on a busy machine two tool calls of one
      // turn must not look like two browsing periods.
      // Allow CI's Chromium startup plus DevTools attachment. The fake CDP
      // suite tests the navigation deadline.
      timings: {
        coldNavigationTimeoutMs: COLD_NAVIGATION_MS,
        navigationTimeoutMs: NAVIGATION_MS,
        agentIdleMs: 20_000,
      },
    };
    const config = { browser: { executable, noSandbox, idleCloseMs: 600_000 }, fakeSpeed: 0.05 };

    const events = (id = sessionId): SessionEvent[] => h.storage.list(id);
    const browserEvents = (id = sessionId) =>
      events(id).filter((event) => event.type.startsWith('browser.'));
    const lastNavigated = (id = sessionId) =>
      h.storage.ofType(id, 'browser.navigated').at(-1)?.payload;
    const frameMetas = (): BrowserFrameMeta[] =>
      h.server.binaryFrames.map((frame) => decodeBrowserFrame(frame).meta);
    // Generous: the first command of a session also starts the browser.
    const navigate = (path: string, id = sessionId) =>
      h.server.browser(id, { op: 'navigate', url: `${origin}${path}` }, COLD_NAVIGATION_RPC_MS);

    beforeAll(async () => {
      secrets.add(SECRET);
      bundles = await buildBundles();
      // The fake agent runs `orch-browser` from the PATH, like in a sandbox.
      process.env.PATH = `${bundles.bin}${delimiter}${savedPath ?? ''}`;
      pages = await servePages(retitle);
      origin = `http://127.0.0.1:${(pages.address() as AddressInfo).port}`;
      // Pings every 15 s, as the server's gateway does: without them the
      // runner drops a connection silent for 45 s, and with it the answer to
      // a cold navigation that takes longer.
      h = await Harness.create({ pingIntervalMs: 15_000 });
      await h.startRunner({ config, browser: overrides });
      sessionId = randomUUID();
      await h.attach(sessionId);
    }, BUNDLE_HOOK_TIMEOUT_MS);

    afterAll(async () => {
      process.env.PATH = savedPath;
      // Unset when the set-up failed before making them: its error is the one reported.
      const made: { h?: Harness; pages?: Server } = { h, pages };
      await made.h?.cleanup();
      made.pages?.close();
      made.pages?.closeAllConnections();
      // The browser never outlives the runner, and leaves no profile behind.
      for (const browser of started) {
        expect(alive(browser.pid), `browser ${browser.pid} still runs`).toBe(false);
        expect(existsSync(browser.profileDir), browser.profileDir).toBe(false);
      }
    });

    beforeEach(() => {
      h.server.binaryFrames.length = 0;
    });

    it('announces the browser capability', () => {
      expect(h.storage.hellos.at(-1)?.capabilities).toContain('browser');
    });

    it("opens on a user's navigate, on a loopback DevTools port only, and reports the page", async () => {
      expect(await navigate('/first')).toEqual({ status: 'ok' });
      await waitFor(() => lastNavigated() !== undefined, 'browser.navigated');
      expect(browserEvents().map((event) => event.type)).toEqual([
        'browser.opened',
        'browser.navigated',
      ]);
      expect(h.storage.ofType(sessionId, 'browser.opened')[0]?.payload).toEqual({
        viewport: { width: 1280, height: 800 },
      });
      expect(lastNavigated()).toEqual({
        url: `${origin}/first`,
        title: 'Page /first',
        canGoBack: false,
        canGoForward: false,
        source: 'user',
      });
      expect(started).toHaveLength(1);
      expect(new URL(started[0]!.endpoint).hostname).toBe('127.0.0.1');
      expect(browserState(events())).toMatchObject({ open: true, url: `${origin}/first` });
    });

    it('goes back and forward for the user and reports what the buttons can do', async () => {
      await navigate('/second');
      await waitFor(() => lastNavigated()?.url === `${origin}/second`, 'the second page');
      expect(lastNavigated()).toMatchObject({ canGoBack: true, canGoForward: false });
      expect(await h.server.browser(sessionId, { op: 'back' })).toEqual({ status: 'ok' });
      await waitFor(() => lastNavigated()?.url === `${origin}/first`, 'back');
      expect(lastNavigated()).toMatchObject({
        canGoBack: false,
        canGoForward: true,
        source: 'user',
      });
      expect(await h.server.browser(sessionId, { op: 'forward' })).toEqual({ status: 'ok' });
      await waitFor(() => lastNavigated()?.url === `${origin}/second`, 'forward');
      expect(await h.server.browser(sessionId, { op: 'reload' })).toEqual({ status: 'ok' });
    });

    it('reports a post-load title change in one more event', async () => {
      const url = `${origin}/retitle`;
      const titles = () =>
        h.storage
          .ofType(sessionId, 'browser.navigated')
          .filter((event) => event.payload.url === url)
          .map((event) => event.payload.title);
      expect(await navigate('/retitle')).toEqual({ status: 'ok' });
      await waitFor(() => titles().includes('Before'), 'the initial title');
      // Keep the title change separate from the event reporting the navigation.
      releaseTitle();
      await waitFor(() => titles().includes('After'), 'the new title');
      expect(lastNavigated()).toMatchObject({ url, title: 'After', source: 'user' });
      expect(titles()).toEqual(['Before', 'After']);
    });

    it('answers navigation_failed for a page that never answers and for a host that does not exist', async () => {
      const hung = await navigate('/hang');
      expect(hung).toMatchObject({ status: 'error', error: { code: 'navigation_failed' } });
      // Chromium asks the resolver, even for `.invalid` (RFC 6761): see NAVIGATION_MS.
      const missing = await h.server.browser(
        sessionId,
        { op: 'navigate', url: 'http://no-such-host.invalid/' },
        NAVIGATION_MS + 5000,
      );
      expect(missing).toMatchObject({ status: 'error', error: { code: 'navigation_failed' } });
      if (missing.status === 'error')
        expect(missing.error.message).toContain('ERR_NAME_NOT_RESOLVED');
      // The browser is still usable.
      expect(await navigate('/after-failures')).toEqual({ status: 'ok' });
    });

    it('removes a known secret from the address in the event and in the frames', async () => {
      const streamId = randomUUID();
      expect(await h.server.browser(sessionId, { op: 'screencast_start', streamId })).toEqual({
        status: 'ok',
      });
      await navigate(`/keys?token=${SECRET}`);
      await waitFor(() => lastNavigated()?.url.includes('/keys') === true, 'the page');
      expect(lastNavigated()?.url).toBe(`${origin}/keys?token=[redacted]`);
      await waitFor(
        () => frameMetas().some((meta) => meta.url.includes('/keys')),
        'a frame of the page',
        FRAME_WAIT_MS,
      );
      await h.server.browser(sessionId, { op: 'screencast_stop', streamId });
      expect(JSON.stringify(frameMetas())).not.toContain(SECRET);
      expect(JSON.stringify(events())).not.toContain(SECRET);
      expect(frameMetas().at(-1)?.url).toBe(`${origin}/keys?token=[redacted]`);
    });

    it('sends the current picture of a still page once, as a JPEG the viewer can decode', async () => {
      await navigate('/still');
      await waitFor(() => lastNavigated()?.url === `${origin}/still`, 'the page');
      await delay(500);
      h.server.binaryFrames.length = 0;
      const streamId = randomUUID();
      expect(await h.server.browser(sessionId, { op: 'screencast_start', streamId })).toEqual({
        status: 'ok',
      });
      await waitFor(() => h.server.binaryFrames.length >= 1, 'the first frame', FRAME_WAIT_MS);
      await delay(700);
      // A page that does not change costs no more frames.
      expect(h.server.binaryFrames.length).toBeLessThanOrEqual(2);
      const { meta, image } = decodeBrowserFrame(h.server.binaryFrames[0]!);
      expect(meta).toMatchObject({
        sessionId,
        streamId,
        seq: 1,
        format: 'jpeg',
        viewport: { width: 1280, height: 800 },
        url: `${origin}/still`,
        title: 'Page /still',
      });
      expect(Math.abs(Date.parse(meta.ts) - Date.now())).toBeLessThan(60_000);
      // JPEG: starts with FF D8 FF, ends with FF D9.
      expect([...image.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
      expect([...image.subarray(-2)]).toEqual([0xff, 0xd9]);
      expect(image.byteLength).toBe(meta.size);
      await h.server.browser(sessionId, { op: 'screencast_stop', streamId });
      await delay(300);
      h.server.binaryFrames.length = 0;
      await navigate('/after-stop');
      await delay(500);
      // No stream: not one binary frame, whatever the page does.
      expect(h.server.binaryFrames).toEqual([]);
    });

    it('stays within the frame rate and size on a page that repaints 60 times a second', async () => {
      await navigate('/moving');
      await waitFor(() => lastNavigated()?.url === `${origin}/moving`, 'the page');
      h.server.binaryFrames.length = 0;
      const streamId = randomUUID();
      expect(await h.server.browser(sessionId, { op: 'screencast_start', streamId })).toEqual({
        status: 'ok',
      });
      await waitFor(() => h.server.binaryFrames.length >= 1, 'the first frame', FRAME_WAIT_MS);
      const windowMs = 2000;
      await delay(windowMs);
      await h.server.browser(sessionId, { op: 'screencast_stop', streamId });
      const metas = frameMetas();
      const perSecond = metas.length / (windowMs / 1000);
      const sizes = metas.map((meta) => meta.size).sort((a, b) => a - b);
      console.info(
        `measured on this machine: ${perSecond.toFixed(1)} frames/s, ${sizes[0]}..${sizes.at(-1)} bytes (median ${sizes[Math.floor(sizes.length / 2)]}) at 1280x800, quality 70`,
      );
      // It moves: more than the first picture (how many depends on how busy the
      // machine is); and never above the protocol's rate.
      expect(metas.length).toBeGreaterThanOrEqual(3);
      expect(perSecond).toBeLessThanOrEqual(1000 / BROWSER_FRAME_MIN_INTERVAL_MS + 1);
      expect(metas.map((meta) => meta.seq)).toEqual(metas.map((_, index) => index + 1));
      expect(sizes.at(-1)).toBeLessThanOrEqual(MAX_BROWSER_FRAME_BYTES);
      const times = h.server.binaryFrames.map((frame) =>
        Date.parse(decodeBrowserFrame(frame).meta.ts),
      );
      expect([...times].sort((a, b) => a - b)).toEqual(times);
    });

    it('lets the agent drive it with the orch-browser command, and shows it is browsing', async () => {
      const before = events().length;
      const prompt = promptCommand(sessionId, 'browse');
      h.server.sendCommand(prompt);
      await waitFor(
        () =>
          events()
            .slice(before)
            .some((event) => event.type === 'turn.completed'),
        'the browsing turn',
        40_000,
      );
      const turn = events().slice(before);
      const results = turn.filter((event) => event.type === 'tool.result');
      const calls = turn.filter((event) => event.type === 'tool.call');
      expect(calls.map((event) => (event.payload.input as { command: string }).command)).toEqual([
        expect.stringMatching(/^orch-browser open http:\/\/127\.0\.0\.1:\d+\/$/),
        'orch-browser text h1',
        "orch-browser type '#name' sandbox",
        "orch-browser click '#greet'",
        "orch-browser text '#out'",
        "orch-browser click 'text=Next page'",
        expect.stringMatching(/^orch-browser screenshot /),
        'orch-browser status',
      ]);
      expect(results.map((event) => event.payload.status)).toEqual(calls.map(() => 'completed'));
      const outputs = results.map((event) => event.payload.output);
      expect(outputs[1]).toContain('Served from the sandbox');
      // The page's own script ran on a real click, with the text really typed.
      expect(outputs[4]).toContain('Hello, sandbox!');
      expect(outputs[5]).toContain('(Fake agent page: done)');
      expect(outputs[6]).toMatch(
        /Screenshot of http:\/\/127\.0\.0\.1:\d+\/done \(\d+ bytes, PNG\)/,
      );
      expect(outputs[7]).toContain('Back: yes, forward: no');

      const browsing = turn.filter((event) => event.type === 'browser.agent_browsing');
      const turnId = turn.find((event) => event.type === 'turn.started')?.payload.turnId;
      expect(browsing.map((event) => event.payload)).toEqual([
        { active: true, turnId },
        { active: false, turnId },
      ]);
      // Off before the turn ends.
      const order = turn.map((event) => event.type);
      expect(order.lastIndexOf('browser.agent_browsing')).toBeLessThan(
        order.indexOf('turn.completed'),
      );
      // At most one browser.navigated a second: the last page may be reported after the turn.
      await waitFor(() => lastNavigated()?.title === 'Fake agent page: done', 'the last page');
      expect(lastNavigated()).toMatchObject({ source: 'agent', canGoBack: true });
      expect(browserState(events())).toMatchObject({ open: true, agentBrowsing: false });
      expect(started).toHaveLength(1);
    });

    it('follows a link that opens another tab, and shows that page', async () => {
      await navigate('/tab');
      await waitFor(() => lastNavigated()?.url === `${origin}/tab`, 'the page with the link');
      const streamId = randomUUID();
      await h.server.browser(sessionId, { op: 'screencast_start', streamId });
      await waitFor(
        () => frameMetas().some((meta) => meta.url === `${origin}/tab`),
        'a frame of the first tab',
      );
      // The agent's command, as a program, clicks the link with the mouse.
      const clicked = await execFileAsync(bundles.cli, ['click', '#tab'], {
        env: {
          ...process.env,
          ORCH_RUNNER_SOCKET: toolPaths(h.dataDir).socketPath,
          ORCH_SESSION_ID: sessionId,
        },
      });
      expect(clicked.stdout).toContain('Clicked "Open in a new tab"');
      await waitFor(() => lastNavigated()?.url === `${origin}/still`, 'the page of the new tab');
      expect(lastNavigated()).toMatchObject({ title: 'Page /still', source: 'agent' });
      // The pictures are those of the new tab now.
      await waitFor(() => frameMetas().at(-1)?.url === `${origin}/still`, 'a frame of the new tab');
      await h.server.browser(sessionId, { op: 'screencast_stop', streamId });
      expect(started).toHaveLength(1);
    });

    it('closes the browser when the session is detached, without a browser.closed event', async () => {
      const other = randomUUID();
      await h.attach(other);
      expect(await navigate('/other', other)).toEqual({ status: 'ok' });
      await waitFor(() => lastNavigated(other) !== undefined, 'the page of the other session');
      const browser = started.at(-1)!;
      expect(started).toHaveLength(2);
      expect(alive(browser.pid)).toBe(true);
      h.server.sendCommand({
        kind: 'session.detach',
        commandId: randomUUID(),
        sessionId: other,
        reason: 'stop_requested',
      });
      await waitFor(
        () => h.storage.ofType(other, 'session.detached').length === 1,
        'session.detached',
      );
      expect(events(other).at(-1)?.type).toBe('session.detached');
      expect(browserEvents(other).map((event) => event.type)).toEqual([
        'browser.opened',
        'browser.navigated',
      ]);
      await waitFor(() => !alive(browser.pid), 'the browser process to exit');
      expect(existsSync(browser.profileDir)).toBe(false);
      expect(browserState(events(other)).open).toBe(false);
      // The detached session has no browser anymore; the first session keeps its own.
      expect(await navigate('/again', other)).toMatchObject({
        status: 'error',
        error: { code: 'browser_unavailable' },
      });
      expect(alive(started[0]!.pid)).toBe(true);
    });
  },
);

describe.skipIf(executable === null)(
  'a link that stalls',
  { timeout: REAL_BROWSER_TEST_TIMEOUT_MS },
  () => {
    it('holds one picture, does not freeze the browser, and shows the latest when the link frees', async () => {
      const pages = await servePages();
      const origin = `http://127.0.0.1:${(pages.address() as AddressInfo).port}`;
      const dataDir = await mkdtemp(join(tmpdir(), 'orch-browser-stall-'));
      const sent: BrowserFrameMeta[] = [];
      const link = { buffered: 0 };
      // The manager alone, so the test decides how full the link is.
      const manager = new BrowserManager({
        dataDir,
        config: { executable, noSandbox, idleCloseMs: 600_000 },
        sink: {
          bufferedBytes: () => link.buffered,
          send: (frame) => {
            sent.push(decodeBrowserFrame(frame).meta);
            return true;
          },
        },
        log: testLog,
      });
      const sessionId = randomUUID();
      const ask = (request: BrowserRequest) =>
        manager.handle({ type: 'browser.request', requestId: randomUUID(), sessionId, request });
      try {
        await manager.start();
        manager.bind(sessionId, {
          emit: () => Promise.resolve(true),
          turnId: () => null,
          attached: () => true,
        });
        expect(await ask({ op: 'navigate', url: `${origin}/moving` })).toEqual({ status: 'ok' });
        await ask({ op: 'screencast_start', streamId: randomUUID() });
        await waitFor(() => sent.length >= 5, 'frames before the stall', 30_000);

        // Two seconds with a full link: nothing is sent, and nothing is queued.
        link.buffered = 10 * 1024 * 1024;
        await delay(200);
        const before = sent.length;
        await delay(2000);
        expect(sent.length).toBe(before);
        link.buffered = 0;
        const freedAt = Date.now();

        await waitFor(() => sent.length >= before + 5, 'frames after the link freed', 20_000);
        const after = sent.slice(before);
        // The first picture sent is the latest the browser produced, a moment
        // before the link freed. A browser frozen by the picture that waited
        // unacknowledged would only have one from the start of the stall.
        expect(Date.parse(after[0]!.ts)).toBeGreaterThan(freedAt - 1000);
        // Nothing was sent meanwhile: seq goes on without a gap.
        expect(after[0]!.seq).toBe(sent[before - 1]!.seq + 1);
        expect(after.map((frame) => frame.seq)).toEqual(
          after.map((_, index) => after[0]!.seq + index),
        );
        // And the stream is back: five frames, each a new picture.
        const times = after.slice(0, 5).map((frame) => Date.parse(frame.ts));
        expect([...times].sort((a, b) => a - b)).toEqual(times);
        expect(new Set(times).size).toBe(5);
      } finally {
        await manager.close();
        pages.close();
        pages.closeAllConnections();
        await rm(dataDir, { recursive: true, force: true });
      }
    });
  },
);

describe.skipIf(executable === null)(
  'a runner that dies',
  { timeout: REAL_BROWSER_TEST_TIMEOUT_MS },
  () => {
    let h: Harness;
    let bundles: Bundles;
    let child: ChildProcess | null = null;

    beforeAll(async () => {
      bundles = await buildBundles();
      h = await Harness.create();
    }, BUNDLE_HOOK_TIMEOUT_MS);

    afterAll(async () => {
      child?.kill('SIGKILL');
      // Unset when the set-up failed before making them: its error is the one reported.
      const made: { h?: Harness; bundles?: Bundles } = { h, bundles };
      await made.h?.cleanup();
      await made.bundles?.cleanup();
    });

    it('takes its browser with it, even when it is killed', async () => {
      // The real bundle, as the sandbox runs it, with its configuration in the environment.
      let log = '';
      child = spawn(process.execPath, [bundles.runner], {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
          ORCH_SERVER_URL: h.server.url,
          ORCH_SANDBOX_ID: h.sandboxId,
          ORCH_RUNNER_TOKEN: TOKEN,
          ORCH_DATA_DIR: h.dataDir,
          ORCH_BROWSER_EXECUTABLE: executable ?? '',
          ...(noSandbox ? { ORCH_BROWSER_NO_SANDBOX: '1' } : {}),
        },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => (log += chunk));
      await waitFor(() => h.storage.hellos.length === 1, 'the runner process to say hello', 60_000);
      expect(h.storage.hellos[0]?.capabilities).toContain('browser');
      const sessionId = randomUUID();
      await h.attach(sessionId);
      expect(
        await h.server.browser(sessionId, { op: 'navigate', url: 'http://127.0.0.1:9/' }, 60_000),
      ).toMatchObject({ status: 'error', error: { code: 'navigation_failed' } });
      const pid = Number(/"msg":"Browser started".*?"pid":(\d+)/.exec(log)?.[1]);
      expect(pid).toBeGreaterThan(0);
      expect(alive(pid)).toBe(true);
      // Not a graceful stop: nothing in the runner gets to run.
      child.kill('SIGKILL');
      await waitFor(() => !alive(pid), 'the browser to exit after its runner was killed', 30_000);
      // The runner token never appears in what the runner logs.
      expect(log).not.toContain(TOKEN);
    });
  },
);
