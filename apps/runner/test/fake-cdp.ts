/**
 * A small fake of a browser's DevTools endpoint, for tests that must not
 * depend on an installed browser. It implements the commands the runner
 * sends (targets, navigation, history, screencast, input, evaluate) on a real
 * WebSocket, and lets a test make the "browser" misbehave: never answer a
 * navigation, produce a picture too large, open a page by itself, crash.
 *
 * It is not a browser: nothing is rendered and no network request is made.
 * `browser-real.test.ts` runs the same module against a real Chromium when
 * one is installed.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as schedule } from 'node:timers';
import { WebSocket, WebSocketServer } from 'ws';
import type { BrowserLauncher } from '../src/browser/launcher.js';

interface FakePage {
  targetId: string;
  session: string;
  history: { id: number; url: string; title: string }[];
  index: number;
}

/** A recorded `Page.startScreencast`. */
export interface CastParams {
  session: string;
  format: string;
  quality: number;
  maxWidth: number;
  maxHeight: number;
}

/** First bytes of a JPEG, so a fake picture looks like one. */
const JPEG_MAGIC = [0xff, 0xd8, 0xff, 0xe0];

export class FakeCdpBrowser {
  /** Times the launcher started a "process", and stopped one. */
  launches = 0;
  stops = 0;
  /** Options of every launch. */
  readonly launchOptions: { executable: string; noSandbox: boolean }[] = [];
  /** Every command received, in order. */
  readonly commands: { method: string; params: Record<string, unknown>; sessionId?: string }[] = [];
  /** Screencasts started, and screencast frames acknowledged. */
  readonly casts: CastParams[] = [];
  castStops = 0;
  acks = 0;
  /** Size of the pictures the fake produces. */
  frameBytes = 2000;
  /** Value of `Runtime.evaluate` for an expression; `document.readyState` is `complete` by default. */
  evaluate: (expression: string) => unknown = () => undefined;
  /** Hosts whose navigation never answers, and hosts that fail. */
  readonly slowHosts = new Set(['slow.test']);
  readonly failingHosts = new Set(['down.test']);
  /** When true, launching fails. */
  failLaunch = false;
  /** A history command answers but its navigation has yet to commit. */
  holdHistoryCommit = false;
  /** A reload begins but has yet to commit. */
  holdReloadCommit = false;
  /** The browser does not acknowledge the stop command. */
  holdStopLoading = false;
  /** Delay before answering a history query. */
  historyReadDelayMs = 0;
  /** Commands the browser refuses a number of times, as a real one does during a navigation. */
  readonly refuse = new Map<string, number>();

  private pages: FakePage[] = [];
  private socket: WebSocket | null = null;
  private casting: string | null = null;
  private discover = false;
  private nextId = 0;
  private frameNumber = 0;
  private exit: ((how: string) => void) | null = null;

  private constructor(
    private readonly http: Server,
    private readonly wss: WebSocketServer,
  ) {}

