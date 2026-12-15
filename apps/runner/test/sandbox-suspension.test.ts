import { PROTOCOL_VERSION, RUNNER_WS_PATH, SANDBOX_SUSPENDED_EXIT_CODE } from '@app/protocol';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { type WebSocket, WebSocketServer } from 'ws';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  DEFAULT_CONNECTION_TIMINGS,
  type ConnectionHandlers,
  ServerConnection,
} from '../src/connection/server-connection.js';
import { BUNDLE_HOOK_TIMEOUT_MS, buildBundles } from './bundles.js';
import { Harness, promptCommand, testLog, TOKEN, waitFor } from './helpers.js';

const timeoutMs = 60_000;

function connection(
  url: string,
  onTimeout: () => void,
  handlers: Partial<ConnectionHandlers> = {},
) {
  return new ServerConnection({
    url,
    token: TOKEN,
    timings: { ...DEFAULT_CONNECTION_TIMINGS, deadConnectionTimeoutMs: 2 * timeoutMs },
    orphanStop: { timeoutMs, onTimeout },
    log: testLog,
    handlers: {
      onOpen: () => {},
      onClose: () => {},
      onMessage: () => {},
      ...handlers,
    },
  });
}

it('expires one minute after startup even when no connection was ever opened', async () => {
  const harness = await Harness.create();
  await harness.server.close();
  vi.useFakeTimers();
  const suspend = vi.fn();
  const runner = connection(`${harness.config().serverUrl}${RUNNER_WS_PATH}`, suspend);
  try {
    runner.start();
    await vi.advanceTimersByTimeAsync(timeoutMs - 1);
    expect(suspend).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(suspend).toHaveBeenCalledOnce();
  } finally {
    await runner.stop();
    vi.useRealTimers();
    await harness.cleanup();
  }
});

it('cancels the countdown on welcome and starts a fresh one on disconnection', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Missing test port');
  const welcome = {
    type: 'welcome',
    protocolVersion: PROTOCOL_VERSION,
    sandboxId: randomUUID(),
    acked: [],
    closed: [],
  };
  let accept = false;
  server.on('connection', (socket) => {
    if (accept) socket.send(JSON.stringify(welcome));
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const suspend = vi.fn();
  const lifecycle = new EventEmitter();
  const runner = connection(`ws://127.0.0.1:${address.port}`, suspend, {
    onOpen: () => {
      lifecycle.emit('open');
    },
    onMessage: (message) => {
      if (message.type === 'welcome') lifecycle.emit('welcome');
    },
    onClose: () => {
      lifecycle.emit('close');
    },
  });
  try {
    const initialPeer = new Promise<WebSocket>((resolve) => server.once('connection', resolve));
    const opened = once(lifecycle, 'open');
    runner.start();
    const [first] = await Promise.all([initialPeer, opened]);
    vi.advanceTimersByTime(timeoutMs - 1_000);
    accept = true;
    const reconnect = new Promise<WebSocket>((resolve) => server.once('connection', resolve));
    const firstClose = once(lifecycle, 'close');
    const welcomed = once(lifecycle, 'welcome');
    first.terminate();
    await firstClose;
    await vi.advanceTimersByTimeAsync(500);
    const [second] = await Promise.all([reconnect, welcomed]);
    vi.advanceTimersByTime(501);
    expect(suspend).not.toHaveBeenCalled();

    accept = false;
    const secondClose = once(lifecycle, 'close');
    second.terminate();
    await secondClose;
    vi.advanceTimersByTime(timeoutMs - 1);
    expect(suspend).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(suspend).toHaveBeenCalledOnce();
  } finally {
    for (const socket of server.clients) socket.terminate();
    await runner.stop();
    vi.useRealTimers();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
});

let runnerBundle: string;
let cleanupBundles: (() => Promise<void>) | undefined;
beforeAll(async () => {
  const bundles = await buildBundles();
  runnerBundle = bundles.runner;
  cleanupBundles = () => bundles.cleanup();
}, BUNDLE_HOOK_TIMEOUT_MS);
afterAll(async () => cleanupBundles?.());

function startProcess(harness: Harness, minutes: string, env: NodeJS.ProcessEnv = {}) {
  const config = harness.config();
  const child = spawn(process.execPath, [runnerBundle], {
    env: {
      PATH: process.env.PATH,
      ORCH_SERVER_URL: config.serverUrl,
      ORCH_SANDBOX_ID: config.sandboxId,
      ORCH_RUNNER_TOKEN: TOKEN,
      ORCH_DATA_DIR: config.dataDir,
      ORCH_FAKE_SPEED: String(config.fakeSpeed),
      ORCH_SANDBOX_ORPHAN_STOP_MINUTES: minutes,
      ORCH_BROWSER_EXECUTABLE: '/nonexistent',
      ORCH_LOG_LEVEL: 'silent',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return { child, exited: once(child, 'exit') };
}

it('exits with the suspended code when orphaned', async () => {
  const harness = await Harness.create();
  await harness.server.close();
  const { child, exited } = startProcess(harness, '0.01');
  try {
    await expect(exited).resolves.toEqual([SANDBOX_SUSPENDED_EXIT_CODE, null]);
  } finally {
    child.kill('SIGKILL');
    await harness.cleanup();
  }
});

it('forces exit when a second signal arrives during graceful shutdown', async () => {
  const harness = await Harness.create();
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Missing test port');
  const hello = new Promise<WebSocket>((resolve) => {
    server.once('connection', (socket) => {
      socket.once('message', () => {
        resolve(socket);
      });
    });
  });
  const { child, exited } = startProcess(harness, '0', {
    ORCH_SERVER_URL: `ws://127.0.0.1:${address.port}`,
    ORCH_LOG_LEVEL: 'info',
  });
  let logs = '';
  child.stdout.on('data', (chunk: Buffer) => {
    logs += chunk.toString('utf8');
  });
  try {
    const socket = await hello;
    socket.pause();
    child.kill('SIGTERM');
    await waitFor(() => logs.includes('Suspending runner'), 'first signal handler');
    child.kill('SIGINT');
    await expect(exited).resolves.toEqual([1, null]);
  } finally {
    child.kill('SIGKILL');
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    await harness.cleanup();
  }
});

it('exits with the suspended code on SIGTERM and replays its uncommitted events', async () => {
  const harness = await Harness.create();
  const { child, exited } = startProcess(harness, '0');
  try {
    const id = randomUUID();
    await waitFor(() => harness.server.welcomedCount === 1, 'runner welcome');
    await harness.attach(id);
    harness.server.commitEvents = false;
    harness.server.sendCommand(promptCommand(id, '[fake:remember] violet'));
    await waitFor(
      () => harness.server.received.some((event) => event.type === 'turn.completed'),
      'uncommitted turn completion',
    );
    expect(harness.storage.ofType(id, 'turn.completed')).toHaveLength(0);
    child.kill('SIGTERM');
    await expect(exited).resolves.toEqual([SANDBOX_SUSPENDED_EXIT_CODE, null]);
    harness.server.commitEvents = true;
    await harness.startRunner();
    await harness.nth(id, 'turn.completed', 1);
  } finally {
    child.kill('SIGKILL');
    await harness.cleanup();
  }
});
