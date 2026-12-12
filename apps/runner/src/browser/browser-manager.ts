import {
  MAX_BROWSER_ERROR_MESSAGE_LENGTH,
  type BrowserRequestMessage,
  type BrowserRpcResult,
} from '@app/protocol';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { errorMessage, type Logger } from '../log.js';
import { secrets } from '../secrets.js';
import { sliceText } from '../session/event-bounds.js';
import { AgentSocket, agentSocketPath } from './agent-socket.js';
import { runAgentCommand } from './agent-tool.js';
import {
  BROWSER_SESSION_ENV,
  BROWSER_SOCKET_ENV,
  type AgentBrowserReply,
  type AgentBrowserRequest,
} from './cli.js';
import { BROWSER_VIEWPORT, findBrowserExecutable, type BrowserConfig } from './config.js';
import type { FrameSink } from './frames.js';
import { launchBrowser, type BrowserLauncher } from './launcher.js';
import {
  DEFAULT_BROWSER_TIMINGS,
  SessionBrowser,
  type BrowserSessionPort,
  type BrowserTimings,
} from './session-browser.js';

/** What a session's runtime calls about its browser. */
export interface SessionBrowserHooks {
  /**
   * Extra environment for the agent's processes: where the `orch-browser`
   * command finds the runner, and for which session.
   *
   * @returns The variables; empty when the sandbox has no browser.
   */
  env(): Record<string, string>;
  /**
   * Called before the runtime writes `turn.completed`: the "Agent is
   * browsing" indicator turns off first.
   */
  turnEnding(): Promise<void>;
  /**
   * Called when the session is detached, halted or closed: its browser is
   * closed, without an event.
   */
  sessionClosing(): Promise<void>;
}

/** Overrides of the browser's collaborators, for tests. */
export interface BrowserOverrides {
  /** Starts browser processes; `launchBrowser` by default. */
  launcher?: BrowserLauncher;
  /** Binary to use, or null for "no browser installed"; looked up by default. */
  executable?: string | null;
  /** Delays, overriding `DEFAULT_BROWSER_TIMINGS`. */
  timings?: Partial<BrowserTimings>;
}

/** Everything a {@link BrowserManager} needs. */
export interface BrowserManagerOptions extends BrowserOverrides {
  /** Runner data directory: the agent socket lives under it. */
  dataDir: string;
  /** Browser settings. */
  config: BrowserConfig;
  /** Where frames go: the runner's connection to the server. */
  sink: FrameSink;
  /** Logger. */
  log: Logger;
}

/**
 * The browsers of a runner: one per session at most, started on demand.
 *
 * @remarks
 * It answers the server's `browser.request` messages (a user's commands and
 * the start and stop of the frame stream), serves the socket of the
 * `orch-browser` command, and closes every browser with its session or with
 * the runner. A sandbox without a Chromium binary has no browser: the runner
 * then does not announce the `browser` capability.
 */
export class BrowserManager {
  /** Chromium binary the runner starts, or null when none is installed. */
  readonly executable: string | null;
  private readonly timings: BrowserTimings;
  /** Where browser profiles are created: this runner's alone, emptied at start. */
  private readonly profileRoot: string;
  private readonly ports = new Map<string, BrowserSessionPort>();
  private readonly browsers = new Map<string, SessionBrowser>();
  private socket: AgentSocket | null = null;
  private closed = false;

  /**
   * Creates the manager; nothing starts until {@link BrowserManager.start}.
   *
   * @param options - Settings, frame sink, logger and test overrides.
   */
  constructor(private readonly options: BrowserManagerOptions) {
    this.executable =
      options.executable !== undefined
        ? options.executable
        : findBrowserExecutable(options.config.executable);
    this.timings = { ...DEFAULT_BROWSER_TIMINGS, ...options.timings };
    this.profileRoot = join(options.dataDir, 'runner', 'browser-profiles');
  }

  /** True when the sandbox has a browser to start: the `browser` capability. */
  get available(): boolean {
    return this.executable !== null;
  }

  /**
   * Opens the socket of the `orch-browser` command, when the sandbox has a
   * browser. A socket that cannot be opened is logged: the user's commands
   * and the frames still work, only the agent's command does not.
   */
  async start(): Promise<void> {
    const { log, dataDir } = this.options;
    // What a previous runner process left when it was killed: its browser died
    // with it, its profile could not be removed.
    await rm(this.profileRoot, { recursive: true, force: true }).catch((error: unknown) => {
      log.warn('Could not remove old browser profiles', { error: errorMessage(error) });
    });
    if (this.executable === null) {
      log.info('No browser is installed; the browser capability is not announced');
      return;
    }
    const socket = new AgentSocket({
      path: agentSocketPath(dataDir),
      handle: (request) => this.agentRequest(request),
      log,
    });
    try {
      await socket.listen();
      this.socket = socket;
      log.info('Browser ready', { executable: this.executable, socket: socket.path });
    } catch (error) {
      log.error('Could not open the socket of the browser command', {
        error: errorMessage(error),
      });
    }
  }

  /**
   * Connects a session's runtime: its browser writes events through it.
   *
   * @param sessionId - Session id.
   * @param port - The runtime's side.
   */
  bind(sessionId: string, port: BrowserSessionPort): void {
    this.ports.set(sessionId, port);
  }

