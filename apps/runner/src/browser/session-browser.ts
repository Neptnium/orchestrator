import {
  BROWSER_AGENT_IDLE_MS,
  BROWSER_NAVIGATED_MIN_INTERVAL_MS,
  BROWSER_NAVIGATION_TIMEOUT_MS,
  BROWSER_RPC_TIMEOUT_MS,
  isBrowserNavigateUrl,
  MAX_BROWSER_TITLE_LENGTH,
  MAX_BROWSER_URL_LENGTH,
  type BrowserCloseReason,
  type BrowserCommand,
  type BrowserErrorCode,
  type BrowserNavigationSource,
  type BrowserRpcResult,
  type BrowserViewport,
  type EventBody,
} from '@app/protocol';
import { setTimeout as delay } from 'node:timers/promises';
import { errorMessage, type Logger } from '../log.js';
import { secrets } from '../secrets.js';
import { sliceText } from '../session/event-bounds.js';
import { CDP_COMMAND_TIMEOUT_MS, CdpConnection, CdpError, type CdpEvent } from './cdp.js';
import type { BrowserConfig } from './config.js';
import {
  FRAME_QUALITIES,
  FRAME_SCALES,
  FrameSender,
  type CapturedFrame,
  type FrameSink,
} from './frames.js';
import type { BrowserLauncher, BrowserProcess } from './launcher.js';

/** An event of a session's browser, before the runtime numbers it. */
export type BrowserEventBody = Extract<
  EventBody,
  { type: 'browser.opened' | 'browser.navigated' | 'browser.agent_browsing' | 'browser.closed' }
>;

/** What a session's browser needs from the session's runtime. */
export interface BrowserSessionPort {
  /**
   * Appends an event to the session's log (redacted like every event).
   *
   * @param body - The event.
   * @returns False when the runtime no longer writes (halted, storage failure).
   */
  emit(body: BrowserEventBody): Promise<boolean>;
  /**
   * The turn being run.
   *
   * @returns Its id, or null between turns.
   */
  turnId(): string | null;
  /**
   * Tells whether the session may have a browser.
   *
   * @returns True while it is attached, not detached and still writing events.
   */
  attached(): boolean;
}

/** Delays of a session's browser; the protocol's values by default. */
export interface BrowserTimings {
  /** Shortest interval between two `browser.navigated` events. */
  navigatedMinIntervalMs: number;
  /**
   * How long a change waits before it is reported, so the commit of a
   * navigation and the title that follows make one event.
   */
  navigatedSettleMs: number;
  /** How long after the agent's last tool call the indicator turns off. */
  agentIdleMs: number;
  /** How long a navigation may take to commit once the browser is open. */
  navigationTimeoutMs: number;
  /** Total budget for a user navigation that also starts Chromium. */
  coldNavigationTimeoutMs: number;
  /** How long the agent's tool waits for a page to finish loading. */
  loadTimeoutMs: number;
}

/** Production delays. */
export const DEFAULT_BROWSER_TIMINGS: Readonly<BrowserTimings> = {
  navigatedMinIntervalMs: BROWSER_NAVIGATED_MIN_INTERVAL_MS,
  navigatedSettleMs: 150,
  agentIdleMs: BROWSER_AGENT_IDLE_MS,
  navigationTimeoutMs: BROWSER_NAVIGATION_TIMEOUT_MS,
  // Leave time for the response to reach the server before its RPC expires.
  coldNavigationTimeoutMs: BROWSER_RPC_TIMEOUT_MS - 1000,
  loadTimeoutMs: 10_000,
};

/** Longest the handshake with a browser's DevTools endpoint may take, in milliseconds. */
const CDP_CONNECT_TIMEOUT_MS = 5000;

/**
 * How often to look for title changes Chromium may leave unannounced, while
 * the check runs (see `SessionBrowser.wantsTitleCheck`).
 */
const TITLE_CHECK_INTERVAL_MS = 1000;

/**
 * How long the title check keeps running after a `browser.navigated` with no
 * viewer: a page often sets its title just after it loads.
 */
const TITLE_CHECK_AFTER_REPORT_MS = 10_000;

/** Most pages one browser keeps open; the oldest is closed when a page opens one more. */
const MAX_PAGES = 8;

/**
 * How long the runner waits before it asks again for a screencast the browser
 * refused, in milliseconds. A browser refuses ("Not attached to an active
 * page") while a navigation replaces the page's process.
 */
const CAST_RETRY_MS = 250;

/** Times in a row the state of the page shown is read again after the browser could not give it. */
const MAX_REPORT_RETRIES = 5;

/** How long a same-document navigation of a user's command may take to be reported, in milliseconds. */
const USER_COMMIT_GRACE_MS = 300;

/** Everything a {@link SessionBrowser} needs. */
export interface SessionBrowserDeps {
  /** Session the browser belongs to. */
  sessionId: string;
  /** Absolute path of the Chromium binary. */
  executable: string;
  /** Browser settings. */
  config: BrowserConfig;
  /** Viewport of every page. */
  viewport: BrowserViewport;
  /** Starts the browser process. */
  launcher: BrowserLauncher;
  /** Directory the browser's temporary profile is created in. */
  profileRoot: string;
  /** Delays. */
  timings: BrowserTimings;
  /** Where frames go. */
  sink: FrameSink;
  /** The session's runtime. */
  port: BrowserSessionPort;
  /** Logger bound to the session. */
  log: Logger;
}

/** Thrown when a session's browser cannot be used: no session, or it does not start. */
export class BrowserUnavailableError extends Error {
  /**
   * Creates the error.
   *
   * @param message - Why, for the user.
   */
  constructor(message: string) {
    super(message);
    this.name = 'BrowserUnavailableError';
  }
}

/** Thrown when a script the runner ran in a page failed. */
export class PageScriptError extends Error {
  /**
   * Creates the error.
   *
   * @param message - What the page reported.
   */
  constructor(message: string) {
    super(message);
    this.name = 'PageScriptError';
  }
}

/** What a navigation did. `none`: there was nowhere to go (no history entry). */
export type NavigationOutcome =
  { status: 'ok' } | { status: 'none' } | { status: 'failed'; message: string };

/** The page a browser shows, as `browser.navigated` reports it. */
export interface ShownPage {
  /** Address of the page. */
  url: string;
  /** Title of the page; may be empty. */
  title: string;
  /** Whether the page's history has an entry before this one. */
  canGoBack: boolean;
  /** Whether the page's history has an entry after this one. */
  canGoForward: boolean;
}

/** A page of the browser the runner is attached to. */
interface PageState {
  targetId: string;
  /** DevTools session of the page. */
  session: string;
  /** Address the browser last announced for it. */
  url: string;
  /** Loader announced by the first reload start after the current command. */
  reloadLoaderId: string | null;
}

