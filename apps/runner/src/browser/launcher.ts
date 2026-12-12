import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { BrowserViewport } from '@app/protocol';
import type { Logger } from '../log.js';
import { secrets, withoutSecrets } from '../secrets.js';
import { sliceText } from '../session/event-bounds.js';

/** Longest a browser may take to print its DevTools endpoint, in milliseconds. */
export const BROWSER_START_TIMEOUT_MS = 20_000;

/** Time between SIGTERM and SIGKILL when a browser is stopped, in milliseconds. */
export const BROWSER_STOP_GRACE_MS = 2000;

/** Lines of the browser's stderr kept to explain a failed start. */
const STDERR_TAIL_LINES = 12;

/** Longest stderr line kept (after redaction). */
const STDERR_LINE_CHARS = 300;

/** Most stderr buffered while waiting for the endpoint line. */
const STDERR_BUFFER_CHARS = 64 * 1024;

/**
 * Switches every browser is started with.
 *
 * @remarks
 * - `--remote-debugging-port=0` on `127.0.0.1`: DevTools listens on a random
 *   loopback port only, never on the sandbox's network.
 * - `--remote-debugging-pipe`: a second DevTools channel on two inherited
 *   pipes, which the runner never uses to talk. It is a lifeline: Chromium
 *   exits when the pipe closes, so a runner that dies (even killed) takes its
 *   browser with it.
 * - `--disable-dev-shm-usage`: a container's `/dev/shm` is 64 MB.
 * - The rest turns off what an unattended browser does on its own: update
 *   checks, sync, first-run pages, crash reports, sound, the OS keychain.
 */
const BROWSER_ARGS = [
  '--headless',
  '--remote-debugging-address=127.0.0.1',
  '--remote-debugging-port=0',
  '--remote-debugging-pipe',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-extensions',
  '--disable-sync',
  '--disable-breakpad',
  '--disable-dev-shm-usage',
  '--metrics-recording-only',
  '--mute-audio',
  '--password-store=basic',
  '--use-mock-keychain',
  '--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication',
] as const;

/** What {@link launchBrowser} needs. */
export interface BrowserLaunchOptions {
  /** Absolute path of the Chromium binary. */
  executable: string;
  /** Start without Chromium's own sandbox (`BrowserConfig.noSandbox`). */
  noSandbox: boolean;
  /** Size of the browser window, in CSS pixels. */
  viewport: BrowserViewport;
  /** Directory the browser's temporary profile is created in. */
  profileRoot: string;
  /** Logger bound to the session. */
  log: Logger;
  /** Longest to wait for the DevTools endpoint; {@link BROWSER_START_TIMEOUT_MS} by default. */
  startTimeoutMs?: number;
  /** Time between SIGTERM and SIGKILL; {@link BROWSER_STOP_GRACE_MS} by default. */
  stopGraceMs?: number;
}

/** A running browser process. */
export interface BrowserProcess {
  /** WebSocket URL of its DevTools endpoint, on the loopback interface. */
  readonly endpoint: string;
  /** Process id of the browser's main process, which leads its process group. */
  readonly pid: number;
  /** Its temporary profile directory, removed when it stops. */
  readonly profileDir: string;
  /** Resolves when the browser's main process ended, with how (`exited (code 0)`). */
  readonly exited: Promise<string>;
  /**
   * Stops the browser and everything it started, and removes its profile.
   * Safe to call several times and after the process died.
   */
  stop(): Promise<void>;
}

/** Starts a browser; {@link launchBrowser} in production, a fake in tests. */
export type BrowserLauncher = (options: BrowserLaunchOptions) => Promise<BrowserProcess>;

/** Thrown when a browser cannot be started. */
export class BrowserLaunchError extends Error {
  /**
   * Creates the error.
   *
   * @param message - What failed, with the last lines the browser printed.
   */
  constructor(message: string) {
    super(message);
    this.name = 'BrowserLaunchError';
  }
}

/**
 * Environment of the browser process: the runner's, without credentials and
 * without the runner's own settings. A page that takes over the browser
 * finds no token in its environment.
 *
 * @param base - The runner's environment.
 * @returns The environment for the browser.
 */
export function browserEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(withoutSecrets(base)).filter(([name]) => !name.startsWith('ORCH_')),
  );
}

/**
 * Tells whether a DevTools endpoint listens on the loopback interface.
 *
 * @param endpoint - WebSocket URL the browser printed.
 * @returns True for `127.0.0.1`, `localhost` and `[::1]`.
 */
export function isLoopbackEndpoint(endpoint: string): boolean {
  const url = URL.parse(endpoint);
  if (url === null || url.protocol !== 'ws:') return false;
  return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
}

