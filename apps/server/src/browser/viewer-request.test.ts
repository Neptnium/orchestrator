import { isOwnOrigin } from '../common/request-origin.js';
import { randomUUID } from 'node:crypto';
import {
  BROWSER_RPC_TIMEOUT_MS,
  browserStreamPath,
  MAX_BROWSER_ERROR_MESSAGE_LENGTH,
  MAX_BROWSER_REQUESTS_IN_FLIGHT,
  type BrowserRequestMessage,
} from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { secrets } from '../common/secrets.js';
import { BrowserRequests } from './browser-requests.js';
import { cookieValue, isViewerStreamPath, viewerStreamSession } from './viewer-request.js';

const sessionId = randomUUID();

describe('viewer stream request', () => {
  it("recognises the protocol's stream path and reads its session", () => {
    expect(viewerStreamSession(browserStreamPath(sessionId))).toBe(sessionId);
    expect(viewerStreamSession(`${browserStreamPath(sessionId)}?x=1`)).toBe(sessionId);
    expect(isViewerStreamPath(browserStreamPath(sessionId))).toBe(true);
    // A bad id is this module's to refuse; other paths are not its business.
    expect(isViewerStreamPath('/api/sessions/not-a-uuid/browser/stream')).toBe(true);
    expect(viewerStreamSession('/api/sessions/not-a-uuid/browser/stream')).toBeNull();
    for (const path of [
      '/api/runner',
      `/api/sessions/${sessionId}/stream`,
      `/api/sessions/${sessionId}/browser/commands`,
      `/api/sessions/${sessionId}/browser/stream/extra`,
      `/api/sessions/${sessionId}/x/browser/stream`,
      undefined,
    ]) {
      expect(isViewerStreamPath(path), String(path)).toBe(false);
      expect(viewerStreamSession(path), String(path)).toBeNull();
    }
  });

  it('accepts an upgrade from its own origin only', () => {
    const direct = { host: 'orch.example.com:8080', origin: 'http://orch.example.com:8080' };
    expect(isOwnOrigin(direct, false, null)).toBe(true);
    // Another site, another port, another scheme.
    expect(isOwnOrigin({ ...direct, origin: 'http://evil.example' }, false, null)).toBe(false);
    expect(isOwnOrigin({ ...direct, origin: 'http://orch.example.com:9090' }, false, null)).toBe(
      false,
    );
    expect(isOwnOrigin({ ...direct, origin: 'https://orch.example.com:8080' }, false, null)).toBe(
      false,
    );
    expect(isOwnOrigin({ ...direct, origin: 'https://orch.example.com:8080' }, true, null)).toBe(
      true,
    );
    expect(isOwnOrigin({ ...direct, origin: 'null' }, false, null)).toBe(false);
    // Cross-site fetch metadata is refused whatever the origin says.
    expect(isOwnOrigin({ ...direct, 'sec-fetch-site': 'cross-site' }, false, null)).toBe(false);
    expect(isOwnOrigin({ host: direct.host, 'sec-fetch-site': 'cross-site' }, false, null)).toBe(
      false,
    );
    expect(isOwnOrigin({ ...direct, 'sec-fetch-site': 'same-origin' }, false, null)).toBe(true);
  });

  it('compares with the configured public origin, and ignores the Host then', () => {
    const publicOrigin = 'https://orch.example.com';
    const behindProxy = { host: 'server:3000', origin: publicOrigin };
    expect(isOwnOrigin(behindProxy, false, publicOrigin)).toBe(true);
    expect(isOwnOrigin(behindProxy, false, null)).toBe(false);
    expect(
      isOwnOrigin({ host: 'server:3000', origin: 'http://server:3000' }, false, publicOrigin),
    ).toBe(false);
    // Forwarded headers decide nothing.
    expect(
      isOwnOrigin(
        { host: 'server:3000', origin: 'https://evil.example', 'x-forwarded-host': 'evil.example' },
        false,
        null,
      ),
    ).toBe(false);
  });

  it('lets a request without Origin through to the cookie check, and refuses a forged Host', () => {
    // Not a browser: browsers always send Origin on a WebSocket handshake.
    expect(isOwnOrigin({ host: 'localhost:3000' }, false, null)).toBe(true);
    expect(isOwnOrigin({ origin: 'http://localhost:3000' }, false, null)).toBe(false);
    for (const host of ['evil.example/@localhost:3000', 'a b', 'x\\y', 'h?x', 'h#x', 'a,b']) {
      expect(isOwnOrigin({ host, origin: `http://${host}` }, false, null), host).toBe(false);
    }
  });

  it('reads the login cookie among others', () => {
    expect(cookieValue('orch_sid=abc', 'orch_sid')).toBe('abc');
    expect(cookieValue('theme=dark; orch_sid=a%2Bb ; other=1', 'orch_sid')).toBe('a+b');
    expect(cookieValue('xorch_sid=abc; orch_sidx=def', 'orch_sid')).toBeNull();
    expect(cookieValue('orch_sid=', 'orch_sid')).toBeNull();
    expect(cookieValue('orch_sid=%E0%A4%A', 'orch_sid')).toBe('%E0%A4%A');
    expect(cookieValue(undefined, 'orch_sid')).toBeNull();
  });
});

