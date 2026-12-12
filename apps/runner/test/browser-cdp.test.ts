// CdpConnection against the fake DevTools endpoint: commands, answers, events,
// timeouts and a connection that closes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { CdpConnection, CdpError, type CdpEvent } from '../src/browser/cdp.js';
import { FakeCdpBrowser } from './fake-cdp.js';
import { testLog, waitFor } from './helpers.js';

let fake: FakeCdpBrowser;
let cdp: CdpConnection;

beforeEach(async () => {
  fake = await FakeCdpBrowser.start();
  // A launch gives the fake its first page.
  await fake.launcher({
    executable: '/fake',
    noSandbox: false,
    viewport: { width: 1280, height: 800 },
    profileRoot: '/tmp',
    log: testLog,
  });
  cdp = await CdpConnection.connect(fake.endpoint, 2000);
});

afterEach(async () => {
  vi.restoreAllMocks();
  cdp.close();
  await fake.close();
});

describe('CdpConnection', () => {
  it('sends a command and resolves with its result, each answer to its own command', async () => {
    const [targets, history] = await Promise.all([
      cdp.send<{ targetInfos: { targetId: string }[] }>('Target.getTargets'),
      cdp.send<{ currentIndex: number }>('Page.getNavigationHistory', {}, 'session-1'),
    ]);
    expect(targets.targetInfos).toHaveLength(1);
    expect(history.currentIndex).toBe(0);
    expect(fake.commands.map((command) => command.method)).toEqual([
      'Target.getTargets',
      'Page.getNavigationHistory',
    ]);
    expect(fake.commands[1]?.sessionId).toBe('session-1');
    expect(fake.commands[0]?.sessionId).toBeUndefined();
  });

  it('does not fail when the socket reports a successful write with null', async () => {
    // What newer Node versions pass to the write callback on success.
    type Send = (this: WebSocket, data: string, callback: (error?: Error | null) => void) => void;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the socket as `this`
    const send = WebSocket.prototype.send as Send;
    vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (
      this: WebSocket,
      data: unknown,
      callback?: unknown,
    ) {
      // The fake endpoint's own sockets send too, without a callback.
      send.call(this, data as string, () => {
        if (typeof callback === 'function') (callback as (error: Error | null) => void)(null);
      });
    } as typeof WebSocket.prototype.send);
    await expect(cdp.send('Target.getTargets')).resolves.toHaveProperty('targetInfos');
  });

  it('rejects with what the browser answered when it refuses a command', async () => {
    fake.refuse.set('Page.startScreencast', 1);
    const error = await cdp.send('Page.startScreencast', {}, 'session-1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CdpError);
    expect(error).toMatchObject({ reason: 'protocol', message: 'Not attached to an active page' });
    // The connection is still usable.
    await expect(cdp.send('Target.getTargets')).resolves.toBeDefined();
  });

  it('rejects a command the browser does not answer in time, and ignores its late answer', async () => {
    const started = Date.now();
    const error = await cdp
      .send('Page.navigate', { url: 'http://slow.test/' }, 'session-1', 150)
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: 'timeout' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    await expect(cdp.send('Target.getTargets')).resolves.toBeDefined();
  });

  it('hands events to its listeners in order, until they leave', async () => {
    const seen: CdpEvent[] = [];
    const off = cdp.onEvent((event) => seen.push(event));
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    await cdp.send('Page.navigate', { url: 'http://localhost/a' }, 'session-1');
    await waitFor(() => seen.some((event) => event.method === 'Page.frameNavigated'), 'events');
    expect(seen.map((event) => event.method)).toEqual([
      'Target.targetCreated',
      'Page.frameNavigated',
      'Target.targetInfoChanged',
    ]);
    expect(seen[1]).toMatchObject({
      sessionId: 'session-1',
      params: { frame: { url: 'http://localhost/a' } },
    });
    expect(seen[0]?.sessionId).toBeUndefined();
    off();
    await cdp.send('Page.navigate', { url: 'http://localhost/b' }, 'session-1');
    expect(seen).toHaveLength(3);
  });

  it('fails what is waiting, and what comes later, when the connection closes', async () => {
    const waiting = cdp.send('Page.navigate', { url: 'http://slow.test/' }, 'session-1', 5000);
    fake.crash();
    await expect(waiting).rejects.toMatchObject({ reason: 'closed' });
    await cdp.closed;
    expect(cdp.isOpen).toBe(false);
    await expect(cdp.send('Target.getTargets')).rejects.toMatchObject({ reason: 'closed' });
  });

  it('reports an endpoint that is not there', async () => {
    const endpoint = fake.endpoint;
    cdp.close();
    await fake.close();
    await expect(CdpConnection.connect(endpoint, 1000)).rejects.toMatchObject({ reason: 'closed' });
    fake = await FakeCdpBrowser.start();
  });
});
