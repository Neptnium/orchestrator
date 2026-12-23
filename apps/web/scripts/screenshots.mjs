#!/usr/bin/env node
// Screenshot harness for web pull requests (see apps/web/README.md, "Screenshots").
//
// Builds the app with the dev-only routes, serves it with `vite preview` on a
// free port with the security headers of the deployed server (the same
// function: a page is shown as its Content-Security-Policy allows it),
// answers /api/* from the typed fixtures in test/fixtures/v2 (no
// server, no network), and writes PNGs of every discovered shot at
// 1440 × 940 and 390 × 844. It also shoots the design file each shot names
// (`mockup`, in docs/design/v2/preview) at the same viewport, for
// side-by-side comparison, and any other mockup given with --mockup.
//
//   pnpm --filter @app/web screenshots -- [options]
//     --out <dir>              output directory (default: <tmp>/orch-web-shots)
//     --only <name>            only this shot (repeatable)
//     --viewport <name>        desktop or mobile (repeatable; default: both)
//     --mockup <file.html>     also shoot this mockup (repeatable); a bare file
//                              name is looked up in docs/design/v2/preview
//     --mockup-viewport <v>    desktop, mobile or both (default: from the file
//                              name, mobile when it contains "Mobile")
//     --no-mockups             skip the shots' own mockups
//     --no-app                 skip the app shots (mockups only)
//     --scale <n>              device scale factor (default: 1)
//
// Exits with 1 when an app page or a mockup throws.
//
// Never run by `pnpm test` or CI: it needs Chromium
// (`pnpm --filter @app/web exec playwright install chromium`).

// installMockEventSource and the settle callback run inside the page.
/* global window, document, requestAnimationFrame */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { build, preview } from 'vite';
import { importAppModule } from './load-app-module.ts';

const appDir = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = path.resolve(appDir, '../..');
const configFile = path.join(appDir, 'vite.config.ts');

const { MOCKUP_DIR, SHOTS, VIEWPORTS } = (await importAppModule('scripts/shots.ts')).module;
const {
  FIXTURE_NOW,
  eventStreams,
  mockApiResponse,
  projectStreams,
  sessionStreams,
  updateMockScenario,
} = (await importAppModule('test/fixtures/v2/index.ts')).module;

// The headers `apps/server/src/server.ts` sends, from the function it calls.
const { securityHeaders } = (
  await importAppModule('../../packages/protocol/src/content-security-policy.ts')
).module;

/** CSP source of session preview frames here: no shot frames a preview. */
const PREVIEW_FRAME_SOURCE = 'http://*.preview.localhost';

/**
 * Sends the deployed server's security headers from the preview server, so
 * that a shot shows what the policy allows and nothing it would refuse.
 *
 * @returns The Vite plugin.
 */
function securityHeadersPlugin() {
  return {
    name: 'orch-shots-security-headers',
    configurePreviewServer(server) {
      server.middlewares.use((request, response, next) => {
        const { pathname } = new URL(request.url ?? '/', 'http://127.0.0.1');
        const headers = securityHeaders(
          { method: request.method ?? 'GET', path: pathname },
          PREVIEW_FRAME_SOURCE,
        );
        for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
        next();
      });
    },
  };
}

/** A map tile drawn here: a flat ground with a faint grid, instead of OpenStreetMap's. */
const LOCAL_TILE =
  '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256">' +
  '<rect width="256" height="256" fill="#e9e6df"/>' +
  '<path d="M0 0H256M0 0V256M128 0V256M0 128H256" stroke="#d6d2c8" stroke-width="1" fill="none"/></svg>';

/**
 * Draws the image GitHub's image proxy would serve for a fixture: the address
 * holds the image's own address in hex, which says its size and text.
 *
 * @param url - Address on the image proxy.
 * @returns An SVG, or null for an image the fixture means to be broken.
 */
