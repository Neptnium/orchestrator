// The `orch-browser` command: its command line, the runner's socket and what
// each subcommand does to the browser (a fake DevTools endpoint here).
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MAX_AGENT_OUTPUT_CHARS } from '../src/browser/agent-tool.js';
import { BrowserManager } from '../src/browser/browser-manager.js';
import { BROWSER_TOOL_HELP, runCli } from '../src/browser/cli.js';
import type { BrowserEventBody } from '../src/browser/session-browser.js';
import { agentToolEnvironment, toolPaths } from '../src/tools/install.js';
import { TOOL_PROTOCOL_VERSION } from '../src/tools/tool-protocol.js';
import { ToolServer } from '../src/tools/tool-server.js';
import { BUNDLE_HOOK_TIMEOUT_MS, buildBundles, type Bundles } from './bundles.js';
import { FakeCdpBrowser } from './fake-cdp.js';
import { testLog } from './helpers.js';

const execFileAsync = promisify(execFile);

let bundles: Bundles;
let fake: FakeCdpBrowser;
let dataDir: string;
let cwd: string;
let manager: BrowserManager;
let tools: ToolServer;
let sessionId: string;
let events: BrowserEventBody[];
let env: Record<string, string>;

/** Runs the command in-process and collects what it prints. */
async function cli(...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const status = await runCli(argv, env, {
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
    cwd,
  });
  return { status, stdout, stderr };
}

function bind(id: string, attached = true): void {
  manager.bind(id, {
    emit: (body) => {
      events.push(body);
      return Promise.resolve(true);
    },
    turnId: () => 'turn-1',
    attached: () => attached,
  });
}

/** Sends raw bytes to the runner's socket and returns what it answers. */
function raw(payload: string | Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(env.ORCH_RUNNER_SOCKET ?? '');
    let answer = '';
    socket.once('connect', () => socket.write(payload));
    socket.on('data', (chunk: Buffer) => (answer += chunk.toString('utf8')));
    socket.once('end', () => {
      resolve(answer);
    });
    socket.once('error', reject);
  });
}

beforeAll(async () => {
  bundles = await buildBundles();
}, BUNDLE_HOOK_TIMEOUT_MS);

afterAll(async () => {
  await bundles.cleanup();
});

beforeEach(async () => {
  fake = await FakeCdpBrowser.start();
  fake.evaluate = (expression) => {
    if (expression.includes('el.scrollIntoView')) {
      if (expression.includes('"#missing"')) return { found: false };
      if (expression.includes('"#hidden"')) return { found: true, visible: false };
      return {
        found: true,
        visible: true,
        x: 320,
        y: 240,
        tag: 'button',
        label: 'Greet',
        editable: !expression.includes('"#plain"'),
      };
    }
    if (expression.startsWith('!!(')) return expression.includes('"#late"') ? false : true;
    if (expression.includes('document.body.innerText')) return 'Served from the sandbox';
    if (expression.includes('el.innerText ?? el.value')) {
      return expression.includes('"#missing"') ? null : 'Hello, sandbox!';
    }
    if (expression.includes('window.scroll')) return 640;
    if (expression === 'boom()') return new Error('ReferenceError: boom is not defined');
    if (expression === 'long()') return 'x'.repeat(MAX_AGENT_OUTPUT_CHARS + 500);
    if (expression === '1 + 1') return 2;
    return undefined;
  };
  dataDir = await mkdtemp(join(tmpdir(), 'orch-cli-test-'));
  cwd = await mkdtemp(join(tmpdir(), 'orch-cli-cwd-'));
  sessionId = randomUUID();
  events = [];
  manager = new BrowserManager({
    dataDir,
    config: { executable: null, noSandbox: false, idleCloseMs: 60_000 },
    sink: { bufferedBytes: () => 0, send: () => true },
    log: testLog,
    launcher: fake.launcher,
    executable: '/fake/chromium',
    timings: { navigatedSettleMs: 10, navigatedMinIntervalMs: 50, loadTimeoutMs: 200 },
  });
  await manager.start();
  bind(sessionId);
  const paths = toolPaths(dataDir);
  env = agentToolEnvironment(paths, sessionId);
  tools = await ToolServer.listen(
    paths.socketPath,
    (request) =>
      request.tool === 'browser'
        ? manager.handleTool(request.sessionId, request)
        : Promise.resolve({ exitCode: 0, stdout: request.tool, stderr: '' }),
    testLog,
  );
});