/** A running browser and what the runner knows about it. */
interface LiveBrowser {
  process: BrowserProcess;
  cdp: CdpConnection;
  /** Attached pages by target id, in opening order. */
  pages: Map<string, PageState>;
  /** Targets being attached, so one is not attached twice. */
  attaching: Set<string>;
  /** The page shown: the one the agent last acted on. */
  current: PageState;
  /** Page whose screencast runs, or null. */
  casting: PageState | null;
  /** Last picture the browser produced while a stream is started. */
  lastCaptured: CapturedFrame | null;
  /** Index in `FRAME_QUALITIES` and `FRAME_SCALES` of the pictures asked for. */
  quality: number;
  scale: number;
  /** True while the screencast restarts with other settings. */
  adjusting: boolean;
  /** Pending new attempt to start a screencast the browser refused. */
  castTimer: NodeJS.Timeout | null;
  /** Last state read from the page shown. */
  shown: ShownPage | null;
  /** Last state written as `browser.navigated`, and who caused it. */
  reported: ShownPage | null;
  /** Who started the navigation that led to the page shown. */
  source: BrowserNavigationSource;
  /** True while a user's command waits for its navigation to commit. */
  expectUser: boolean;
  /** Loader of the last navigation a user's command started, and of the last one that committed. */
  userLoaderId: string | null;
  lastCommitLoaderId: string | null;
  /** When the last `browser.navigated` was written. */
  lastReportAt: number;
  reportTimer: NodeJS.Timeout | null;
  /** Next title check; null while nobody watches and no report is recent. */
  titleCheckTimer: NodeJS.Timeout | null;
  reporting: boolean;
  reportAgain: boolean;
  /** Reads of the page's state that failed in a row. */
  reportRetries: number;
  /** Called at every committed navigation of a page's main frame. */
  commitWaiters: Set<(page: PageState, loaderId: string | null) => void>;
  /** Removes the DevTools listener. */
  off: () => void;
}

/** Result of `Page.getNavigationHistory`. */
interface NavigationHistory {
  currentIndex: number;
  entries: { id: number; url: string; title: string }[];
}

/**
 * Returns the index of the first history entry a user can go back to.
 *
 * @remarks
 * A browser starts on an empty page, which stays in the history of its first
 * tab. It is not a page somebody opened: "Back" must not lead to it, and the
 * first page opened has nothing before it.
 *
 * @param history - The page's navigation history.
 * @returns 1 when the history starts with the empty page, else 0.
 */
function firstEntry(history: NavigationHistory): number {
  return history.entries[0]?.url === 'about:blank' ? 1 : 0;
}

/** Result of `Runtime.evaluate`. */
interface EvaluateResult {
  result: { value?: unknown };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
}

/** Keys the agent's tool can press, with what the DevTools protocol needs for each. */
const KEYS: Readonly<Record<string, { code: string; keyCode: number; text?: string }>> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Space: { code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
};

/** Names of the keys {@link SessionBrowser.pressKey} accepts. */
export const BROWSER_KEYS: readonly string[] = Object.keys(KEYS);

/**
 * The browser of one session: a headless Chromium the agent drives, started
 * on demand and shown live to the session's viewers.
 *
 * @remarks
 * - **One browser, one page shown.** The page shown is the one the agent last
 *   acted on; a page that opens another (a link in a new tab) moves there.
 * - **State** goes to the session's log as `browser.opened`,
 *   `browser.navigated` (at most one per second, with the latest state),
 *   `browser.agent_browsing` and `browser.closed`.
 * - **Frames** are produced only while a stream is started (a viewer is
 *   attached), and sent the latest only ({@link FrameSender}).
 * - **Unannounced title changes** are looked for once a second only while a
 *   viewer watches, while a `browser.navigated` is pending and for a few
 *   seconds after one; the first viewer gets an immediate check. An idle
 *   browser nobody watches sends no DevTools command.
 * - **It never outlives its session or the runner**: closed without an event
 *   when the session is detached or ends, and the process itself exits when
 *   the runner does (see `launchBrowser`).
 *
 * Opening and closing are serialized; commands run on whatever page is shown
 * when they arrive, so a user's command may change the page under the agent.
 */
export class SessionBrowser {
  private live: LiveBrowser | null = null;
  /** Tail of the open and close operations. */
  private lifecycle: Promise<unknown> = Promise.resolve();
  private stream: FrameSender | null = null;
  /** Tool calls of the agent in progress. */
  private agentCalls = 0;
  /** True while the "Agent is browsing" indicator is on in the log. */
  private agentActive = false;
  private agentTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  /**
   * Creates the browser of a session; nothing starts until it is used.
   *
   * @param deps - Session, binary, settings, launcher, sink, runtime and logger.
   */
  constructor(private readonly deps: SessionBrowserDeps) {}

  /** True while a browser process runs for the session. */
  get isOpen(): boolean {
    return this.live !== null;
  }

  /**
   * Starts the browser if the session has none (`browser.opened`).
   *
   * @throws BrowserUnavailableError when the session is not attached or the
   *   browser does not start.
   */
  async open(): Promise<void> {
    await this.ensureOpen();
  }

  /**
   * Performs a command a user gave from the Browser panel.
   *
   * @remarks
   * The address is checked again here (`isBrowserNavigateUrl`): the runner
   * never trusts that the server validated it. `navigate` opens the browser
   * when the session has none; the others need one.
   *
   * @param command - The command.
   * @returns `ok`, or the protocol's error for what went wrong.
   */
  async userCommand(command: BrowserCommand): Promise<BrowserRpcResult> {
    try {
      this.touch();
      let outcome: NavigationOutcome;
      if (command.op === 'navigate') {
        if (!isBrowserNavigateUrl(command.url)) {
          return failure(
            'invalid_request',
            'Only http and https addresses without credentials can be opened',
          );
        }
        outcome = await this.navigateFromUser(command.url);
      } else {
        if (this.live === null) return failure('no_browser', 'The session has no browser open');
        outcome =
          command.op === 'reload'
            ? await this.reload('user')
            : await this.history(command.op === 'back' ? -1 : 1, 'user');
      }
      return outcome.status === 'failed'
        ? failure('navigation_failed', outcome.message)
        : { status: 'ok' };
    } catch (error) {
      if (error instanceof BrowserUnavailableError) {
        return failure('browser_unavailable', error.message);
      }
      this.deps.log.warn('Browser command failed', { op: command.op, error: errorMessage(error) });
      return failure('internal', `The browser could not do it: ${errorMessage(error)}`);
    }
  }