function localProxiedImage(url) {
  const hex = new URL(url).pathname.split('/').pop() ?? '';
  const source = Buffer.from(hex, 'hex').toString('utf8');
  if (source === '' || source.includes('introuvable')) return null;
  if (source.includes('shields.io')) {
    return (
      '<svg xmlns="http://www.w3.org/2000/svg" width="78" height="20">' +
      '<rect width="43" height="20" fill="#555"/><rect x="43" width="35" height="20" fill="#4c1"/>' +
      '<g fill="#fff" font-family="Verdana,sans-serif" font-size="11">' +
      '<text x="6" y="14">status</text><text x="49" y="14">test</text></g></svg>'
    );
  }
  const size = /(\d+)x(\d+)/.exec(source);
  const [width, height] = size === null ? [300, 150] : [Number(size[1]), Number(size[2])];
  const colors = /\/([0-9a-f]{3,6})\/([0-9a-f]{3,6})\/png/i.exec(source);
  const label = /text=(\w+)/.exec(source)?.[1] ?? `${width} × ${height}`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<rect width="100%" height="100%" fill="#${colors?.[1] ?? 'ddd'}"/>` +
    `<text x="50%" y="50%" fill="#${colors?.[2] ?? '999'}" font-family="Helvetica,Arial,sans-serif" ` +
    `font-weight="700" font-size="${Math.round(height * 0.4)}" text-anchor="middle" ` +
    `dominant-baseline="central">${label}</text></svg>`
  );
}

/** Font files used to answer the mockups' Google Fonts requests offline. */
const LOCAL_FONTS = {
  'inter-latin.woff2': '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2',
  'inter-latin-ext.woff2': '@fontsource-variable/inter/files/inter-latin-ext-wght-normal.woff2',
  'mono-latin.woff2':
    '@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2',
  'mono-latin-ext.woff2':
    '@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-ext-wght-normal.woff2',
};

/** Stylesheet served instead of fonts.googleapis.com, pointing at {@link LOCAL_FONTS}. */
const LOCAL_FONT_CSS = [
  ['Inter', '100 900', 'inter-latin.woff2', 'U+0000-00FF,U+0131,U+0152-0153,U+2000-206F,U+20AC'],
  ['Inter', '100 900', 'inter-latin-ext.woff2', 'U+0100-02BA,U+1E00-1E9F,U+2C60-2C7F'],
  ['JetBrains Mono', '100 800', 'mono-latin.woff2', 'U+0000-00FF,U+0152-0153,U+2000-206F'],
  ['JetBrains Mono', '100 800', 'mono-latin-ext.woff2', 'U+0100-02BA,U+1E00-1E9F'],
]
  .map(
    ([family, weight, file, range]) =>
      `@font-face{font-family:'${family}';font-weight:${weight};font-display:block;` +
      `src:url(https://fonts.gstatic.com/orch-local/${file}) format('woff2');unicode-range:${range}}`,
  )
  .join('\n');

/**
 * Parses the command line (a leading `--` from `pnpm run` is ignored).
 *
 * @returns The options.
 */
function readOptions() {
  const args = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === '--'));
  const { values } = parseArgs({
    args,
    options: {
      out: { type: 'string', default: path.join(tmpdir(), 'orch-web-shots') },
      only: { type: 'string', multiple: true },
      viewport: { type: 'string', multiple: true },
      mockup: { type: 'string', multiple: true },
      'mockup-viewport': { type: 'string' },
      'no-mockups': { type: 'boolean', default: false },
      'no-app': { type: 'boolean', default: false },
      scale: { type: 'string', default: '1' },
    },
  });
  const viewports = values.viewport ?? Object.keys(VIEWPORTS);
  for (const name of viewports) {
    if (!(name in VIEWPORTS)) throw new Error(`Unknown viewport "${name}" (desktop, mobile)`);
  }
  const only = values.only ?? [];
  for (const name of only) {
    if (!SHOTS.some((shot) => shot.name === name)) throw new Error(`Unknown shot "${name}"`);
  }
  return {
    out: path.resolve(process.env.INIT_CWD ?? process.cwd(), values.out),
    only,
    viewports,
    mockups: values.mockup ?? [],
    mockupViewport: values['mockup-viewport'],
    shotMockups: !values['no-mockups'],
    app: !values['no-app'],
    scale: Number(values.scale),
  };
}