  /**
   * Returns what a session's runtime calls about its browser.
   *
   * @param sessionId - Session id.
   * @returns The hooks.
   */
  hooksFor(sessionId: string): SessionBrowserHooks {
    return {
      env: (): Record<string, string> => {
        if (this.socket === null) return {};
        return { [BROWSER_SOCKET_ENV]: this.socket.path, [BROWSER_SESSION_ENV]: sessionId };
      },
      turnEnding: async () => {
        await this.browsers.get(sessionId)?.agentStopped();
      },
      sessionClosing: () =>
        this.closeSession(sessionId).catch((error: unknown) => {
          this.options.log.error('Could not close the browser of a session', {
            sessionId,
            error: errorMessage(error),
          });
        }),
    };
  }

  /**
   * Answers one `browser.request` of the server.
   *
   * @param message - The request.
   * @returns The result for the `browser.response`; never throws.
   */
  async handle(message: BrowserRequestMessage): Promise<BrowserRpcResult> {
    const { sessionId, request } = message;
    try {
      const browser = this.browserFor(sessionId);
      if (browser === null) {
        return clean({
          status: 'error',
          error: {
            code: 'browser_unavailable',
            message:
              this.executable === null
                ? 'No browser is installed in this sandbox'
                : 'The session is not attached',
          },
        });
      }
      if (request.op === 'screencast_start') {
        browser.startStream(request.streamId);
        return { status: 'ok' };
      }
      if (request.op === 'screencast_stop') {
        browser.stopStream(request.streamId);
        return { status: 'ok' };
      }
      return clean(await browser.userCommand(request));
    } catch (error) {
      this.options.log.error('Browser request failed', {
        sessionId,
        op: request.op,
        error: errorMessage(error),
      });
      return clean({
        status: 'error',
        error: { code: 'internal', message: errorMessage(error) },
      });
    }
  }

  /**
   * Stops every frame stream: the connection to the server closed, and a
   * stream belongs to the connection that started it.
   */
  connectionClosed(): void {
    for (const browser of this.browsers.values()) browser.stopStream();
  }

  /**
   * Forgets a session the runner dropped.
   *
   * @param sessionId - Session id.
   */
  forget(sessionId: string): void {
    this.ports.delete(sessionId);
  }

  /** Closes every browser and the agent socket; nothing can open afterwards. */
  async close(): Promise<void> {
    this.closed = true;
    const browsers = [...this.browsers.values()];
    this.browsers.clear();
    await Promise.all(browsers.map((browser) => browser.dispose()));
    await this.socket?.close();
    this.socket = null;
  }

  /**
   * Closes the browser of a session for good, without an event.
   *
   * @param sessionId - Session id.
   */
  private async closeSession(sessionId: string): Promise<void> {
    const browser = this.browsers.get(sessionId);
    this.browsers.delete(sessionId);
    await browser?.dispose();
  }

  /**
   * Returns the browser of a session, creating it (not started) at first use.
   *
   * @param sessionId - Session id.
   * @returns The browser, or null when the session cannot have one.
   */
  private browserFor(sessionId: string): SessionBrowser | null {
    const port = this.ports.get(sessionId);
    if (port === undefined || this.executable === null || this.closed || !port.attached()) {
      return null;
    }
    let browser = this.browsers.get(sessionId);
    if (browser === undefined) {
      browser = new SessionBrowser({
        sessionId,
        executable: this.executable,
        config: this.options.config,
        viewport: BROWSER_VIEWPORT,
        launcher: this.options.launcher ?? launchBrowser,
        profileRoot: this.profileRoot,
        timings: this.timings,
        sink: this.options.sink,
        port,
        log: this.options.log.child({ sessionId }),
      });
      this.browsers.set(sessionId, browser);
    }
    return browser;
  }

  /**
   * Runs one request of the `orch-browser` command.
   *
   * @param request - The request.
   * @returns The answer; never throws.
   */
  private async agentRequest(request: AgentBrowserRequest): Promise<AgentBrowserReply> {
    let sessionId = request.session;
    if (sessionId === undefined) {
      // A command started without its environment: unambiguous with one session.
      const attached = [...this.ports].filter(([, port]) => port.attached());
      if (attached.length !== 1) {
        return {
          ok: false,
          output: `This sandbox has ${attached.length} attached sessions: set ${BROWSER_SESSION_ENV}`,
        };
      }
      sessionId = attached[0]?.[0] ?? '';
    }
    const browser = this.browserFor(sessionId);
    if (browser === null) {
      return { ok: false, output: 'This session has no browser: it is not attached' };
    }
    return runAgentCommand(browser, request);
  }
}

/**
 * Removes known secrets from the message of an error result and cuts it to
 * the protocol's length.
 *
 * @param result - A browser result.
 * @returns The result to send.
 */
function clean(result: BrowserRpcResult): BrowserRpcResult {
  if (result.status === 'ok') return result;
  return {
    status: 'error',
    error: {
      code: result.error.code,
      message: sliceText(secrets.redact(result.error.message), MAX_BROWSER_ERROR_MESSAGE_LENGTH),
    },
  };
}