  /**
   * Starts sending frames under a stream id; replaces a stream already
   * started. With no browser open, frames begin when one opens.
   *
   * @param streamId - Stream id the server chose.
   */
  startStream(streamId: string): void {
    const firstViewer = this.stream === null;
    this.stream?.stop();
    this.stream = new FrameSender({
      sessionId: this.deps.sessionId,
      streamId,
      sink: this.deps.sink,
      page: () => {
        // The address as the last navigation event gave it: a picture painted
        // right after a commit is not labelled with the page before. The
        // title, read from the browser a moment later, only when it is this
        // page's.
        const live = this.live;
        const url = live?.current.url ?? '';
        const shown = live?.shown;
        const title = shown !== null && shown !== undefined && shown.url === url ? shown.title : '';
        return { url, title, viewport: this.deps.viewport };
      },
      onOversize: (bytes) => {
        this.lowerPicture(bytes);
      },
      log: this.deps.log,
    });
    this.touch();
    const live = this.live;
    if (live === null) return;
    // The title may have changed unannounced while nobody watched: read it
    // now, then keep checking while the stream lasts.
    if (firstViewer) this.detached('checking the page title', this.checkTitle(live));
    if (live.casting === live.current && live.lastCaptured !== null) {
      // The current picture first: the screencast already runs for the stream replaced.
      this.stream.offer(live.lastCaptured);
      return;
    }
    this.detached('starting the screencast', this.cast(live));
  }

  /**
   * Stops sending frames.
   *
   * @param streamId - Stream to stop; a stream that is not the current one is
   *   left alone. Absent: whatever stream is started (the connection closed).
   */
  stopStream(streamId?: string): void {
    if (this.stream === null) return;
    if (streamId !== undefined && this.stream.streamId !== streamId) return;
    this.stream.stop();
    this.stream = null;
    this.touch();
    const live = this.live;
    if (live === null) return;
    this.armTitleCheck(live);
    const page = live.casting;
    live.casting = null;
    live.lastCaptured = null;
    if (page !== null) {
      void live.cdp.send('Page.stopScreencast', {}, page.session).catch(() => undefined);
    }
  }

  /**
   * Runs one tool call of the agent: opens the browser if needed, turns the
   * "Agent is browsing" indicator on, and turns it off
   * `BrowserTimings.agentIdleMs` after the agent's last call.
   *
   * @param task - What the call does.
   * @param options - `open: false` for a call that must not start a browser.
   * @returns What `task` returned.
   * @throws BrowserUnavailableError when the browser cannot start; whatever `task` throws.
   */
  async agentCall<T>(task: () => Promise<T>, options: { open?: boolean } = {}): Promise<T> {
    if (options.open !== false) await this.ensureOpen();
    if (this.agentTimer !== null) clearTimeout(this.agentTimer);
    this.agentTimer = null;
    this.agentCalls += 1;
    this.touch();
    if (this.live !== null && !this.agentActive) {
      this.agentActive = true;
      await this.emit({
        type: 'browser.agent_browsing',
        payload: { active: true, turnId: this.deps.port.turnId() },
      });
    }
    try {
      return await task();
    } finally {
      this.agentCalls -= 1;
      this.touch();
      if (this.agentCalls === 0 && this.agentActive) {
        this.agentTimer = setTimeout(() => {
          this.agentTimer = null;
          this.detached('turning the indicator off', this.agentStopped());
        }, this.deps.timings.agentIdleMs);
        this.agentTimer.unref();
      }
    }
  }

  /**
   * Turns the "Agent is browsing" indicator off, if it is on. The runtime
   * calls it before it writes `turn.completed`.
   */
  async agentStopped(): Promise<void> {
    if (this.agentTimer !== null) clearTimeout(this.agentTimer);
    this.agentTimer = null;
    if (!this.agentActive || this.live === null) return;
    this.agentActive = false;
    await this.emit({
      type: 'browser.agent_browsing',
      payload: { active: false, turnId: this.deps.port.turnId() },
    });
  }

  /**
   * Opens an address in the page shown and waits for the navigation to commit.
   *
   * @param url - The address; a user's is validated by the caller.
   * @param by - Who asks: decides the `source` of the `browser.navigated` that follows.
   * @param timeoutMs - Remaining time to wait for the browser to answer.
   * @returns What happened.
   * @throws CdpError when the browser is gone.
   */
  async navigate(
    url: string,
    by: BrowserNavigationSource,
    timeoutMs = this.deps.timings.navigationTimeoutMs,
  ): Promise<NavigationOutcome> {
    const live = this.requireLive();
    const page = live.current;
    const seconds = Math.round(timeoutMs / 1000);
    if (by === 'user') live.expectUser = true;
    try {
      const result = await live.cdp.send<{ loaderId?: string; errorText?: string }>(
        'Page.navigate',
        { url },
        page.session,
        timeoutMs,
      );
      if (by === 'user') this.userNavigationStarted(live, result.loaderId);
      if (result.errorText !== undefined && result.errorText !== '') {
        return { status: 'failed', message: `The browser could not open it: ${result.errorText}` };
      }
      return { status: 'ok' };
    } catch (error) {
      if (by === 'user') live.expectUser = false;
      if (!(error instanceof CdpError) || error.reason === 'closed') throw error;
      if (error.reason === 'timeout') {
        void live.cdp.send('Page.stopLoading', {}, page.session).catch(() => undefined);
        return { status: 'failed', message: `The page did not answer within ${seconds} s` };
      }
      return { status: 'failed', message: `The browser refused the address: ${error.message}` };
    }
  }

  /**
   * Goes back or forward in the history of the page shown.
   *
   * @param delta - `-1` for back, `1` for forward.
   * @param by - Who asks.
   * @returns What happened; `none` when the history has no such entry.
   * @throws CdpError when the browser is gone.
   */
  async history(delta: -1 | 1, by: BrowserNavigationSource): Promise<NavigationOutcome> {
    const live = this.requireLive();
    const page = live.current;
    const timeoutMs = this.deps.timings.navigationTimeoutMs;
    const deadline = performance.now() + timeoutMs;
    let history: NavigationHistory;
    try {
      history = await live.cdp.send<NavigationHistory>(
        'Page.getNavigationHistory',
        {},
        page.session,
        timeoutMs,
      );
    } catch (error) {
      if (!(error instanceof CdpError) || error.reason !== 'timeout') throw error;
      return { status: 'failed', message: 'The browser did not provide its history in time' };
    }
    const index = history.currentIndex + delta;
    const entry = index < firstEntry(history) ? undefined : history.entries[index];
    if (entry === undefined) return { status: 'none' };
    return this.commit(live, page, by, deadline, entry.id);
  }