/**
 * Shots selected by `--only` (all of them by default).
 *
 * @param options - Command line options.
 * @returns The shots.
 */
function selectedShots(options) {
  return SHOTS.filter((shot) => options.only.length === 0 || options.only.includes(shot.name));
}

/**
 * Finds a mockup file given on the command line: as given, then relative to
 * where pnpm was started, then to the repository root, then in the design
 * previews directory.
 *
 * @param file - Path from the command line.
 * @returns Absolute path.
 */
function resolveMockup(file) {
  const candidates = [
    path.resolve(file),
    path.resolve(process.env.INIT_CWD ?? process.cwd(), file),
    path.resolve(repoRoot, file),
    path.resolve(repoRoot, MOCKUP_DIR, file),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) throw new Error(`Mockup not found: ${file}`);
  return found;
}

/**
 * File name stem of a mockup: `V2Foundations.html` gives `foundations`,
 * `V2Settings-General.html` gives `settings-general`.
 *
 * @param file - Mockup path.
 * @returns Kebab-case stem.
 */
function mockupName(file) {
  return path
    .basename(file, path.extname(file))
    .replace(/^V2/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase();
}

/**
 * Asks the OS for a free TCP port on the loopback interface.
 *
 * @returns The port.
 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => {
        resolve(port);
      });
    });
  });
}

/**
 * Replaces `window.EventSource` in the page with a stand-in that replays the
 * fixture streams and stays open, like the server's SSE endpoint: session
 * streams replay their status and events, project streams send their
 * snapshot. Runs in the browser (passed to `addInitScript`), so it must be
 * self-contained.
 *
 * @param fixtures - `sessions`: status snapshot and events per session id;
 *   `projects`: snapshot frame per project scope; `events`: feature-specific streams.
 */
function installMockEventSource(fixtures) {
  const { sessions: streams, projects, events } = fixtures;
  class MockEventSource extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    constructor(url) {
      super();
      this.url = new URL(url, window.location.href).href;
      this.withCredentials = false;
      this.readyState = MockEventSource.CONNECTING;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      const parsed = new URL(this.url);
      const id = /^\/api\/sessions\/([^/]+)\/stream$/.exec(parsed.pathname)?.[1];
      const stream = id === undefined ? undefined : streams[decodeURIComponent(id)];
      const scope = /^\/api\/projects\/([^/]+)\/stream$/.exec(parsed.pathname)?.[1];
      const snapshot = scope === undefined ? undefined : projects[decodeURIComponent(scope)];
      const frames = events[parsed.pathname];
      const after = Number(parsed.searchParams.get('after') ?? '0');
      setTimeout(() => {
        if (this.readyState === MockEventSource.CLOSED) return;
        if (frames !== undefined) {
          this.readyState = MockEventSource.OPEN;
          this.emit(new Event('open'));
          for (const { event, data } of frames) {
            this.emit(new MessageEvent(event, { data: JSON.stringify(data) }));
          }
          return;
        }
        if (snapshot !== undefined) {
          this.readyState = MockEventSource.OPEN;
          this.emit(new Event('open'));
          this.emit(new MessageEvent('snapshot', { data: JSON.stringify(snapshot) }));
          return;
        }
        if (stream === undefined) {
          this.readyState = MockEventSource.CLOSED;
          this.emit(new Event('error'));
          return;
        }
        this.readyState = MockEventSource.OPEN;
        this.emit(new Event('open'));
        this.emit(new MessageEvent('status', { data: JSON.stringify(stream.status) }));
        for (const event of stream.events) {
          if (event.seq <= after) continue;
          this.emit(
            new MessageEvent('session-event', {
              data: JSON.stringify(event),
              lastEventId: String(event.seq),
            }),
          );
        }
      }, 0);
    }
    emit(event) {
      this.dispatchEvent(event);
      const handler = this[`on${event.type}`];
      if (typeof handler === 'function') handler.call(this, event);
    }
    close() {
      this.readyState = MockEventSource.CLOSED;
    }
  }
  Object.defineProperty(window, 'EventSource', { value: MockEventSource, configurable: true });
}