describe('BrowserRequests', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup() {
    const requests = new BrowserRequests();
    const sent: BrowserRequestMessage[] = [];
    const send = (message: BrowserRequestMessage): boolean => {
      sent.push(message);
      return true;
    };
    return { requests, sent, send };
  }

  it('sends one message per request and resolves with the response that names it', async () => {
    const { requests, sent, send } = setup();
    const first = requests.request(sessionId, { op: 'reload' }, send);
    const second = requests.request(sessionId, { op: 'back' }, send);
    expect(sent.map((message) => message.request.op)).toEqual(['reload', 'back']);
    expect(sent[0]).toMatchObject({ type: 'browser.request', sessionId });
    expect(sent[0]?.requestId).not.toBe(sent[1]?.requestId);
    // Answered out of order.
    requests.receive({
      type: 'browser.response',
      requestId: sent[1]!.requestId,
      sessionId,
      result: { status: 'error', error: { code: 'no_browser', message: 'none' } },
    });
    requests.receive({
      type: 'browser.response',
      requestId: sent[0]!.requestId,
      sessionId,
      result: { status: 'ok' },
    });
    expect(await first).toEqual({ status: 'ok' });
    expect(await second).toEqual({
      status: 'error',
      error: { code: 'no_browser', message: 'none' },
    });
    expect(requests.inFlight).toBe(0);
  });

  it('ignores a response for another session, an unknown request, or a second one', async () => {
    const { requests, sent, send } = setup();
    const pending = requests.request(sessionId, { op: 'reload' }, send);
    const requestId = sent[0]!.requestId;
    requests.receive({
      type: 'browser.response',
      requestId,
      sessionId: randomUUID(),
      result: { status: 'ok' },
    });
    requests.receive({
      type: 'browser.response',
      requestId: randomUUID(),
      sessionId,
      result: { status: 'ok' },
    });
    expect(requests.inFlight).toBe(1);
    const failed = { status: 'error', error: { code: 'internal', message: 'x' } } as const;
    requests.receive({ type: 'browser.response', requestId, sessionId, result: failed });
    requests.receive({ type: 'browser.response', requestId, sessionId, result: { status: 'ok' } });
    expect(await pending).toEqual(failed);
  });

  it('fails with busy above the limit, without sending', async () => {
    const { requests, sent, send } = setup();
    for (let index = 0; index < MAX_BROWSER_REQUESTS_IN_FLIGHT; index++) {
      void requests.request(sessionId, { op: 'reload' }, send);
    }
    expect(await requests.request(sessionId, { op: 'reload' }, send)).toMatchObject({
      error: { code: 'busy' },
    });
    expect(sent).toHaveLength(MAX_BROWSER_REQUESTS_IN_FLIGHT);
    requests.close();
  });

  it('fails with timeout after the protocol delay, and drops the late response', async () => {
    vi.useFakeTimers();
    const { requests, sent, send } = setup();
    const pending = requests.request(sessionId, { op: 'reload' }, send);
    await vi.advanceTimersByTimeAsync(BROWSER_RPC_TIMEOUT_MS - 1);
    expect(requests.inFlight).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ error: { code: 'timeout' } });
    requests.receive({
      type: 'browser.response',
      requestId: sent[0]!.requestId,
      sessionId,
      result: { status: 'ok' },
    });
    expect(requests.inFlight).toBe(0);
  });

  it('fails with runner_unavailable when the message cannot be sent or the connection closes', async () => {
    const { requests, send } = setup();
    expect(await requests.request(sessionId, { op: 'reload' }, () => false)).toMatchObject({
      error: { code: 'runner_unavailable' },
    });
    expect(
      await requests.request(sessionId, { op: 'reload' }, () => {
        throw new Error('socket gone');
      }),
    ).toMatchObject({ error: { code: 'runner_unavailable' } });
    const pending = [
      requests.request(sessionId, { op: 'reload' }, send),
      requests.request(sessionId, { op: 'back' }, send),
    ];
    requests.close();
    for (const result of await Promise.all(pending)) {
      expect(result).toMatchObject({ error: { code: 'runner_unavailable' } });
    }
    expect(requests.inFlight).toBe(0);
  });

  it("removes a secret the server knows from the runner's message, and cuts it", async () => {
    const secret = `relay-secret-${randomUUID()}`;
    secrets.add(secret);
    const { requests, sent, send } = setup();
    const pending = requests.request(sessionId, { op: 'reload' }, send);
    requests.receive({
      type: 'browser.response',
      requestId: sent[0]!.requestId,
      sessionId,
      result: {
        status: 'error',
        error: { code: 'navigation_failed', message: `token ${secret} ${'x'.repeat(980)}` },
      },
    });
    const result = await pending;
    expect(result.status).toBe('error');
    if (result.status !== 'error') return;
    expect(result.error.message.startsWith('token [redacted] xxx')).toBe(true);
    expect(result.error.message.length).toBeLessThanOrEqual(MAX_BROWSER_ERROR_MESSAGE_LENGTH);
  });
});