  /**
   * Reloads the page shown.
   *
   * @param by - Who asks.
   * @returns What happened.
   * @throws CdpError when the browser is gone.
   */
  async reload(by: BrowserNavigationSource): Promise<NavigationOutcome> {
    const live = this.requireLive();
    const page = live.current;
    return this.commit(live, page, by, performance.now() + this.deps.timings.navigationTimeoutMs);
  }

  /**
   * Waits until the page shown finished loading.
   *
   * @param timeoutMs - Longest to wait; `BrowserTimings.loadTimeoutMs` by default.
   * @returns False when it was still loading at the deadline.
   */
  async waitForLoad(timeoutMs = this.deps.timings.loadTimeoutMs): Promise<boolean> {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      try {
        if ((await this.evaluate<string>('document.readyState')) === 'complete') return true;
      } catch (error) {
        // Between two documents a script has nowhere to run: look again.
        if (error instanceof CdpError && error.reason === 'closed') throw error;
      }
      if (performance.now() >= deadline) return false;
      await delay(100);
    }
  }

  /**
   * Runs a script in the page shown and returns its value.
   *
   * @param expression - JavaScript expression; a promise is awaited.
   * @param timeoutMs - Longest the script may take.
   * @returns The value, as JSON carries it.
   * @throws PageScriptError when the script throws.
   * @throws CdpError when the browser does not answer.
   */
  async evaluate<T>(expression: string, timeoutMs = CDP_COMMAND_TIMEOUT_MS): Promise<T> {
    const live = this.requireLive();
    const answer = await live.cdp.send<EvaluateResult>(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true, userGesture: true },
      live.current.session,
      timeoutMs,
    );
    if (answer.exceptionDetails !== undefined) {
      const details = answer.exceptionDetails;
      throw new PageScriptError(
        details.exception?.description ?? details.text ?? 'The script failed',
      );
    }
    return answer.result.value as T;
  }

  /**
   * Clicks at a point of the page shown, as a mouse would.
   *
   * @param x - Horizontal position in the viewport, in CSS pixels.
   * @param y - Vertical position in the viewport, in CSS pixels.
   * @throws CdpError when the browser does not answer.
   */
  async click(x: number, y: number): Promise<void> {
    const live = this.requireLive();
    const session = live.current.session;
    const at = { x, y, button: 'left', clickCount: 1 };
    await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, session);
    await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at }, session);
    await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at }, session);
  }

  /**
   * Types text where the focus is, replacing what is selected.
   *
   * @param text - Text to insert.
   * @throws CdpError when the browser does not answer.
   */
  async insertText(text: string): Promise<void> {
    const live = this.requireLive();
    await live.cdp.send('Input.insertText', { text }, live.current.session);
  }

  /**
   * Presses and releases a key.
   *
   * @param key - One of {@link BROWSER_KEYS}, or a single character.
   * @returns False when the key is not known.
   * @throws CdpError when the browser does not answer.
   */
  async pressKey(key: string): Promise<boolean> {
    const live = this.requireLive();
    const session = live.current.session;
    const known = KEYS[key];
    const single = Array.from(key).length === 1;
    if (known === undefined && !single) return false;
    const base =
      known === undefined
        ? { key, text: key }
        : {
            key: key === 'Space' ? ' ' : key,
            code: known.code,
            windowsVirtualKeyCode: known.keyCode,
            ...(known.text === undefined ? {} : { text: known.text }),
          };
    await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base }, session);
    await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, session);
    return true;
  }

  /**
   * Takes a picture of the page shown.
   *
   * @returns The PNG's bytes.
   * @throws CdpError when the browser does not answer.
   */
  async screenshot(): Promise<Buffer> {
    const live = this.requireLive();
    const { data } = await live.cdp.send<{ data: string }>(
      'Page.captureScreenshot',
      { format: 'png' },
      live.current.session,
      2 * CDP_COMMAND_TIMEOUT_MS,
    );
    return Buffer.from(data, 'base64');
  }

  /**
   * Reads the address and title of the page shown.
   *
   * @returns The page, or null when the session has no browser open.
   */
  async describe(): Promise<ShownPage | null> {
    const live = this.live;
    if (live === null) return null;
    return (await this.refresh(live)) ?? live.shown;
  }

  /** Whether a viewer is currently streaming frames. */
  get isViewed(): boolean {
    return this.stream !== null;
  }

  /**
   * Closes the browser.
   *
   * @param reason - Why, written as `browser.closed`; null closes without an
   *   event (the session is detached or ends, the runner stops).
   * @returns Resolves once the browser process is gone.
   */
  close(reason: BrowserCloseReason | null): Promise<void> {
    return this.serialize(() => this.closeLive(reason, null));
  }

  /**
   * Ends everything for good: the stream, the browser (without an event) and
   * every timer. The browser cannot be opened again afterwards.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopStream();
    await this.close(null);
  }

  /**
   * Runs an open or close operation after the ones already asked.
   *
   * @param task - The operation.
   * @returns What it returned.
   */
  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.lifecycle.then(task, task);
    this.lifecycle = run.catch(() => undefined);
    return run;
  }

  /**
   * Returns the running browser.
   *
   * @returns The browser.
   * @throws BrowserUnavailableError when the session has none open.
   */
  private requireLive(): LiveBrowser {
    if (this.live === null) throw new BrowserUnavailableError('The session has no browser open');
    return this.live;
  }

  /**
   * Returns the running browser, starting it first if the session has none.
   *
   * @returns The browser.
   * @throws BrowserUnavailableError when the session is not attached or the
   *   browser does not start.
   */
  private ensureOpen(): Promise<LiveBrowser> {
    if (this.live !== null) return Promise.resolve(this.live);
    return this.serialize(async () => {
      if (this.live !== null) return this.live;
      return this.openBrowser();
    });
  }

  /**
   * Opens the browser and navigates before the runner's command deadline.
   * A launch finishing late may leave a blank browser ready for the next command.
   *
   * @param url - The validated address.
   * @returns What happened.
   */
  private async navigateFromUser(url: string): Promise<NavigationOutcome> {
    if (this.live !== null) return this.navigate(url, 'user');
    const timeoutMs = this.deps.timings.coldNavigationTimeoutMs;
    const deadline = performance.now() + timeoutMs;
    let timer: NodeJS.Timeout | undefined;
    const expiry = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        resolve(null);
      }, timeoutMs);
    });
    const live = await Promise.race([this.ensureOpen(), expiry]).finally(() => {
      clearTimeout(timer);
    });
    const remaining = deadline - performance.now();
    if (live === null || remaining <= 0) {
      return { status: 'failed', message: 'The browser did not open in time' };
    }
    return this.navigate(url, 'user', Math.min(remaining, this.deps.timings.navigationTimeoutMs));
  }

  /**
   * Starts a browser process, attaches to its first page and writes
   * `browser.opened`.
   *
   * @returns The running browser.
   * @throws BrowserUnavailableError when the session is not attached or the
   *   browser does not start.
   */
  private async openBrowser(): Promise<LiveBrowser> {
    const { deps } = this;
    const usable = (): boolean => !this.disposed && deps.port.attached();
    if (!usable()) throw new BrowserUnavailableError('The session is not attached');
    let process: BrowserProcess;
    try {
      process = await deps.launcher({
        executable: deps.executable,
        noSandbox: deps.config.noSandbox,
        viewport: deps.viewport,
        profileRoot: deps.profileRoot,
        log: deps.log,
      });
    } catch (error) {
      deps.log.error('The browser did not start', { error: errorMessage(error) });
      throw new BrowserUnavailableError(errorMessage(error));
    }
    let cdp: CdpConnection | null = null;
    let live: LiveBrowser;
    try {
      cdp = await CdpConnection.connect(process.endpoint, CDP_CONNECT_TIMEOUT_MS);
      live = await this.attachBrowser(process, cdp);
      // Detached or closed while the browser started: it must not stay.
      if (!usable()) throw new BrowserUnavailableError('The session is not attached');
    } catch (error) {
      cdp?.close();
      await process.stop();
      if (error instanceof BrowserUnavailableError) throw error;
      deps.log.error('Could not attach to the browser', { error: errorMessage(error) });
      throw new BrowserUnavailableError(`The browser did not start: ${errorMessage(error)}`);
    }
    this.live = live;
    await this.emit({ type: 'browser.opened', payload: { viewport: deps.viewport } });
    this.armTitleCheck(live);
    const gone = (what: string): void => {
      if (this.live !== live) return;
      deps.log.warn('The browser stopped by itself', { what });
      this.detached(
        'closing a browser that stopped',
        this.serialize(() => this.closeLive('crashed', live)),
      );
    };
    void process.exited.then((how) => {
      gone(how);
    });
    void cdp.closed.then(() => {
      gone('its DevTools connection closed');
    });
    this.touch();
    if (this.stream !== null) this.detached('starting the screencast', this.cast(live));
    return live;
  }

  /**
   * Attaches to a started browser: its first page, then every page it opens.
   *
   * @param process - The browser process.
   * @param cdp - Its DevTools connection.
   * @returns The browser's state.
   * @throws CdpError when the browser does not answer.
   */
  private async attachBrowser(process: BrowserProcess, cdp: CdpConnection): Promise<LiveBrowser> {
    // A page cannot write files into the sandbox by starting a download.
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' }).catch(() => undefined);
    const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string; type: string }[] }>(
      'Target.getTargets',
    );
    const targetId =
      targetInfos.find((target) => target.type === 'page')?.targetId ??
      (await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' }))
        .targetId;
    const first = await this.attachPage(cdp, targetId);
    const live: LiveBrowser = {
      process,
      cdp,
      pages: new Map([[targetId, first]]),
      attaching: new Set(),
      current: first,
      casting: null,
      lastCaptured: null,
      quality: 0,
      scale: 0,
      adjusting: false,
      castTimer: null,
      shown: null,
      reported: null,
      source: 'agent',
      expectUser: false,
      userLoaderId: null,
      lastCommitLoaderId: null,
      lastReportAt: -Infinity,
      reportTimer: null,
      titleCheckTimer: null,
      reporting: false,
      reportAgain: false,
      reportRetries: 0,
      commitWaiters: new Set(),
      off: () => undefined,
    };
    live.off = cdp.onEvent((event) => {
      this.onEvent(live, event);
    });
    // After the listener: pages opened from now on are announced to it.
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    return live;
  }

  /**
   * Attaches to one page and gives it the session's viewport.
   *
   * @param cdp - The browser's DevTools connection.
   * @param targetId - The page's target.
   * @returns The page.
   * @throws CdpError when the page is gone or the browser does not answer.
   */
  private async attachPage(cdp: CdpConnection, targetId: string): Promise<PageState> {
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    const { width, height } = this.deps.viewport;
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 1, mobile: false },
      sessionId,
    );
    return { targetId, session: sessionId, url: '', reloadLoaderId: null };
  }

  /**
   * Handles one DevTools event of a running browser.
   *
   * @param live - The browser.
   * @param event - The event.
   */
  private onEvent(live: LiveBrowser, event: CdpEvent): void {
    if (this.live !== null && this.live !== live) return;
    const { params } = event;
    const page =
      event.sessionId === undefined
        ? undefined
        : [...live.pages.values()].find((candidate) => candidate.session === event.sessionId);
    switch (event.method) {
      case 'Target.targetCreated': {
        const info = params.targetInfo as { targetId: string; type: string };
        if (info.type === 'page')
          this.detached('attaching to a page', this.adopt(live, info.targetId));
        return;
      }
      case 'Target.targetInfoChanged': {
        const info = params.targetInfo as { targetId: string; url?: string };
        const known = live.pages.get(info.targetId);
        if (known === undefined) return;
        known.url = info.url ?? known.url;
        // Its address or its title changed.
        if (known === live.current) this.changed(live);
        return;
      }
      case 'Target.targetDestroyed':
        this.forget(live, params.targetId as string);
        return;
      case 'Target.targetCrashed':
      case 'Inspector.targetCrashed': {
        const crashed = page ?? live.pages.get(params.targetId as string);
        if (crashed !== live.current) return;
        this.deps.log.warn('The page shown crashed');
        this.detached(
          'closing a browser that stopped',
          this.serialize(() => this.closeLive('crashed', live)),
        );
        return;
      }
      case 'Page.frameStartedNavigating':
        if (
          page !== undefined &&
          params.frameId === page.targetId &&
          (params.navigationType === 'reload' ||
            params.navigationType === 'reloadBypassingCache') &&
          typeof params.loaderId === 'string'
        ) {
          page.reloadLoaderId ??= params.loaderId;
        }
        return;
      case 'Page.frameNavigated': {
        const frame = params.frame as {
          parentId?: string;
          loaderId?: string;
          url?: string;
          unreachableUrl?: string;
        };
        if (page === undefined || frame.parentId !== undefined) return;
        // An address that could not be loaded shows the browser's error page.
        page.url = frame.unreachableUrl ?? frame.url ?? page.url;
        this.committed(live, page, frame.loaderId ?? null);
        return;
      }
      case 'Page.navigatedWithinDocument':
        // The history API or a fragment: the same document, another address.
        if (page === undefined || params.frameId !== page.targetId) return;
        if (typeof params.url === 'string') page.url = params.url;
        this.committed(live, page, null);
        return;
      case 'Page.javascriptDialogOpening':
        // Nobody can answer a dialog, and an open one blocks the page.
        if (event.sessionId === undefined) return;
        void live.cdp
          .send('Page.handleJavaScriptDialog', { accept: true }, event.sessionId)
          .catch(() => undefined);
        return;
      case 'Page.screencastFrame': {
        // A frame is acknowledged once it was sent or dropped, not when it
        // arrives: the browser is told about a picture only when the runner
        // is done with it. At most one picture waits (the sender's), so at
        // most one is unacknowledged. That matters: a browser stops after a
        // few unacknowledged frames (three, measured) and does not send the
        // latest picture again when they are acknowledged later, so holding
        // more than one would freeze the viewers on a stale picture of a
        // page that stopped changing.
        const acknowledge = (): void => {
          void live.cdp
            .send('Page.screencastFrameAck', { sessionId: params.sessionId }, event.sessionId)
            .catch(() => undefined);
        };
        const stream = this.stream;
        if (
          stream === null ||
          page === undefined ||
          page !== live.casting ||
          typeof params.data !== 'string'
        ) {
          // Nobody is to be shown this picture: dropped here.
          acknowledge();
          return;
        }
        const metadata = params.metadata as { timestamp?: number } | undefined;
        let acknowledged = false;
        const frame: CapturedFrame = {
          data: params.data,
          ts: frameTime(metadata?.timestamp),
          done: () => {
            if (acknowledged) return;
            acknowledged = true;
            acknowledge();
          },
        };
        live.lastCaptured = frame;
        stream.offer(frame);
        return;
      }
      default:
        return;
    }
  }

  /**
   * Attaches to a page the browser opened by itself (a link in a new tab, a
   * script) and shows it: the agent moved there.
   *
   * @param live - The browser.
   * @param targetId - The new page's target.
   */
  private async adopt(live: LiveBrowser, targetId: string): Promise<void> {
    if (live.pages.has(targetId) || live.attaching.has(targetId)) return;
    live.attaching.add(targetId);
    try {
      const page = await this.attachPage(live.cdp, targetId);
      if (this.live !== live) return;
      live.pages.set(targetId, page);
      this.show(live, page);
      for (const old of live.pages.values()) {
        if (live.pages.size <= MAX_PAGES) break;
        if (old === live.current) continue;
        live.pages.delete(old.targetId);
        void live.cdp.send('Target.closeTarget', { targetId: old.targetId }).catch(() => undefined);
      }
    } catch (error) {
      this.deps.log.debug('Could not attach to a page', { error: errorMessage(error) });
    } finally {
      live.attaching.delete(targetId);
    }
  }

  /**
   * Forgets a page that closed; when it was the page shown, shows the most
   * recent one left, or a new empty page.
   *
   * @param live - The browser.
   * @param targetId - The closed page's target.
   */
  private forget(live: LiveBrowser, targetId: string): void {
    const page = live.pages.get(targetId);
    if (page === undefined) return;
    live.pages.delete(targetId);
    if (live.casting === page) {
      live.casting = null;
      live.lastCaptured = null;
      this.stream?.discard();
    }
    if (live.current !== page) return;
    const next = [...live.pages.values()].at(-1);
    if (next !== undefined) {
      this.show(live, next);
      return;
    }
    // Announced by Target.targetCreated, then shown by `adopt`.
    void live.cdp.send('Target.createTarget', { url: 'about:blank' }).catch(() => undefined);
  }

  /**
   * Makes a page the one shown.
   *
   * @param live - The browser.
   * @param page - The page.
   */
  private show(live: LiveBrowser, page: PageState): void {
    if (live.current === page) return;
    live.current = page;
    live.source = 'agent';
    live.shown = null;
    if (this.stream !== null) this.detached('starting the screencast', this.cast(live));
    this.changed(live);
  }

  /**
   * Records that the main frame of a page committed a navigation, and who
   * started it.
   *
   * @param live - The browser.
   * @param page - The page.
   * @param loaderId - Loader of the new document; null for a same-document navigation.
   */
  private committed(live: LiveBrowser, page: PageState, loaderId: string | null): void {
    for (const waiter of [...live.commitWaiters]) waiter(page, loaderId);
    if (page !== live.current) return;
    live.lastCommitLoaderId = loaderId;
    const byUser = live.expectUser || (loaderId !== null && loaderId === live.userLoaderId);
    live.source = byUser ? 'user' : 'agent';
    live.expectUser = false;
    // A screencast the browser refused during this navigation can start now.
    if (this.stream !== null && live.casting === null)
      this.detached('starting the screencast', this.cast(live));
    this.changed(live);
  }

  /**
   * Records the loader of a navigation a user's command started. The commit
   * may have been announced before the command's answer, or come after it.
   *
   * @param live - The browser.
   * @param loaderId - Loader the browser gave; absent for a same-document navigation.
   */
  private userNavigationStarted(live: LiveBrowser, loaderId: string | undefined): void {
    if (loaderId === undefined || loaderId === '') {
      // Same document: no loader to recognise the commit by, only its time.
      const timer = setTimeout(() => {
        live.expectUser = false;
      }, USER_COMMIT_GRACE_MS);
      timer.unref();
      return;
    }
    live.expectUser = false;
    live.userLoaderId = loaderId;
    if (live.lastCommitLoaderId === loaderId) live.source = 'user';
  }

  /**
   * Waits for the page to commit the requested history entry or reload loader.
   *
   * @param live - The browser.
   * @param page - The page shown when the command arrived.
   * @param by - Who asks.
   * @param deadline - The command's absolute deadline, from the monotonic clock.
   * @param expectedEntryId - History entry the commit must select. Absent for reload.
   * @returns What happened.
   * @throws CdpError when the browser is gone or refuses the command.
   */
  private async commit(
    live: LiveBrowser,
    page: PageState,
    by: BrowserNavigationSource,
    deadline: number,
    expectedEntryId?: number,
  ): Promise<NavigationOutcome> {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return { status: 'failed', message: 'The navigation ran out of time' };
    let sawCommit = false;
    let waiter!: (committed: PageState, loaderId: string | null) => void;
    let timer!: NodeJS.Timeout;
    const done = new Promise<'committed' | 'superseded' | 'unconfirmed' | 'timeout'>((resolve) => {
      waiter = (committed, loaderId) => {
        if (committed !== page) return;
        sawCommit = true;
        live.commitWaiters.delete(waiter);
        if (expectedEntryId === undefined) {
          const reloaded = loaderId !== null && loaderId === page.reloadLoaderId;
          if (reloaded && by === 'user') live.userLoaderId = loaderId;
          resolve(reloaded ? 'committed' : 'superseded');
          return;
        }
        // Addresses can repeat in history. Read the selected entry as soon
        // as the tab commits, rather than counting any commit as success.
        void live.cdp
          .send<NavigationHistory>(
            'Page.getNavigationHistory',
            {},
            page.session,
            Math.max(1, deadline - performance.now()),
          )
          .then(
            ({ entries, currentIndex }) => {
              resolve(entries[currentIndex]?.id === expectedEntryId ? 'committed' : 'superseded');
            },
            () => {
              resolve('unconfirmed');
            },
          );
      };
      timer = setTimeout(() => {
        if (sawCommit) {
          resolve('unconfirmed');
          return;
        }
        void live.cdp.send('Page.stopLoading', {}, page.session).catch(() => undefined);
        resolve('timeout');
      }, remaining);
    });
    live.commitWaiters.add(waiter);
    if (expectedEntryId === undefined) page.reloadLoaderId = null;
    else if (by === 'user') live.expectUser = true;
    try {
      const start =
        expectedEntryId === undefined
          ? live.cdp.send('Page.reload', {}, page.session, remaining)
          : live.cdp.send(
              'Page.navigateToHistoryEntry',
              { entryId: expectedEntryId },
              page.session,
              remaining,
            );
      const accepted = start.then(
        () => true,
        (error: unknown) => {
          if (error instanceof CdpError && error.reason === 'timeout') return false;
          throw error;
        },
      );
      const [started, result] = await Promise.all([accepted, done]);
      if (started && result === 'committed') return { status: 'ok' };
      if (result === 'superseded') {
        return { status: 'failed', message: 'Another navigation superseded the command' };
      }
      if (result === 'unconfirmed') {
        return { status: 'failed', message: 'Could not confirm the requested history entry' };
      }
      return { status: 'failed', message: 'The navigation ran out of time' };
    } finally {
      clearTimeout(timer);
      live.commitWaiters.delete(waiter);
      if (by === 'user' && expectedEntryId !== undefined) live.expectUser = false;
    }
  }

  /**
   * Reads the state of the page shown from the browser.
   *
   * @param live - The browser.
   * @returns The state, or null when the page is gone or does not answer.
   */
  private async refresh(live: LiveBrowser): Promise<ShownPage | null> {
    const page = live.current;
    try {
      const history = await live.cdp.send<NavigationHistory>(
        'Page.getNavigationHistory',
        {},
        page.session,
      );
      const { currentIndex, entries } = history;
      const entry = entries[currentIndex];
      if (entry === undefined || this.live !== live || live.current !== page) return null;
      const shown: ShownPage = {
        url: entry.url,
        title: entry.title,
        canGoBack: currentIndex > firstEntry(history),
        canGoForward: currentIndex < entries.length - 1,
      };
      live.shown = shown;
      // Also for a page that navigated before the runner attached to it (a
      // new tab): its navigation event was never received.
      page.url = entry.url;
      return shown;
    } catch {
      return null;
    }
  }

  /**
   * Whether to look for unannounced title changes: while a viewer watches,
   * while a `browser.navigated` is pending, and shortly after one. An idle
   * browser nobody watches sends no DevTools command.
   *
   * @param live - The browser.
   * @returns True when the periodic title check should run.
   */
  private wantsTitleCheck(live: LiveBrowser): boolean {
    return (
      this.stream !== null ||
      live.reportTimer !== null ||
      live.reporting ||
      performance.now() - live.lastReportAt < TITLE_CHECK_AFTER_REPORT_MS
    );
  }

  /**
   * Starts or stops the periodic title check to match
   * {@link SessionBrowser.wantsTitleCheck}. Chromium can update the title in
   * history without a Target.targetInfoChanged event.
   *
   * @param live - The browser.
   */
  private armTitleCheck(live: LiveBrowser): void {
    if (this.live !== live || !this.wantsTitleCheck(live)) {
      if (live.titleCheckTimer !== null) clearTimeout(live.titleCheckTimer);
      live.titleCheckTimer = null;
      return;
    }
    if (live.titleCheckTimer !== null) return;
    live.titleCheckTimer = setTimeout(() => {
      live.titleCheckTimer = null;
      this.detached('checking the page title', this.checkTitle(live));
    }, TITLE_CHECK_INTERVAL_MS).unref();
  }

  /**
   * Looks for an unannounced title change without starting a report timer for
   * an unchanged page. A navigation can then start its own full settle window.
   *
   * @param live - The browser.
   */
  private async checkTitle(live: LiveBrowser): Promise<void> {
    const reported = live.reported;
    if (reported !== null && live.reportTimer === null && !live.reporting) {
      const shown = await this.refresh(live);
      if (
        shown?.url === reported.url &&
        shown.title !== reported.title &&
        live.reported === reported
      )
        this.scheduleReport(live);
    }
    this.armTitleCheck(live);
  }

  /**
   * Notes that the page shown changed (its address, its title, or which page
   * it is) and schedules a `browser.navigated`.
   *
   * @remarks
   * At most one event per `BrowserTimings.navigatedMinIntervalMs`, written
   * with the state read when its time comes: a chain of redirects or a title
   * that animates costs one event.
   *
   * @param live - The browser.
   */
  private changed(live: LiveBrowser): void {
    if (this.live !== live) return;
    // For the metadata of the frames sent meanwhile.
    this.detached('reading the page shown', this.refresh(live));
    this.scheduleReport(live);
  }

  /**
   * Schedules a deduplicated report when the next event can be written.
   *
   * @param live - The browser.
   */
  private scheduleReport(live: LiveBrowser): void {
    if (live.reporting) {
      live.reportAgain = true;
      return;
    }
    if (live.reportTimer !== null) return;
    const { navigatedMinIntervalMs, navigatedSettleMs } = this.deps.timings;
    const wait = Math.max(
      navigatedSettleMs,
      live.lastReportAt + navigatedMinIntervalMs - performance.now(),
    );
    live.reportTimer = setTimeout(() => {
      live.reportTimer = null;
      this.detached('reporting the page shown', this.report(live));
    }, wait);
    live.reportTimer.unref();
    this.armTitleCheck(live);
  }

  /**
   * Writes `browser.navigated` if the page shown differs from the last one written.
   *
   * @param live - The browser.
   */
  private async report(live: LiveBrowser): Promise<void> {
    live.reporting = true;
    try {
      const shown = await this.refresh(live);
      if (this.live !== live) return;
      if (shown === null) {
        // The browser could not say (a navigation is replacing the page): the
        // change is not forgotten, it is read again a moment later.
        if (live.reportRetries < MAX_REPORT_RETRIES) {
          live.reportRetries += 1;
          live.reportAgain = true;
        }
        return;
      }
      live.reportRetries = 0;
      // The empty page a browser starts with is not a page somebody opened.
      if (live.reported === null && shown.url === 'about:blank') return;
      const previous = live.reported;
      if (
        previous !== null &&
        previous.url === shown.url &&
        previous.title === shown.title &&
        previous.canGoBack === shown.canGoBack &&
        previous.canGoForward === shown.canGoForward
      ) {
        return;
      }
      live.reported = shown;
      live.lastReportAt = performance.now();
      await this.emit({
        type: 'browser.navigated',
        payload: {
          url: sliceText(secrets.redact(shown.url), MAX_BROWSER_URL_LENGTH) || 'about:blank',
          title: sliceText(secrets.redact(shown.title), MAX_BROWSER_TITLE_LENGTH),
          canGoBack: shown.canGoBack,
          canGoForward: shown.canGoForward,
          source: live.source,
        },
      });
      // A page that does not repaint sends no frame anymore: its last picture
      // goes once more, so the stream's metadata (the title) matches the event.
      if (this.live === live && live.lastCaptured !== null) this.stream?.offer(live.lastCaptured);
    } finally {
      live.reporting = false;
      if (live.reportAgain) {
        live.reportAgain = false;
        this.changed(live);
      }
    }
  }

  /**
   * Starts the screencast of the page shown, and stops the one of another page.
   *
   * @param live - The browser.
   * @param restart - Replace even a running cast to apply updated picture settings.
   */
  private async cast(live: LiveBrowser, restart = false): Promise<void> {
    if (this.stream === null || this.live !== live) return;
    const page = live.current;
    const previous = live.casting;
    if (previous === page && !restart) return;
    live.casting = page;
    live.lastCaptured = null;
    this.stream.discard();
    try {
      if (previous !== null) {
        await live.cdp.send('Page.stopScreencast', {}, previous.session).catch(() => undefined);
      }
      if (this.live !== live || live.casting !== page) return;
      await this.startScreencast(live, page);
    } catch (error) {
      if (live.casting === page) live.casting = null;
      // Refused while a navigation replaces the page's process: asked again
      // shortly, and at the next committed navigation, as long as a viewer watches.
      this.deps.log.debug('The browser refused the screencast; trying again', {
        error: errorMessage(error),
      });
      if (this.live !== live || live.castTimer !== null) return;
      live.castTimer = setTimeout(() => {
        live.castTimer = null;
        this.detached('starting the screencast', this.cast(live));
      }, CAST_RETRY_MS);
      live.castTimer.unref();
    }
  }

  /**
   * Asks the browser for the pictures of a page, at the stream's current
   * quality and size. The browser sends the current picture first.
   *
   * @param live - The browser.
   * @param page - The page.
   * @throws CdpError when the browser refuses or does not answer.
   */
  private async startScreencast(live: LiveBrowser, page: PageState): Promise<void> {
    const scale = FRAME_SCALES[live.scale] ?? 1;
    await live.cdp.send(
      'Page.startScreencast',
      {
        format: 'jpeg',
        quality: FRAME_QUALITIES[live.quality] ?? FRAME_QUALITIES[0],
        maxWidth: Math.round(this.deps.viewport.width * scale),
        maxHeight: Math.round(this.deps.viewport.height * scale),
        everyNthFrame: 1,
      },
      page.session,
    );
  }

  /**
   * Lowers the quality, then the size, of the pictures after one was larger
   * than the protocol allows, and restarts the screencast with them.
   *
   * @param bytes - Size of the picture that was dropped.
   */
  private lowerPicture(bytes: number): void {
    const live = this.live;
    if (live === null || live.casting === null || live.adjusting) return;
    if (live.quality < FRAME_QUALITIES.length - 1) live.quality += 1;
    else if (live.scale < FRAME_SCALES.length - 1) live.scale += 1;
    else {
      this.deps.log.warn('A browser frame is too large even at the lowest quality and size', {
        bytes,
      });
      return;
    }
    live.adjusting = true;
    this.detached(
      'adjusting the screencast',
      this.cast(live, true).finally(() => {
        live.adjusting = false;
      }),
    );
  }

  /**
   * Closes the running browser.
   *
   * @param reason - Written as `browser.closed`; null: no event.
   * @param expected - Close only if this is still the running browser (a
   *   crash noticed late must not close the browser opened since).
   */
  private async closeLive(
    reason: BrowserCloseReason | null,
    expected: LiveBrowser | null,
  ): Promise<void> {
    const live = this.live;
    if (live === null || (expected !== null && live !== expected)) return;
    this.live = null;
    // Closing the browser ends the indicator without an event.
    this.agentActive = false;
    if (live.titleCheckTimer !== null) clearTimeout(live.titleCheckTimer);
    for (const timer of [this.agentTimer, this.idleTimer, live.reportTimer, live.castTimer]) {
      if (timer !== null) clearTimeout(timer);
    }
    live.castTimer = null;
    this.agentTimer = null;
    this.idleTimer = null;
    live.reportTimer = null;
    live.off();
    // A picture of the browser that closes is not sent after it closed.
    this.stream?.discard();
    if (reason !== null) await this.emit({ type: 'browser.closed', payload: { reason } });
    live.cdp.close();
    await live.process.stop();
    this.deps.log.info('Browser closed', { reason: reason ?? 'session ended' });
  }

  /**
   * Notes that the browser was just used, and (re)starts the timer that
   * closes a browser nobody uses or watches.
   */
  private touch(): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const live = this.live;
    if (live === null) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.stream !== null || this.agentCalls > 0) {
        this.touch();
        return;
      }
      this.detached(
        'closing an idle browser',
        this.serialize(() => this.closeLive('idle', live)),
      );
    }, this.deps.config.idleCloseMs);
    this.idleTimer.unref();
  }

  /**
   * Appends an event to the session's log.
   *
   * @param body - The event.
   */
  private async emit(body: BrowserEventBody): Promise<void> {
    await this.deps.port.emit(body);
  }

  /**
   * Lets something run that nobody waits for. A failure is logged: an
   * unhandled rejection would end the runner, and with it every session.
   *
   * @param what - What runs, for the log line.
   * @param task - Its promise.
   */
  private detached(what: string, task: Promise<unknown>): void {
    task.catch((error: unknown) => {
      this.deps.log.warn(`Browser: ${what} failed`, { error: errorMessage(error) });
    });
  }
}

/**
 * Builds a browser error result.
 *
 * @param code - The protocol's error code.
 * @param message - Message for the user.
 * @returns The result.
 */
function failure(code: BrowserErrorCode, message: string): BrowserRpcResult {
  return { status: 'error', error: { code, message } };
}

/**
 * Converts the time of a screencast frame to the protocol's timestamp.
 *
 * @param seconds - Seconds since the epoch, as the browser gives them.
 * @returns An ISO 8601 timestamp; now when the browser gave none.
 */
function frameTime(seconds: number | undefined): string {
  const ms = typeof seconds === 'number' && Number.isFinite(seconds) ? seconds * 1000 : Date.now();
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}