/**
 * Opens a browser context for one viewport: dark colour scheme, Paris time
 * zone, fixed clock, no request leaves the machine.
 *
 * @param browser - Chromium.
 * @param viewportName - `desktop` or `mobile`.
 * @param scale - Device scale factor.
 * @returns The context.
 */
async function newContext(browser, viewportName, scale) {
  const mobile = viewportName === 'mobile';
  const context = await browser.newContext({
    viewport: VIEWPORTS[viewportName],
    deviceScaleFactor: scale,
    isMobile: mobile,
    hasTouch: mobile,
    colorScheme: 'dark',
    locale: 'en-US',
    timezoneId: 'Europe/Paris',
  });
  await context.clock.setFixedTime(new Date(FIXTURE_NOW));
  // Nothing leaves the machine. Routes registered later take precedence, so
  // the font and API routes added after this one still answer their requests.
  await context.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) =>
    route.abort('blockedbyclient'),
  );
  // The two remote things a page may show, an image of a provider document
  // (from GitHub's image proxy) and a map tile, are drawn here instead.
  await context.route(/^https:\/\/camo\.githubusercontent\.com\//, (route) => {
    const image = localProxiedImage(route.request().url());
    return image === null
      ? route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' })
      : route.fulfill({ contentType: 'image/svg+xml', body: image });
  });
  await context.route(/^https:\/\/tile\.openstreetmap\.org\//, (route) =>
    route.fulfill({ contentType: 'image/svg+xml', body: LOCAL_TILE }),
  );
  return context;
}

/**
 * Waits until a page is settled: network idle, fonts loaded, a frame painted.
 *
 * @param page - The page.
 * @param waitFor - Optional selector to wait for first.
 */