  static async start(): Promise<FakeCdpBrowser> {
    const http = createServer();
    const wss = new WebSocketServer({ server: http });
    const browser = new FakeCdpBrowser(http, wss);
    wss.on('connection', (socket) => {
      browser.socket = socket;
      socket.on('message', (data) => {
        browser.onCommand(JSON.parse((data as Buffer).toString('utf8')) as Command);
      });
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    return browser;
  }

  get endpoint(): string {
    return `ws://127.0.0.1:${(this.http.address() as AddressInfo).port}/devtools/browser/fake`;
  }

  /** The launcher to give the runner: each launch is a fresh "browser" with one empty page. */
  get launcher(): BrowserLauncher {
    return (options) => {
      if (this.failLaunch) return Promise.reject(new Error('The fake browser does not start'));
      this.launches += 1;
      this.launchOptions.push({ executable: options.executable, noSandbox: options.noSandbox });
      this.pages = [];
      this.casting = null;
      this.discover = false;
      this.newPage('about:blank');
      const exited = new Promise<string>((resolve) => {
        this.exit = resolve;
      });
      return Promise.resolve({
        endpoint: this.endpoint,
        pid: 0,
        profileDir: '',
        exited,
        stop: () => {
          this.stops += 1;
          this.socket?.close();
          this.exit?.('exited (SIGTERM)');
          return Promise.resolve();
        },
      });
    };
  }

  /** Commands of one method. */
  sent(method: string): Record<string, unknown>[] {
    return this.commands.filter((c) => c.method === method).map((c) => c.params);
  }

  /** The page shown is the last one created. */
  private get current(): FakePage {
    const page = this.pages.at(-1);
    if (page === undefined) throw new Error('The fake browser has no page');
    return page;
  }

  /** Makes the browser produce one more picture, as a page that repaints would. */
  paint(bytes = this.frameBytes): void {
    if (this.casting === null) return;
    this.frameNumber += 1;
    const image = Buffer.alloc(bytes, 0x41);
    Buffer.from(JPEG_MAGIC).copy(image);
    this.event(
      'Page.screencastFrame',
      {
        data: image.toString('base64'),
        metadata: { timestamp: Date.now() / 1000 },
        sessionId: this.frameNumber,
      },
      this.casting,
    );
  }

  /** The page navigates by itself (a link, a script, a redirect). */
  pageNavigates(url: string, title = `Title of ${url}`): void {
    this.commit(this.current, url, title, true);
  }

  /** The displayed document moves to another fragment. */
  pageFragment(url: string): void {
    const page = this.current;
    this.event('Page.navigatedWithinDocument', { frameId: page.targetId, url }, page.session);
  }

  /**
   * The page changes its title without navigating.
   *
   * @param title - New title.
   * @param announce - False to leave it unannounced, as Chromium sometimes
   *   does: only the navigation history shows it.
   */
  pageRetitles(title: string, announce = true): void {
    const page = this.current;
    const entry = page.history[page.index];
    if (entry === undefined) return;
    entry.title = title;
    if (announce) this.event('Target.targetInfoChanged', { targetInfo: this.info(page) });
  }

  /** The page opens another page (a link in a new tab). */
  popup(url: string): void {
    const page = this.newPage(url);
    if (this.discover) this.event('Target.targetCreated', { targetInfo: this.info(page) });
  }

  /** The browser process dies. */
  crash(): void {
    this.socket?.terminate();
    this.exit?.('exited (SIGSEGV)');
  }

  async close(): Promise<void> {
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
    await new Promise<void>((resolve) => {
      this.http.close(() => {
        resolve();
      });
      this.http.closeAllConnections();
    });
  }

  private newPage(url: string): FakePage {
    this.nextId += 1;
    const page: FakePage = {
      targetId: `target-${this.nextId}`,
      session: `session-${this.nextId}`,
      history: [{ id: 1, url, title: url === 'about:blank' ? '' : `Title of ${url}` }],
      index: 0,
    };
    this.pages.push(page);
    return page;
  }

  private info(page: FakePage): Record<string, unknown> {
    const entry = page.history[page.index];
    return { targetId: page.targetId, type: 'page', url: entry?.url, title: entry?.title };
  }

  private event(method: string, params: Record<string, unknown>, sessionId?: string): void {
    this.socket?.send(JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) }));
  }

  /** Records a committed navigation and announces it like a browser does. */
  private commit(
    page: FakePage,
    url: string,
    title: string,
    push: boolean,
    loaderId = `loader-${++this.nextId}`,
  ): string {
    if (push) {
      page.history = page.history.slice(0, page.index + 1);
      page.history.push({ id: page.history.length + 1, url, title });
      page.index = page.history.length - 1;
    }
    this.event(
      'Page.frameNavigated',
      { frame: { id: page.targetId, loaderId, url } },
      page.session,
    );
    this.event('Target.targetInfoChanged', { targetInfo: this.info(page) });
    return loaderId;
  }

  private onCommand(command: Command): void {
    const { id, method, sessionId } = command;
    const params = command.params ?? {};
    this.commands.push({ method, params, ...(sessionId === undefined ? {} : { sessionId }) });
    const reply = (result: Record<string, unknown> = {}): void => {
      this.socket?.send(JSON.stringify({ id, result }));
    };
    const page = this.pages.find((candidate) => candidate.session === sessionId);
    const refusals = this.refuse.get(method) ?? 0;
    if (refusals > 0) {
      this.refuse.set(method, refusals - 1);
      this.socket?.send(
        JSON.stringify({ id, error: { message: 'Not attached to an active page' } }),
      );
      return;
    }
    switch (method) {
      case 'Target.getTargets':
        reply({ targetInfos: this.pages.map((p) => this.info(p)) });
        return;
      case 'Target.createTarget': {
        const created = this.newPage(params.url as string);
        reply({ targetId: created.targetId });
        if (this.discover) this.event('Target.targetCreated', { targetInfo: this.info(created) });
        return;
      }
      case 'Target.attachToTarget': {
        const target = this.pages.find((p) => p.targetId === params.targetId);
        if (target === undefined) {
          this.socket?.send(JSON.stringify({ id, error: { message: 'No target with given id' } }));
          return;
        }
        reply({ sessionId: target.session });
        return;
      }
      case 'Target.setDiscoverTargets':
        this.discover = true;
        reply();
        for (const p of this.pages)
          this.event('Target.targetCreated', { targetInfo: this.info(p) });
        return;
      case 'Target.closeTarget': {
        this.pages = this.pages.filter((p) => p.targetId !== params.targetId);
        reply({ success: true });
        this.event('Target.targetDestroyed', { targetId: params.targetId });
        return;
      }
      case 'Page.navigate': {
        if (page === undefined) return;
        const url = params.url as string;
        const host = URL.parse(url)?.hostname ?? '';
        if (this.slowHosts.has(host)) return;
        if (this.failingHosts.has(host)) {
          const loaderId = this.commit(page, url, host, true);
          reply({ frameId: page.targetId, loaderId, errorText: 'net::ERR_NAME_NOT_RESOLVED' });
          return;
        }
        const loaderId = this.commit(page, url, `Title of ${url}`, true);
        reply({ frameId: page.targetId, loaderId });
        return;
      }
      case 'Page.getNavigationHistory':
        if (page === undefined) return;
        if (this.historyReadDelayMs === 0)
          reply({ currentIndex: page.index, entries: page.history });
        else
          schedule(() => {
            reply({ currentIndex: page.index, entries: page.history });
          }, this.historyReadDelayMs).unref();
        return;
      case 'Page.navigateToHistoryEntry': {
        if (page === undefined) return;
        const index = page.history.findIndex((entry) => entry.id === params.entryId);
        reply();
        if (index === -1 || this.holdHistoryCommit) return;
        page.index = index;
        const entry = page.history[index];
        this.commit(page, entry?.url ?? '', entry?.title ?? '', false);
        return;
      }
      case 'Page.reload': {
        if (page === undefined) return;
        const entry = page.history[page.index];
        const loaderId = `loader-${++this.nextId}`;
        this.event(
          'Page.frameStartedNavigating',
          { frameId: page.targetId, navigationType: 'reload', loaderId },
          page.session,
        );
        reply();
        if (!this.holdReloadCommit)
          this.commit(page, entry?.url ?? '', entry?.title ?? '', false, loaderId);
        return;
      }
      case 'Page.stopLoading':
        if (!this.holdStopLoading) reply();
        return;
      case 'Page.startScreencast':
        if (page === undefined) return;
        this.casting = page.session;
        this.casts.push({
          session: page.session,
          format: params.format as string,
          quality: params.quality as number,
          maxWidth: params.maxWidth as number,
          maxHeight: params.maxHeight as number,
        });
        reply();
        // A browser sends the current picture first.
        this.paint();
        return;
      case 'Page.stopScreencast':
        this.castStops += 1;
        if (this.casting === sessionId) this.casting = null;
        reply();
        return;
      case 'Page.screencastFrameAck':
        this.acks += 1;
        reply();
        return;
      case 'Page.captureScreenshot':
        reply({ data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64') });
        return;
      case 'Runtime.evaluate': {
        const expression = params.expression as string;
        const value = expression === 'document.readyState' ? 'complete' : this.evaluate(expression);
        if (value instanceof Error) {
          reply({ result: {}, exceptionDetails: { exception: { description: value.message } } });
          return;
        }
        reply({ result: { value } });
        return;
      }
      default:
        // Page.enable, Emulation.*, Input.*, Browser.setDownloadBehavior, …
        reply();
    }
  }
}

interface Command {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}