afterEach(async () => {
  await tools.close();
  await manager.close();
  await fake.close();
  await rm(dataDir, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
});

describe('command line', () => {
  it('prints its help, which is also the description to give an agent', async () => {
    for (const argv of [['--help'], ['-h'], ['help'], []]) {
      expect(await cli(...argv)).toEqual({ status: 0, stdout: BROWSER_TOOL_HELP, stderr: '' });
    }
    for (const word of [
      'open',
      'click',
      'type',
      'press',
      'text',
      'screenshot',
      'status',
      'close',
    ]) {
      expect(BROWSER_TOOL_HELP).toContain(`  ${word}`);
    }
    expect(fake.launches).toBe(0);
  });

  it('fails with status 2 for an unknown option or a runner it cannot reach', async () => {
    expect(await cli('--bogus')).toMatchObject({ status: 2, stdout: '' });
    env.ORCH_RUNNER_SOCKET = join(dataDir, 'nobody-listens.sock');
    const result = await cli('status');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Cannot reach the runner');
  });

  it('uses the same socket as the other runner tools', async () => {
    const pr = {
      v: TOOL_PROTOCOL_VERSION,
      tool: 'pull-request',
      sessionId,
      title: 'Title',
      body: '',
      draft: false,
    };
    expect(JSON.parse(await raw(JSON.stringify(pr) + '\n'))).toMatchObject({
      exitCode: 0,
      stdout: 'pull-request',
    });
    const review = { v: TOOL_PROTOCOL_VERSION, tool: 'submit-review', sessionId, document: '{}' };
    expect(JSON.parse(await raw(JSON.stringify(review) + '\n'))).toMatchObject({
      exitCode: 0,
      stdout: 'submit-review',
    });
    const orchestrator = {
      v: TOOL_PROTOCOL_VERSION,
      tool: 'orchestrator',
      sessionId,
      requestId: randomUUID(),
      request: { op: 'list_workers' },
    };
    expect(JSON.parse(await raw(JSON.stringify(orchestrator) + '\n'))).toMatchObject({
      exitCode: 0,
      stdout: 'orchestrator',
    });
    expect((await cli('status')).status).toBe(0);
  });
});

describe('commands', () => {
  it('opens an address, completing what an agent types like a URL bar would', async () => {
    const result = await cli('open', 'localhost:3000/app');
    expect(result).toMatchObject({ status: 0, stderr: '' });
    expect(result.stdout).toBe(
      'Opened http://localhost:3000/app\nPage: http://localhost:3000/app (Title of http://localhost:3000/app)\n',
    );
    expect(fake.sent('Page.navigate')).toEqual([{ url: 'http://localhost:3000/app' }]);
    expect(events.map((event) => event.type).slice(0, 2)).toEqual([
      'browser.opened',
      'browser.agent_browsing',
    ]);
    await cli('open', 'example.com');
    expect(fake.sent('Page.navigate')[1]).toEqual({ url: 'https://example.com' });
  });

  it("is not held to the schemes of a user's command: it is the agent's own browser", async () => {
    expect((await cli('open', 'file:///data/workspace/index.html')).status).toBe(0);
    expect(fake.sent('Page.navigate')).toEqual([{ url: 'file:///data/workspace/index.html' }]);
  });

  it('refuses what is not an address, without starting a browser', async () => {
    const result = await cli('open', 'two words');
    expect(result).toEqual({ status: 1, stdout: '', stderr: 'Not an address: two words\n' });
    expect((await cli('open')).stderr).toBe('Missing address\n');
    expect(fake.launches).toBe(0);
  });

  it('reports an address the browser could not open', async () => {
    const result = await cli('open', 'http://down.test/');
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('The browser could not open it: net::ERR_NAME_NOT_RESOLVED\n');
  });

  it('clicks an element with the mouse, at its centre', async () => {
    await cli('open', 'http://localhost/');
    const result = await cli('click', '#greet');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Clicked "Greet"\nPage: http://localhost/');
    expect(fake.sent('Input.dispatchMouseEvent')).toEqual([
      { type: 'mouseMoved', x: 320, y: 240 },
      { type: 'mousePressed', x: 320, y: 240, button: 'left', clickCount: 1 },
      { type: 'mouseReleased', x: 320, y: 240, button: 'left', clickCount: 1 },
    ]);
  });

  it('says so when no element matches or it cannot be seen, and clicks nothing', async () => {
    await cli('open', 'http://localhost/');
    expect(await cli('click', '#missing')).toMatchObject({
      status: 1,
      stderr: 'No element matches #missing\n',
    });
    expect(await cli('click', '#hidden')).toMatchObject({
      status: 1,
      stderr: '#hidden is not visible\n',
    });
    expect(fake.sent('Input.dispatchMouseEvent')).toEqual([]);
  });

  it('types text in a field, and refuses an element that takes none', async () => {
    await cli('open', 'http://localhost/');
    const result = await cli('type', '#name', 'sandbox');
    expect(result).toMatchObject({ status: 0 });
    expect(result.stdout).toContain('Typed 7 characters in #name');
    expect(fake.sent('Input.insertText')).toEqual([{ text: 'sandbox' }]);
    expect(await cli('type', '#plain', 'x')).toMatchObject({
      status: 1,
      stderr: '#plain does not take text\n',
    });
    expect(fake.sent('Input.insertText')).toHaveLength(1);
  });

  it('presses named keys and single characters, and lists the keys for an unknown one', async () => {
    await cli('open', 'http://localhost/');
    expect((await cli('press', 'Enter')).status).toBe(0);
    expect(fake.sent('Input.dispatchKeyEvent')).toEqual([
      { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
      { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
    ]);
    expect((await cli('press', 'a')).status).toBe(0);
    const unknown = await cli('press', 'Hyper');
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain('Unknown key Hyper. Keys: Enter, Tab, Escape');
  });

  it('prints the text of the page or of an element, and the page it is on', async () => {
    await cli('open', 'http://localhost/');
    expect((await cli('text')).stdout).toBe(
      'Served from the sandbox\nPage: http://localhost/ (Title of http://localhost/)\n',
    );
    expect((await cli('text', '#out')).stdout).toContain('Hello, sandbox!\n');
    expect(await cli('text', '#missing')).toMatchObject({ status: 1 });
  });

  it("prints a script's value, cut when it is long, and the page's error when it throws", async () => {
    await cli('open', 'http://localhost/');
    expect(await cli('eval', '1 + 1')).toEqual({ status: 0, stdout: '2\n', stderr: '' });
    expect((await cli('eval', 'nothing')).stdout).toBe('undefined\n');
    const long = await cli('eval', 'long()');
    expect(long.stdout.length).toBeLessThan(MAX_AGENT_OUTPUT_CHARS + 100);
    expect(long.stdout).toContain(`[cut: ${MAX_AGENT_OUTPUT_CHARS + 502} characters in all]`);
    expect(await cli('eval', 'boom()')).toEqual({
      status: 1,
      stdout: '',
      stderr: 'The page reported an error: ReferenceError: boom is not defined\n',
    });
  });

  it('saves a screenshot where the agent asks, relative to its directory', async () => {
    await cli('open', 'http://localhost/');
    const result = await cli('screenshot', 'shots/home.png');
    const path = join(cwd, 'shots', 'home.png');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(
      `Screenshot of http://localhost/ (7 bytes, PNG)\nSaved to ${path}\n`,
    );
    expect([...(await readFile(path))]).toEqual([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    // Without a path: a new file in the temporary directory.
    const saved = /Saved to (.+)\n$/.exec((await cli('screenshot')).stdout)?.[1] ?? '';
    expect(saved.startsWith(tmpdir())).toBe(true);
    await rm(saved, { force: true });
  });

  it('waits for an element, up to the time given', async () => {
    await cli('open', 'http://localhost/');
    expect((await cli('wait', '#greet')).stdout).toContain('#greet is there');
    const started = Date.now();
    expect(await cli('wait', '#late', '0.3')).toMatchObject({
      status: 1,
      stderr: '#late did not appear within 0.3 s\n',
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(280);
    expect((await cli('wait', '#x', '900')).stderr).toContain('up to 60');
  });

  it('scrolls, goes back and forward, reloads and reports where it ends', async () => {
    await cli('open', 'http://localhost/one');
    await cli('open', 'http://localhost/two');
    expect((await cli('scroll', 'down')).stdout).toContain('Scrolled to 640 px');
    expect((await cli('scroll', 'sideways')).status).toBe(1);
    expect((await cli('back')).stdout).toBe(
      'Went back\nPage: http://localhost/one (Title of http://localhost/one)\n',
    );
    expect((await cli('forward')).stdout).toContain('Went forward\nPage: http://localhost/two');
    expect(await cli('forward')).toMatchObject({
      status: 1,
      stderr: 'There is no page to go forward to\n',
    });
    expect((await cli('reload')).stdout).toContain('Reloaded\nPage: http://localhost/two');
  });

  it('reports the status without starting a browser, and closes it', async () => {
    expect((await cli('status')).stdout).toContain('No browser is open');
    expect(fake.launches).toBe(0);
    await cli('open', 'http://localhost/');
    expect((await cli('status')).stdout).toBe(
      'Page: http://localhost/ (Title of http://localhost/)\nBack: no, forward: no\n',
    );
    expect((await cli('close')).stdout).toBe('Closed the browser\n');
    expect(events.at(-1)).toEqual({ type: 'browser.closed', payload: { reason: 'agent' } });
  });

  it('refuses a command it does not know', async () => {
    const result = await cli('teleport', 'home');
    expect(result).toMatchObject({ status: 1, stdout: '' });
    expect(result.stderr).toBe('Unknown command teleport. Try: orch-browser --help\n');
    expect(fake.launches).toBe(0);
  });
});

describe('sessions', () => {
  it('requires the session from the shared tool environment', async () => {
    delete env.ORCH_SESSION_ID;
    expect(await cli('open', 'http://localhost/')).toMatchObject({
      status: 2,
      stderr: 'orch-browser: run this command inside an attached session\n',
    });
    expect(fake.launches).toBe(0);
  });

  it('refuses unknown and detached sessions', async () => {
    env.ORCH_SESSION_ID = randomUUID();
    expect((await cli('open', 'http://localhost/')).stderr).toBe(
      'This session has no browser: it is not attached\n',
    );
    const detached = randomUUID();
    bind(detached, false);
    env.ORCH_SESSION_ID = detached;
    expect((await cli('open', 'http://localhost/')).status).toBe(1);
    expect(fake.launches).toBe(0);
  });
});

describe('browser requests on the tool socket', () => {
  it('rejects invalid browser requests before starting Chromium', async () => {
    const request = {
      v: TOOL_PROTOCOL_VERSION,
      tool: 'browser',
      sessionId,
      command: 'open',
      args: [],
    };
    for (const invalid of [
      { ...request, command: 5 },
      { ...request, args: [1] },
      { ...request, args: Array(17).fill('arg') },
      { ...request, sessionId: 'invalid' },
    ]) {
      expect(JSON.parse(await raw(JSON.stringify(invalid) + '\n'))).toMatchObject({
        exitCode: 2,
        stderr: 'Invalid tool request\n',
      });
    }
    expect(fake.launches).toBe(0);
  });
});

describe('the executable the image installs', () => {
  it('runs as a program: help, a command through the socket, and exit statuses', async () => {
    const help = await execFileAsync(bundles.cli, ['--help']);
    expect(help.stdout).toBe(BROWSER_TOOL_HELP);

    const opened = await execFileAsync(bundles.cli, ['open', 'localhost:4000'], {
      env: { ...process.env, ...env },
      cwd,
    });
    expect(opened.stdout).toContain('Opened http://localhost:4000\nPage: http://localhost:4000');
    expect(opened.stderr).toBe('');

    const failed = await execFileAsync(bundles.cli, ['click', '#missing'], {
      env: { ...process.env, ...env },
    }).catch((error: unknown) => error as { code: number; stderr: string });
    expect(failed).toMatchObject({ code: 1, stderr: 'No element matches #missing\n' });

    const unreachable = await execFileAsync(bundles.cli, ['status'], {
      env: { ...process.env, ...env, ORCH_RUNNER_SOCKET: join(dataDir, 'nothing.sock') },
    }).catch((error: unknown) => error as { code: number; stderr: string });
    expect(unreachable).toMatchObject({ code: 2 });
  });
});
