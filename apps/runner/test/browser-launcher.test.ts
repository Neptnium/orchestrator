// launchBrowser against shell scripts that stand in for the browser binary:
// what the runner passes to it, what it gives it as environment, how it stops
// it, and what it does when the "browser" misbehaves. No browser is needed.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserManager } from '../src/browser/browser-manager.js';
import {
  DEFAULT_BROWSER_CONFIG,
  findBrowserExecutable,
  loadBrowserConfig,
} from '../src/browser/config.js';
import {
  BrowserLaunchError,
  browserEnvironment,
  isLoopbackEndpoint,
  launchBrowser,
} from '../src/browser/launcher.js';
import { secrets } from '../src/secrets.js';
import { testLog, waitFor } from './helpers.js';

vi.mock('node:child_process', { spy: true });

let dir: string;
let profileRoot: string;

/** Writes an executable shell script and returns its path. */
async function script(body: string): Promise<string> {
  const path = join(dir, `browser-${randomUUID().slice(0, 8)}`);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function launch(
  executable: string,
  options: { noSandbox?: boolean; startTimeoutMs?: number } = {},
) {
  return launchBrowser({
    executable,
    noSandbox: options.noSandbox ?? false,
    viewport: { width: 1280, height: 800 },
    profileRoot,
    log: testLog,
    startTimeoutMs: options.startTimeoutMs ?? 5000,
    stopGraceMs: 500,
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orch-launcher-test-'));
  profileRoot = join(dir, 'profiles');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('launchBrowser', () => {
  it('starts the binary headless, on a loopback DevTools port, with a profile of its own', async () => {
    const well = await script(`printf '%s\\n' "$@" > '${dir}/args'
env > '${dir}/env'
sleep 300 &
echo $! > '${dir}/helper'
echo 'DevTools listening on ws://127.0.0.1:45678/devtools/browser/abc' >&2
wait`);
    const secret = `launcher-secret-${randomUUID()}`;
    process.env.GITHUB_TOKEN = secret;
    process.env.ORCH_SERVER_URL = 'ws://server:3000';
    let browser;
    try {
      browser = await launch(well);
    } finally {
      delete process.env.GITHUB_TOKEN;
      delete process.env.ORCH_SERVER_URL;
    }
    expect(browser.endpoint).toBe('ws://127.0.0.1:45678/devtools/browser/abc');
    expect(alive(browser.pid)).toBe(true);
    const args = (await readFile(join(dir, 'args'), 'utf8')).trim().split('\n');
    expect(args).toContain('--headless');
    expect(args).toContain('--remote-debugging-address=127.0.0.1');
    expect(args).toContain('--remote-debugging-port=0');
    expect(args).toContain('--remote-debugging-pipe');
    expect(args).toContain('--window-size=1280,800');
    expect(args).toContain(`--user-data-dir=${browser.profileDir}`);
    expect(args.at(-1)).toBe('about:blank');
    // Chromium's own sandbox stays on unless the configuration turns it off.
    expect(args).not.toContain('--no-sandbox');
    expect(browser.profileDir.startsWith(join(profileRoot, 'profile-'))).toBe(true);
    expect(existsSync(browser.profileDir)).toBe(true);
    // The browser's environment has neither a credential nor the runner's settings.
    const env = await readFile(join(dir, 'env'), 'utf8');
    expect(env).not.toContain(secret);
    expect(env).not.toContain('ORCH_');
    expect(env).toContain('PATH=');

    // Stopping it stops everything it started, and removes the profile.
    const helper = Number(await readFile(join(dir, 'helper'), 'utf8'));
    expect(alive(helper)).toBe(true);
    await browser.stop();
    await waitFor(() => !alive(browser.pid) && !alive(helper), 'the process group to exit');
    expect(existsSync(browser.profileDir)).toBe(false);
    expect(await browser.exited).toMatch(/^exited/);
    await browser.stop();
  });

  it('passes --no-sandbox only when asked', async () => {
    const well = await script(`printf '%s\\n' "$@" > '${dir}/args'
echo 'DevTools listening on ws://127.0.0.1:1/devtools/browser/x' >&2
sleep 300`);
    const browser = await launch(well, { noSandbox: true });
    expect((await readFile(join(dir, 'args'), 'utf8')).split('\n')).toContain('--no-sandbox');
    await browser.stop();
  });

  it('kills a helper that ignores SIGTERM', async () => {
    const stubborn = await script(`trap '' TERM
echo $$ > '${dir}/pid'
echo 'DevTools listening on ws://127.0.0.1:1/devtools/browser/x' >&2
while true; do sleep 1; done`);
    const browser = await launch(stubborn);
    await browser.stop();
    await waitFor(() => !alive(browser.pid), 'the stubborn process to be killed');
    expect(existsSync(browser.profileDir)).toBe(false);
  });

  it('refuses a browser whose DevTools endpoint is not on the loopback interface', async () => {
    const exposed = await script(`echo $$ > '${dir}/pid'
echo 'DevTools listening on ws://0.0.0.0:9222/devtools/browser/abc' >&2
sleep 300`);
    await expect(launch(exposed)).rejects.toThrow(
      /its DevTools endpoint is not on the loopback interface/,
    );
    const pid = Number(await readFile(join(dir, 'pid'), 'utf8'));
    await waitFor(() => !alive(pid), 'the exposed browser to be killed');
    expect(await readdir(profileRoot)).toEqual([]);
  });

  it('explains a browser that exits at once, without leaking a secret it printed', async () => {
    const secret = `stderr-secret-${randomUUID()}`;
    secrets.add(secret);
    const broken = await script(`echo 'No usable sandbox! token=${secret}' >&2
exit 3`);
    const error = await launch(broken).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowserLaunchError);
    const { message } = error as Error;
    expect(message).toContain('The browser did not start: exited (code 3)');
    expect(message).toContain('No usable sandbox! token=[redacted]');
    expect(message).not.toContain(secret);
    expect(await readdir(profileRoot)).toEqual([]);
  });

  it('gives up on a browser that never prints its endpoint, and kills it', async () => {
    const silent = await script('exec sleep 300');
    // The timeout can kill the child before its script runs. Observe the PID at spawn.
    const spawnSpy = vi.mocked(spawn).mockClear();
    await expect(launch(silent, { startTimeoutMs: 300 })).rejects.toThrow(
      /did not print a DevTools endpoint in time/,
    );
    const [result] = spawnSpy.mock.results;
    const pid = result?.type === 'return' ? result.value.pid : undefined;
    assert.isDefined(pid);
    await waitFor(() => !alive(pid), 'the silent browser to be killed');
  });

  it('fails cleanly when the binary does not exist', async () => {
    await expect(launch(join(dir, 'no-such-browser'))).rejects.toThrow(/could not start/);
    expect(await readdir(profileRoot)).toEqual([]);
  });
});

describe('browser settings', () => {
  it('accepts only loopback DevTools endpoints', () => {
    expect(isLoopbackEndpoint('ws://127.0.0.1:9222/devtools/browser/x')).toBe(true);
    expect(isLoopbackEndpoint('ws://localhost:9222/devtools/browser/x')).toBe(true);
    expect(isLoopbackEndpoint('ws://[::1]:9222/devtools/browser/x')).toBe(true);
    for (const endpoint of [
      'ws://0.0.0.0:9222/devtools/browser/x',
      'ws://192.168.1.4:9222/devtools/browser/x',
      'ws://127.0.0.1.example.com:9222/x',
      'wss://127.0.0.1:9222/x',
      'not a url',
    ]) {
      expect(isLoopbackEndpoint(endpoint), endpoint).toBe(false);
    }
  });

  it('keeps credentials and runner settings out of the environment of the browser', () => {
    const env = browserEnvironment({
      PATH: '/usr/bin',
      HOME: '/home/agent',
      CLAUDE_CODE_OAUTH_TOKEN: 'x',
      GITHUB_TOKEN: 'y',
      ORCH_SANDBOX_ID: 'z',
      ORCH_BROWSER_NO_SANDBOX: '1',
    });
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/agent' });
  });

  it('reads its settings from the environment, with Chromium sandboxed by default', () => {
    const problems: string[] = [];
    expect(loadBrowserConfig({}, problems)).toEqual(DEFAULT_BROWSER_CONFIG);
    expect(DEFAULT_BROWSER_CONFIG.noSandbox).toBe(false);
    expect(
      loadBrowserConfig(
        {
          ORCH_BROWSER_EXECUTABLE: '/usr/lib/chromium/chromium-headless-shell',
          ORCH_BROWSER_NO_SANDBOX: '1',
          ORCH_BROWSER_IDLE_CLOSE_MS: '60000',
        },
        problems,
      ),
    ).toEqual({
      executable: '/usr/lib/chromium/chromium-headless-shell',
      noSandbox: true,
      idleCloseMs: 60_000,
    });
    expect(loadBrowserConfig({ ORCH_BROWSER_NO_SANDBOX: 'false' }, problems).noSandbox).toBe(false);
    expect(problems).toEqual([]);
    loadBrowserConfig(
      {
        ORCH_BROWSER_EXECUTABLE: 'chromium',
        ORCH_BROWSER_NO_SANDBOX: 'yes',
        ORCH_BROWSER_IDLE_CLOSE_MS: '5',
      },
      problems,
    );
    expect(problems).toEqual([
      'ORCH_BROWSER_EXECUTABLE must be an absolute path',
      'ORCH_BROWSER_NO_SANDBOX must be 1, true, 0 or false',
      'ORCH_BROWSER_IDLE_CLOSE_MS must be an integer from 1000 to 2147483647',
    ]);
  });

  it('finds the binary: the configured one only, else the first usual name in PATH', async () => {
    const bin = join(dir, 'bin');
    await mkdir(bin);
    const chromium = join(bin, 'chromium');
    await writeFile(chromium, '#!/bin/sh\n');
    await chmod(chromium, 0o755);
    const notExecutable = join(bin, 'google-chrome');
    await writeFile(notExecutable, '');
    expect(findBrowserExecutable(chromium, { PATH: '' })).toBe(chromium);
    // A configured path that does not work gives no browser, not another one.
    expect(findBrowserExecutable(join(bin, 'missing'), { PATH: bin })).toBeNull();
    expect(findBrowserExecutable(notExecutable, { PATH: bin })).toBeNull();
    const found = findBrowserExecutable(null, { PATH: bin });
    // A machine with a browser in a usual absolute place finds that one first.
    expect(found === chromium || (found !== null && !found.startsWith(dir))).toBe(true);
  });

  it('removes the profiles a killed runner left, when the next one starts', async () => {
    const stale = join(dir, 'runner', 'browser-profiles', 'profile-old');
    await mkdir(stale, { recursive: true });
    await writeFile(join(stale, 'Cookies'), 'left behind');
    const manager = new BrowserManager({
      dataDir: dir,
      config: DEFAULT_BROWSER_CONFIG,
      sink: { bufferedBytes: () => 0, send: () => true },
      log: testLog,
      executable: '/fake/chromium',
    });
    await manager.start();
    expect(existsSync(stale)).toBe(false);
    await manager.close();
  });
});
