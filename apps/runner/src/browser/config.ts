import { accessSync, constants } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import type { BrowserViewport } from '@app/protocol';

/** Settings of the sandbox's browser, read from the environment. */
export interface BrowserConfig {
  /** Path of the Chromium binary; null: look in the usual places ({@link findBrowserExecutable}). */
  executable: string | null;
  /**
   * Start Chromium without its own sandbox (`--no-sandbox`). Off by default.
   * The sandbox image turns it on: in a container with Docker's default
   * seccomp profile and capabilities, Chromium's sandbox cannot start (see
   * ARCHITECTURE.md, "Security model").
   */
  noSandbox: boolean;
  /** Close a browser nobody used or watched for this long, in milliseconds. */
  idleCloseMs: number;
}

/** Defaults of {@link BrowserConfig}: Chromium's sandbox on, idle close after 10 minutes. */
export const DEFAULT_BROWSER_CONFIG: Readonly<BrowserConfig> = {
  executable: null,
  noSandbox: false,
  idleCloseMs: 10 * 60_000,
};

/** Viewport of every page of the sandbox's browser, in CSS pixels. */
export const BROWSER_VIEWPORT: Readonly<BrowserViewport> = { width: 1280, height: 800 };

/** Where Chromium is looked for when `ORCH_BROWSER_EXECUTABLE` is not set, in order. */
const KNOWN_EXECUTABLES = [
  // Debian's headless-only build, as the sandbox image installs it. The
  // binary itself: `/usr/bin/chromium-headless-shell` is a shell wrapper.
  '/usr/lib/chromium/chromium-headless-shell',
  'chromium-headless-shell',
  'chromium',
  'chromium-browser',
  'google-chrome',
  'google-chrome-stable',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
] as const;

/**
 * Reads the browser settings from environment variables.
 *
 * @param env - Environment, `process.env` in production.
 * @param problems - Problem list to append to, one line per invalid variable.
 * @returns The settings (defaults for what is absent or invalid).
 */
export function loadBrowserConfig(env: NodeJS.ProcessEnv, problems: string[]): BrowserConfig {
  const config: BrowserConfig = { ...DEFAULT_BROWSER_CONFIG };
  const executable = env.ORCH_BROWSER_EXECUTABLE;
  if (executable !== undefined && executable !== '') {
    if (isAbsolute(executable)) config.executable = executable;
    else problems.push('ORCH_BROWSER_EXECUTABLE must be an absolute path');
  }
  const noSandbox = env.ORCH_BROWSER_NO_SANDBOX;
  if (noSandbox !== undefined && noSandbox !== '') {
    if (noSandbox === '1' || noSandbox === 'true') config.noSandbox = true;
    else if (noSandbox !== '0' && noSandbox !== 'false') {
      problems.push('ORCH_BROWSER_NO_SANDBOX must be 1, true, 0 or false');
    }
  }
  const idle = env.ORCH_BROWSER_IDLE_CLOSE_MS;
  if (idle !== undefined && idle !== '') {
    const value = Number(idle);
    if (Number.isInteger(value) && value >= 1000 && value <= 2_147_483_647) {
      config.idleCloseMs = value;
    } else {
      problems.push('ORCH_BROWSER_IDLE_CLOSE_MS must be an integer from 1000 to 2147483647');
    }
  }
  return config;
}

/**
 * Tells whether a path is a file this process may execute.
 *
 * @param path - Absolute path.
 * @returns True when it can be executed.
 */
function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds the Chromium binary the runner starts.
 *
 * @remarks
 * A configured path is used as is, and only it: a wrong
 * `ORCH_BROWSER_EXECUTABLE` gives no browser rather than another one. Without
 * it, the first of the usual names that exists is taken (absolute paths as
 * they are, bare names in `PATH`). The runner never downloads a browser.
 *
 * @param configured - `BrowserConfig.executable`.
 * @param env - Environment whose `PATH` is searched.
 * @returns The absolute path, or null when no browser is installed.
 */
export function findBrowserExecutable(
  configured: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (configured !== null) return isExecutable(configured) ? configured : null;
  const directories = (env.PATH ?? '').split(delimiter).filter((entry) => entry !== '');
  for (const candidate of KNOWN_EXECUTABLES) {
    if (isAbsolute(candidate)) {
      if (isExecutable(candidate)) return candidate;
      continue;
    }
    for (const directory of directories) {
      const path = join(directory, candidate);
      if (isExecutable(path)) return path;
    }
  }
  return null;
}