/**
 * Starts a headless Chromium with an empty temporary profile and waits for
 * its DevTools endpoint.
 *
 * @remarks
 * The process leads its own process group, and stopping it signals the whole
 * group: Chromium's helper processes (zygote, GPU, network, renderers) outlive
 * a signal sent to the main process alone, and so would the browser behind a
 * wrapper script. The profile is a new directory under `profileRoot`, removed
 * when the browser stops: nothing of a browser survives it.
 *
 * @param options - Binary, sandbox switch, window size and logger.
 * @returns The running browser.
 * @throws BrowserLaunchError when the binary cannot be started, exits, does
 *   not print its endpoint in time, or listens outside the loopback interface.
 */
export async function launchBrowser(options: BrowserLaunchOptions): Promise<BrowserProcess> {
  const { executable, viewport, log } = options;
  const graceMs = options.stopGraceMs ?? BROWSER_STOP_GRACE_MS;
  await mkdir(options.profileRoot, { recursive: true });
  const profile = await mkdtemp(join(options.profileRoot, 'profile-'));
  const child = spawn(
    executable,
    [
      ...BROWSER_ARGS,
      ...(options.noSandbox ? ['--no-sandbox'] : []),
      `--user-data-dir=${profile}`,
      `--window-size=${viewport.width},${viewport.height}`,
      'about:blank',
    ],
    {
      detached: true,
      env: browserEnvironment(process.env),
      // 3 and 4: the DevTools pipe (see BROWSER_ARGS). Held open, never used.
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    },
  );
  for (const stream of child.stdio) stream?.on('error', () => undefined);
  // Nothing is ever written on the lifeline; its read end is drained in case
  // a browser does. (stderr is read below, once its listener is attached.)
  const lifeline = child.stdio[4];
  if (lifeline !== null && lifeline !== undefined && 'resume' in lifeline) lifeline.resume();

  let stderr = '';
  let endpointSeen = false;
  const tail: string[] = [];
  const keep = (line: string): void => {
    if (line.trim() === '') return;
    tail.push(sliceText(secrets.redact(line), STDERR_LINE_CHARS));
    if (tail.length > STDERR_TAIL_LINES) tail.shift();
  };

  const exited = new Promise<string>((resolve) => {
    child.once('error', (error) => {
      resolve(`could not start: ${error.message}`);
    });
    child.once('exit', (code, signal) => {
      resolve(`exited (${signal ?? `code ${String(code)}`})`);
    });
  });

  // Signals the browser's process group; false when it has no member left.
  const signalGroup = (signal: NodeJS.Signals | 0): boolean => {
    if (child.pid === undefined) return false;
    try {
      return process.kill(-child.pid, signal);
    } catch {
      // No such group anymore (ESRCH), or its last member is exiting (EPERM on macOS).
      return false;
    }
  };

  let stopping: Promise<void> | null = null;
  const stop = (): Promise<void> =>
    (stopping ??= (async () => {
      signalGroup('SIGTERM');
      await Promise.race([exited, delay(graceMs)]);
      // Always: helpers can outlive a main process that already exited.
      signalGroup('SIGKILL');
      await Promise.race([exited, delay(graceMs)]);
      // A helper still dying could write into the profile after it is removed.
      const deadline = performance.now() + graceMs;
      while (signalGroup(0) && performance.now() < deadline) await delay(20);
      for (const stream of child.stdio) stream?.destroy();
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
        (error: unknown) => {
          log.warn('Could not remove the browser profile', { error: String(error) });
        },
      );
    })());

  const endpoint = await new Promise<string | null>((resolve) => {
    const timer = setTimeout(() => {
      resolve(null);
    }, options.startTimeoutMs ?? BROWSER_START_TIMEOUT_MS);
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (endpointSeen) return;
      stderr = (stderr + chunk).slice(-STDERR_BUFFER_CHARS);
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
      if (match?.[1] === undefined) return;
      endpointSeen = true;
      clearTimeout(timer);
      resolve(match[1]);
    });
    void exited.then(() => {
      clearTimeout(timer);
      resolve(null);
    });
  });

  if (endpoint === null || !isLoopbackEndpoint(endpoint)) {
    for (const line of stderr.split('\n')) keep(line);
    const state = await Promise.race([exited, Promise.resolve(null)]);
    await stop();
    const reason =
      endpoint !== null
        ? 'its DevTools endpoint is not on the loopback interface'
        : state !== null
          ? state
          : 'it did not print a DevTools endpoint in time';
    throw new BrowserLaunchError(
      [`The browser did not start: ${reason}`, ...tail].join('\n').slice(0, 2000),
    );
  }
  stderr = '';
  log.info('Browser started', { pid: child.pid });
  return { endpoint, pid: child.pid ?? 0, profileDir: profile, exited, stop };
}