async function settle(page, waitFor) {
  if (waitFor !== undefined) await page.locator(waitFor).first().waitFor({ timeout: 15_000 });
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

/**
 * Shoots the app routes of {@link SHOTS}.
 *
 * @param browser - Chromium.
 * @param baseUrl - Preview server URL.
 * @param options - Command line options.
 * @returns Paths written and page errors seen.
 */
async function shootApp(browser, baseUrl, options) {
  const written = [];
  const errors = [];
  const sessions = sessionStreams();
  for (const shot of selectedShots(options)) {
    const viewports = (shot.viewports ?? Object.keys(VIEWPORTS)).filter((name) =>
      options.viewports.includes(name),
    );
    for (const viewportName of viewports) {
      const context = await newContext(browser, viewportName, options.scale);
      const authenticated = shot.authenticated ?? shot.mock?.authenticated ?? true;
      let scenario = { ...shot.mock, authenticated };
      await context.addInitScript(installMockEventSource, {
        sessions,
        projects: projectStreams(scenario),
        events: eventStreams(scenario),
      });
      // What the page's Content-Security-Policy refuses, read after the shot.
      await context.addInitScript(() => {
        if (window.top !== window) return;
        window.__policyViolations = [];
        document.addEventListener('securitypolicyviolation', (event) => {
          window.__policyViolations.push(`${event.effectiveDirective} ${event.blockedURI}`);
        });
      });
      if (shot.initScript !== undefined) await context.addInitScript(shot.initScript);
      for (const { path, messages, close } of shot.webSockets ?? []) {
        await context.routeWebSocket(
          (url) => url.host === new URL(baseUrl).host && url.pathname === path,
          (socket) => {
            for (const message of messages) {
              socket.send(typeof message === 'string' ? message : Buffer.from(message));
            }
            if (close === true) return socket.close();
          },
        );
      }
      await context.route(`${baseUrl}/api/**`, (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const apiRequest = {
          method: request.method(),
          pathname: url.pathname,
          origin: url.origin,
          searchParams: url.searchParams,
          body: request.postData() === null ? undefined : request.postDataJSON(),
        };
        const answer = mockApiResponse(apiRequest, scenario);
        scenario = updateMockScenario(apiRequest, answer, scenario);
        return route.fulfill({
          status: answer.status,
          contentType: answer.contentType,
          body: answer.body,
        });
      });
      if (shot.storage !== undefined) {
        // Layout preferences (collapsed sidebar...) the app reads on load.
        await context.addInitScript((entries) => {
          // The page itself: a sandboxed frame inside it has no storage.
          if (window.top !== window) return;
          for (const [key, value] of Object.entries(entries)) {
            window.localStorage.setItem(key, value);
          }
        }, shot.storage);
      }
      const page = await context.newPage();
      page.on('pageerror', (error) =>
        errors.push(`${shot.name}/${viewportName}: ${error.message}`),
      );
      page.on('console', (message) => {
        if (message.type() === 'error') {
          console.warn(`  console error (${shot.name}/${viewportName}): ${message.text()}`);
        }
      });
      await page.goto(`${baseUrl}${shot.route}`, { waitUntil: 'load' });
      await settle(page, shot.waitFor);
      for (const selector of shot.clicks ?? []) {
        await page.locator(selector).first().click();
        await settle(page, undefined);
      }
      for (const [selector, text] of shot.fills ?? []) {
        await page.locator(selector).first().fill(text);
        await settle(page, undefined);
      }
      if (shot.hover !== undefined) {
        await page.locator(shot.hover).first().hover();
        // Hover cards open after a delay (500 ms); timers run, only the date is fixed.
        await page.waitForTimeout(800);
        await settle(page, undefined);
      }
      if (shot.waitForAfter !== undefined) await settle(page, shot.waitForAfter);
      for (const violation of await page.evaluate(() => window.__policyViolations ?? [])) {
        const message = `${shot.name}/${viewportName}: policy violation: ${violation}`;
        if (shot.strictPolicy === true) errors.push(message);
        else console.warn(`  ${message}`);
      }
      const { width } = VIEWPORTS[viewportName];
      const file = path.join(options.out, `${shot.name}-${viewportName}-${width}-app.png`);
      await page.screenshot({
        path: file,
        fullPage: shot.fullPage ?? true,
        animations: 'disabled',
        caret: 'hide',
      });
      written.push(file);
      await context.close();
    }
  }
  return { written, errors };
}

/**
 * The mockups to shoot: the design file of each selected shot (named after
 * the shot, so `foundations-…-app.png` and `foundations-…-mockup.png` sort
 * together), then the files given with `--mockup`.
 *
 * @param options - Command line options.
 * @returns Absolute file, output name stem and viewports of each mockup.
 */
function mockupJobs(options) {
  const viewportsOf = (name, allowed) => {
    const preferred = options.mockupViewport ?? (/mobile/i.test(name) ? 'mobile' : 'desktop');
    const wanted = preferred === 'both' ? Object.keys(VIEWPORTS) : [preferred];
    return wanted.filter((viewport) => options.viewports.includes(viewport) && allowed(viewport));
  };
  const jobs = [];
  if (options.shotMockups) {
    for (const shot of selectedShots(options)) {
      if (shot.mockup === undefined) continue;
      const file = path.resolve(repoRoot, MOCKUP_DIR, shot.mockup);
      if (!existsSync(file)) throw new Error(`Mockup of shot "${shot.name}" not found: ${file}`);
      const allowed = (viewport) => (shot.viewports ?? Object.keys(VIEWPORTS)).includes(viewport);
      jobs.push({ file, name: shot.name, viewports: viewportsOf(shot.mockup, allowed) });
    }
  }
  for (const mockup of options.mockups) {
    const file = resolveMockup(mockup);
    const name = mockupName(file);
    if (jobs.some((job) => job.file === file && job.name === name)) continue;
    jobs.push({ file, name, viewports: viewportsOf(path.basename(file), () => true) });
  }
  return jobs;
}

/**
 * Shoots design mockups at their viewports, serving their Google Fonts
 * request from the bundled font files so nothing is downloaded.
 *
 * @param browser - Chromium.
 * @param options - Command line options.
 * @returns Paths written and page errors seen.
 */
async function shootMockups(browser, options) {
  const written = [];
  const errors = [];
  for (const { file, name, viewports } of mockupJobs(options)) {
    for (const viewportName of viewports) {
      const context = await newContext(browser, viewportName, options.scale);
      await context.route('https://fonts.googleapis.com/**', (route) =>
        route.fulfill({ contentType: 'text/css', body: LOCAL_FONT_CSS }),
      );
      await context.route('https://fonts.gstatic.com/orch-local/*', (route) => {
        const font = LOCAL_FONTS[path.basename(new URL(route.request().url()).pathname)];
        if (font === undefined) return route.abort();
        return route.fulfill({
          contentType: 'font/woff2',
          path: path.join(appDir, 'node_modules', font),
        });
      });
      const page = await context.newPage();
      // Registered before navigation: a script failing while the page loads
      // would otherwise leave a half-drawn capture and a success exit code.
      page.on('pageerror', (error) =>
        errors.push(`mockup ${path.basename(file)}/${viewportName}: ${error.message}`),
      );
      await page.goto(pathToFileURL(file).href, { waitUntil: 'load' });
      await settle(page, undefined);
      const { width } = VIEWPORTS[viewportName];
      const out = path.join(options.out, `${name}-${viewportName}-${width}-mockup.png`);
      await page.screenshot({ path: out, fullPage: true, animations: 'disabled', caret: 'hide' });
      written.push(out);
      await context.close();
    }
  }
  return { written, errors };
}

/**
 * Builds the app with dev routes into a temporary directory and serves it.
 *
 * @returns The preview server, its URL and the build directory.
 */
async function serveApp() {
  const outDir = await mkdtemp(path.join(tmpdir(), 'orch-web-shots-build-'));
  // Compiles /dev/ui in (see vite.config.ts); this build is never deployed.
  process.env.ORCH_WEB_DEV_ROUTES = '1';
  await build({
    root: appDir,
    configFile,
    logLevel: 'warn',
    build: { outDir, emptyOutDir: true },
  });
  const port = await freePort();
  const server = await preview({
    root: appDir,
    configFile,
    logLevel: 'warn',
    build: { outDir },
    plugins: [securityHeadersPlugin()],
    preview: { host: '127.0.0.1', port, strictPort: true, open: false },
  });
  return { server, baseUrl: `http://127.0.0.1:${port}`, outDir };
}

/**
 * Runs the harness.
 *
 * @returns Process exit code.
 */
async function main() {
  const options = readOptions();
  await mkdir(options.out, { recursive: true });
  const browser = await chromium.launch();
  let served;
  try {
    const written = [];
    const errors = [];
    if (options.app) {
      served = await serveApp();
      console.log(`Serving the app on ${served.baseUrl} (API mocked from test/fixtures/v2)`);
      const app = await shootApp(browser, served.baseUrl, options);
      written.push(...app.written);
      errors.push(...app.errors);
    }
    const mockups = await shootMockups(browser, options);
    written.push(...mockups.written);
    errors.push(...mockups.errors);
    for (const file of written) console.log(`  ${path.relative(options.out, file)}`);
    console.log(`${written.length} screenshot(s) in ${options.out}`);
    for (const error of errors) console.error(`page error: ${error}`);
    return errors.length === 0 ? 0 : 1;
  } finally {
    await browser.close();
    if (served !== undefined) {
      await served.server.close();
      await rm(served.outDir, { recursive: true, force: true });
    }
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(error);
    process.exitCode = 1;
  },
);
