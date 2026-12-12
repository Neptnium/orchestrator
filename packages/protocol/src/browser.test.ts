import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import {
  BROWSER_AGENT_IDLE_MS,
  BROWSER_CLOSE_REASONS,
  BROWSER_ERROR_CODES,
  BROWSER_ERROR_HTTP_STATUS,
  BROWSER_FRAME_BACKPRESSURE_BYTES,
  BROWSER_FRAME_FORMATS,
  BROWSER_FRAME_KIND,
  BROWSER_FRAME_MEDIA_TYPES,
  BROWSER_FRAME_MIN_INTERVAL_MS,
  BROWSER_FRAME_PREFIX_BYTES,
  BROWSER_FRAME_VERSION,
  BROWSER_NAVIGATED_MIN_INTERVAL_MS,
  BROWSER_NAVIGATION_SOURCES,
  BROWSER_NAVIGATION_TIMEOUT_MS,
  BROWSER_RPC_TIMEOUT_MS,
  BROWSER_URL_SCHEMES,
  BrowserApiErrorSchema,
  BrowserCloseReasonSchema,
  BrowserCommandSchema,
  BrowserErrorCodeSchema,
  BrowserErrorSchema,
  BrowserFrameError,
  BrowserFrameFormatSchema,
  type BrowserFrameMeta,
  BrowserFrameMetaSchema,
  BrowserNavigateUrlSchema,
  BrowserNavigationSourceSchema,
  BrowserRequestMessageSchema,
  BrowserRequestSchema,
  BrowserResponseMessageSchema,
  BrowserRpcResultSchema,
  browserState,
  browserStreamPath,
  browserUrlHost,
  browserUrlLabel,
  BrowserViewerMessageSchema,
  BrowserViewportSchema,
  canSendBrowserFrame,
  CLOSED_BROWSER_STATE,
  decodeBrowserFrame,
  encodeBrowserFrame,
  type EventBody,
  FRAME_BUDGET_BYTES,
  isBrowserNavigateUrl,
  MAX_BROWSER_ERROR_MESSAGE_LENGTH,
  MAX_BROWSER_FRAME_BYTES,
  MAX_BROWSER_FRAME_META_BYTES,
  MAX_BROWSER_FRAME_RATE,
  MAX_BROWSER_REQUESTS_IN_FLIGHT,
  MAX_BROWSER_TITLE_LENGTH,
  MAX_BROWSER_URL_LENGTH,
  MAX_BROWSER_VIEWERS_PER_SESSION,
  MAX_BROWSER_VIEWPORT_SIDE,
  normalizeBrowserUrlInput,
  parseEventPayload,
  parseRunnerMessage,
  parseServerMessage,
  REDACTED,
  RUNNER_CAPABILITIES,
  SecretRedactor,
  type SessionEvent,
} from './index.js';

const SESSION = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e72';
const STREAM = '9e6b6a1d-0000-4000-8000-0000000000b1';
const REQUEST = '5d1e6a1d-0000-4000-8000-0000000000b1';
const TS = '2026-12-12T10:02:02.000Z';
const PAGE = 'http://localhost:8080/challenges/speed-trap';

/**
 * Numbers event bodies into a log.
 *
 * @param bodies - Event bodies, in order.
 * @returns The events, with seq from 1.
 */
function numbered(bodies: EventBody[]): SessionEvent[] {
  return bodies.map((body, index) => ({ ...body, seq: index + 1, ts: TS }));
}

const opened: EventBody = {
  type: 'browser.opened',
  payload: { viewport: { width: 1280, height: 800 } },
};
const navigated: EventBody = {
  type: 'browser.navigated',
  payload: {
    url: PAGE,
    title: 'Challenges',
    canGoBack: false,
    canGoForward: false,
    source: 'agent',
  },
};
const browsing = (active: boolean): EventBody => ({
  type: 'browser.agent_browsing',
  payload: { active, turnId: 't-1' },
});
const closed: EventBody = { type: 'browser.closed', payload: { reason: 'agent' } };

describe('browser enums', () => {
  it.each([
    ['navigation sources', BrowserNavigationSourceSchema, BROWSER_NAVIGATION_SOURCES],
    ['close reasons', BrowserCloseReasonSchema, BROWSER_CLOSE_REASONS],
    ['error codes', BrowserErrorCodeSchema, BROWSER_ERROR_CODES],
    ['frame formats', BrowserFrameFormatSchema, BROWSER_FRAME_FORMATS],
  ] as const)('accept the %s, and nothing else', (_name, schema, values) => {
    for (const value of values) expect(schema.parse(value)).toBe(value);
    for (const other of ['nope', '', null, 1, values[0].toUpperCase()]) {
      expect(schema.safeParse(other).success).toBe(false);
    }
  });
});

describe('the capability', () => {
  it('is announced as browser', () => {
    expect(RUNNER_CAPABILITIES).toContain('browser');
  });
});

describe('browser viewport', () => {
  it('accepts sizes in CSS pixels', () => {
    expect(BrowserViewportSchema.parse({ width: 1280, height: 800 })).toEqual({
      width: 1280,
      height: 800,
    });
    expect(
      BrowserViewportSchema.safeParse({ width: MAX_BROWSER_VIEWPORT_SIDE, height: 1 }).success,
    ).toBe(true);
  });

  it.each([
    ['a zero width', { width: 0, height: 800 }],
    ['a fractional height', { width: 1280, height: 800.5 }],
    ['a side past the limit', { width: MAX_BROWSER_VIEWPORT_SIDE + 1, height: 800 }],
    ['a missing height', { width: 1280 }],
  ])('rejects %s', (_name, viewport) => {
    expect(BrowserViewportSchema.safeParse(viewport).success).toBe(false);
  });
});

describe('URLs a user may open', () => {
  it('are http and https only', () => {
    expect(BROWSER_URL_SCHEMES).toEqual(['http', 'https']);
  });

  it.each([
    PAGE,
    'https://example.com',
    'https://example.com/docs?q=1#top',
    'HTTPS://Example.com/x',
    'http://127.0.0.1:9000/',
    'http://[::1]:3000/',
    'http://web:3000/health',
    'https://xn--caf-dma.fr/',
    'https://café.fr/menu',
    'https://example.com/a%20b',
  ])('accepts %s', (url) => {
    expect(isBrowserNavigateUrl(url)).toBe(true);
    expect(BrowserNavigateUrlSchema.parse(url)).toBe(url);
  });

  it.each([
    ['another scheme: javascript', 'javascript:alert(1)'],
    ['another scheme: file', 'file:///etc/passwd'],
    ['another scheme: data', 'data:text/html,<script>alert(1)</script>'],
    ['another scheme: about', 'about:blank'],
    ['another scheme: view-source', 'view-source:http://example.com'],
    ['another scheme: blob', 'blob:http://example.com/1'],
    ['another scheme: ws', 'ws://example.com'],
    ['another scheme: ftp', 'ftp://example.com'],
    ['another scheme: chrome', 'chrome://settings'],
    ['a user and a password', 'http://user:secret@example.com/'],
    ['a user alone', 'https://user@example.com/'],
    ['no scheme', 'example.com'],
    ['a scheme without slashes', 'http:example.com'],
    ['a protocol-relative address', '//example.com'],
    ['no host', 'http://'],
    ['an empty host before the path', 'http:///example.com'],
    ['a leading space', ' http://example.com'],
    ['a trailing line break', 'http://example.com\n'],
    ['a space in the path', 'http://example.com/a b'],
    ['a tab in the host', 'http://exa\tmple.com'],
    ['a NUL', 'http://example.com/\u0000'],
    ['a no-break space', 'http://example.com/\u00a0'],
    ['a backslash', 'http://example.com\\@evil.test'],
    ['an empty string', ''],
  ])('rejects %s', (_name, url) => {
    expect(isBrowserNavigateUrl(url)).toBe(false);
    expect(BrowserNavigateUrlSchema.safeParse(url).success).toBe(false);
  });

  it('are at most 2,048 characters long', () => {
    const base = 'https://example.com/';
    const longest = base + 'a'.repeat(MAX_BROWSER_URL_LENGTH - base.length);
    expect(longest).toHaveLength(MAX_BROWSER_URL_LENGTH);
    expect(BrowserNavigateUrlSchema.safeParse(longest).success).toBe(true);
    expect(BrowserNavigateUrlSchema.safeParse(`${longest}a`).success).toBe(false);
    expect(isBrowserNavigateUrl(`${longest}a`)).toBe(false);
  });

  it('are strings, nothing else', () => {
    expect(BrowserNavigateUrlSchema.safeParse(null).success).toBe(false);
    expect(BrowserNavigateUrlSchema.safeParse(new URL(PAGE)).success).toBe(false);
  });
});

describe('what a user types in the URL bar', () => {
  it.each([
    ['localhost:8080/challenges/speed-trap', PAGE],
    ['  localhost:8080/challenges/speed-trap  ', PAGE],
    ['localhost', 'http://localhost'],
    ['app.localhost:5173', 'http://app.localhost:5173'],
    ['127.0.0.1:9000', 'http://127.0.0.1:9000'],
    ['[::1]:3000/x', 'http://[::1]:3000/x'],
    ['web:3000/health', 'http://web:3000/health'],
    ['example.com', 'https://example.com'],
    ['example.com/docs?q=a#b', 'https://example.com/docs?q=a#b'],
    ['example.com:8443/a', 'https://example.com:8443/a'],
    ['https://example.com/x', 'https://example.com/x'],
    ['HTTP://Example.com', 'HTTP://Example.com'],
  ])('turns %s into %s', (input, url) => {
    expect(normalizeBrowserUrlInput(input)).toBe(url);
    expect(BrowserNavigateUrlSchema.safeParse(url).success).toBe(true);
  });

  it.each([
    ['nothing', ''],
    ['spaces', '   '],
    ['several words', 'speed trap write-up'],
    ['a sentence with a domain in it', 'what is example.com'],
    ['a single word', 'readme'],
    ['a time', '12:30'],
    ['javascript', 'javascript:alert(1)'],
    ['data', 'data:text/html,hi'],
    ['file with slashes', 'file:///etc/passwd'],
    ['file without slashes', 'file:/etc/passwd'],
    ['about', 'about:blank'],
    ['mailto', 'mailto:elf@example.com'],
    ['a Windows path', 'C:\\Users\\elf'],
    ['a scheme without slashes', 'http:example.com'],
    ['a user and a password', 'user:secret@example.com'],
    ['a user alone', 'user@example.com'],
    ['another scheme with slashes', 'ftp://example.com'],
    ['an address with a space', 'example.com/a b'],
  ])('gives null for %s', (_name, input) => {
    expect(normalizeBrowserUrlInput(input)).toBeNull();
  });

  it('never returns a URL the schema refuses', () => {
    for (const input of ['a.b', 'x:1', 'localhost:99999', 'example.com:port', '[::1', 'a..b']) {
      const url = normalizeBrowserUrlInput(input);
      if (url !== null) expect(isBrowserNavigateUrl(url)).toBe(true);
    }
  });
});

describe('how a URL is shown', () => {
  it('drops the scheme and the slash of a bare origin', () => {
    expect(browserUrlLabel(PAGE)).toBe('localhost:8080/challenges/speed-trap');
    expect(browserUrlLabel('https://example.com/')).toBe('example.com');
    expect(browserUrlLabel('https://example.com')).toBe('example.com');
    expect(browserUrlLabel('HTTPS://example.com/a/')).toBe('example.com/a/');
    expect(browserUrlLabel('https://example.com/?q=1')).toBe('example.com/?q=1');
  });

  it('keeps anything else as it is', () => {
    expect(browserUrlLabel('about:blank')).toBe('about:blank');
    expect(browserUrlLabel(`http://${REDACTED}/x`)).toBe(`${REDACTED}/x`);
    expect(browserUrlLabel('')).toBe('');
  });

  it('names the host with its port', () => {
    expect(browserUrlHost(PAGE)).toBe('localhost:8080');
    expect(browserUrlHost('https://example.com/a?b')).toBe('example.com');
    expect(browserUrlHost('about:blank')).toBeNull();
    expect(browserUrlHost('file:///etc/passwd')).toBeNull();
    expect(browserUrlHost('not a url')).toBeNull();
  });
});

describe('browser events', () => {
  it('parse, and parsing adds nothing', () => {
    for (const event of [opened, navigated, browsing(true), browsing(false), closed]) {
      expect(parseEventPayload(event.type, event.payload)).toEqual(event.payload);
    }
    expect(BROWSER_NAVIGATION_SOURCES).toEqual(['agent', 'user']);
    expect(BROWSER_CLOSE_REASONS).toEqual(['agent', 'idle', 'crashed']);
  });

  it('carry an address that is plain text, so a redacted one stays valid', () => {
    const redactor = new SecretRedactor();
    redactor.add('localhost:8080');
    redactor.add('Challenges');
    const payload = parseEventPayload('browser.navigated', navigated.payload);
    const redacted = redactor.redactEventPayload('browser.navigated', payload);
    expect(redacted).toEqual({
      ...payload,
      url: `http://${REDACTED}/challenges/speed-trap`,
      title: REDACTED,
    });
    expect(parseEventPayload('browser.navigated', redacted)).toEqual(redacted);
  });

  it('cut a redacted address and title back to their limits', () => {
    const secret = 'tok_1234';
    const redactor = new SecretRedactor();
    redactor.add(secret);
    const start = `https://example.com/?t=${secret}`;
    const payload = parseEventPayload('browser.navigated', {
      ...navigated.payload,
      url: `${start}${'a'.repeat(MAX_BROWSER_URL_LENGTH - start.length)}`,
      title: `${secret}${'t'.repeat(MAX_BROWSER_TITLE_LENGTH - secret.length)}`,
    });
    expect(payload.url).toHaveLength(MAX_BROWSER_URL_LENGTH);
    const redacted = redactor.redactEventPayload('browser.navigated', payload);
    expect(redacted.url).toHaveLength(MAX_BROWSER_URL_LENGTH);
    expect(redacted.title).toHaveLength(MAX_BROWSER_TITLE_LENGTH);
    expect(redacted.url).toContain(REDACTED);
    expect(parseEventPayload('browser.navigated', redacted)).toEqual(redacted);
  });

  it('accept any text as an address, also one no user could ask for', () => {
    for (const url of ['about:blank', 'chrome-error://chromewebdata/', 'data:text/html,x']) {
      expect(() =>
        parseEventPayload('browser.navigated', { ...navigated.payload, url }),
      ).not.toThrow();
    }
    expect(() =>
      parseEventPayload('browser.navigated', { ...navigated.payload, title: '' }),
    ).not.toThrow();
  });

  it.each([
    ['an opened browser without viewport', 'browser.opened', {}],
    [
      'an opened browser with an empty viewport',
      'browser.opened',
      { viewport: { width: 0, height: 0 } },
    ],
    ['a navigation without address', 'browser.navigated', { ...navigated.payload, url: '' }],
    [
      'a navigation with an address past the limit',
      'browser.navigated',
      { ...navigated.payload, url: 'a'.repeat(MAX_BROWSER_URL_LENGTH + 1) },
    ],
    [
      'a navigation with a title past the limit',
      'browser.navigated',
      { ...navigated.payload, title: 't'.repeat(MAX_BROWSER_TITLE_LENGTH + 1) },
    ],
    ['a navigation with a null title', 'browser.navigated', { ...navigated.payload, title: null }],
    [
      'a navigation that does not say whether back works',
      'browser.navigated',
      { ...navigated.payload, canGoBack: undefined },
    ],
    [
      'a navigation by somebody else',
      'browser.navigated',
      { ...navigated.payload, source: 'page' },
    ],
    ['browsing without saying whether it is on', 'browser.agent_browsing', { turnId: 't-1' }],
    ['browsing without the turn field', 'browser.agent_browsing', { active: true }],
    ['a closing for an unknown reason', 'browser.closed', { reason: 'user' }],
  ] as const)('reject %s', (_name, type, payload) => {
    expect(() => parseEventPayload(type, payload)).toThrow();
  });

  it('name the rates a runner writes them at', () => {
    expect(BROWSER_NAVIGATED_MIN_INTERVAL_MS).toBe(1000);
    expect(BROWSER_AGENT_IDLE_MS).toBe(10_000);
  });
});

describe('browserState', () => {
  it('is closed for a session that never opened a browser', () => {
    expect(browserState([])).toEqual(CLOSED_BROWSER_STATE);
    expect(CLOSED_BROWSER_STATE).toEqual({
      open: false,
      url: null,
      title: null,
      canGoBack: false,
      canGoForward: false,
      agentBrowsing: false,
      viewport: null,
      seq: null,
    });
  });

  it('opens without a page, then shows the page of the last navigation', () => {
    expect(browserState(numbered([opened]))).toEqual({
      ...CLOSED_BROWSER_STATE,
      open: true,
      viewport: { width: 1280, height: 800 },
      seq: 1,
    });
    const second: EventBody = {
      type: 'browser.navigated',
      payload: {
        url: `${PAGE}/2`,
        title: '',
        canGoBack: true,
        canGoForward: true,
        source: 'user',
      },
    };
    expect(browserState(numbered([opened, navigated, second]))).toEqual({
      open: true,
      url: `${PAGE}/2`,
      title: '',
      canGoBack: true,
      canGoForward: true,
      agentBrowsing: false,
      viewport: { width: 1280, height: 800 },
      seq: 3,
    });
  });

  it('turns the indicator on and off with the agent', () => {
    const on = browserState(numbered([opened, browsing(true), navigated]));
    expect(on).toMatchObject({ agentBrowsing: true, seq: 3 });
    const off = browserState(numbered([opened, browsing(true), navigated, browsing(false)]));
    expect(off).toMatchObject({ agentBrowsing: false, url: PAGE, seq: 4 });
  });

  it('does not move for an indicator event that changes nothing', () => {
    const state = browserState(numbered([opened, browsing(true), browsing(true)]));
    expect(state).toMatchObject({ agentBrowsing: true, seq: 2 });
    expect(browserState(numbered([opened, browsing(false)]))).toMatchObject({ seq: 1 });
  });

  it('clears the indicator when the turn ends, even without an off event', () => {
    const ended: EventBody = {
      type: 'turn.completed',
      payload: { turnId: 't-1', stopReason: 'cancelled', usage: null },
    };
    const state = browserState(numbered([opened, browsing(true), navigated, ended]));
    expect(state).toMatchObject({ open: true, url: PAGE, agentBrowsing: false, seq: 4 });
    // A turn that ends while nobody browses changes nothing.
    expect(browserState(numbered([opened, navigated, ended]))).toMatchObject({ seq: 2 });
  });

  it('ignores the indicator of a browser that is not open', () => {
    expect(browserState(numbered([browsing(true)]))).toEqual(CLOSED_BROWSER_STATE);
    expect(browserState(numbered([opened, closed, browsing(true)]))).toEqual({
      ...CLOSED_BROWSER_STATE,
      seq: 2,
    });
  });

  it('ignores a navigation of a browser that is not open', () => {
    expect(browserState(numbered([navigated]))).toEqual(CLOSED_BROWSER_STATE);
    // A navigation reported after the browser closed does not bring its page back.
    expect(browserState(numbered([opened, navigated, closed, navigated]))).toEqual({
      ...CLOSED_BROWSER_STATE,
      seq: 3,
    });
  });

  it.each([
    ['browser.closed', closed],
    ['session.detached', { type: 'session.detached', payload: { reason: 'stop_requested' } }],
    ['session.stopped', { type: 'session.stopped', payload: { reason: 'user' } }],
    [
      'session.crashed',
      {
        type: 'session.crashed',
        payload: { reason: 'oom_killed', exitCode: 137, oomKilled: true, message: 'm' },
      },
    ],
    [
      'session.failed',
      { type: 'session.failed', payload: { reason: 'protocol_error', message: 'm' } },
    ],
  ] as [string, EventBody][])('closes on %s', (_name, end) => {
    const state = browserState(numbered([opened, browsing(true), navigated, end]));
    expect(state).toEqual({ ...CLOSED_BROWSER_STATE, seq: 4 });
  });

  it('starts again from nothing when a browser opens after another closed', () => {
    const state = browserState(numbered([opened, browsing(true), navigated, closed, opened]));
    expect(state).toEqual({
      ...CLOSED_BROWSER_STATE,
      open: true,
      viewport: { width: 1280, height: 800 },
      seq: 5,
    });
  });

  it('leaves a closed session closed when it ends', () => {
    const stopped: EventBody = { type: 'session.stopped', payload: { reason: 'user' } };
    expect(browserState(numbered([stopped]))).toEqual(CLOSED_BROWSER_STATE);
  });
});

describe('browser commands of a user', () => {
  it('are navigate, back, forward and reload', () => {
    for (const command of [
      { op: 'navigate', url: PAGE },
      { op: 'back' },
      { op: 'forward' },
      { op: 'reload' },
    ]) {
      expect(BrowserCommandSchema.parse(command)).toEqual(command);
    }
  });

  it.each([
    ['a navigation without address', { op: 'navigate' }],
    ['a navigation to a file', { op: 'navigate', url: 'file:///etc/passwd' }],
    ['a navigation to a script', { op: 'navigate', url: 'javascript:alert(1)' }],
    ['a navigation with credentials', { op: 'navigate', url: 'https://u:p@example.com/' }],
    ['a navigation to an address without scheme', { op: 'navigate', url: 'example.com' }],
    ['a click', { op: 'click', x: 1, y: 2 }],
    ['taking control', { op: 'take_control' }],
    ['the start of a stream', { op: 'screencast_start', streamId: STREAM }],
    ['no operation', {}],
  ])('never include %s', (_name, command) => {
    expect(BrowserCommandSchema.safeParse(command).success).toBe(false);
  });
});

describe('browser requests to a runner', () => {
  it('are the commands, and the start and stop of a stream', () => {
    for (const request of [
      { op: 'navigate', url: PAGE },
      { op: 'back' },
      { op: 'forward' },
      { op: 'reload' },
      { op: 'screencast_start', streamId: STREAM },
      { op: 'screencast_stop', streamId: STREAM },
    ]) {
      expect(BrowserRequestSchema.parse(request)).toEqual(request);
    }
  });

  it.each([
    ['a stream without id', { op: 'screencast_start' }],
    ['a stream whose id is not a UUID', { op: 'screencast_stop', streamId: 'stream-1' }],
    ['a navigation to a file', { op: 'navigate', url: 'file:///data/runner/state.json' }],
    ['an unknown operation', { op: 'evaluate', script: '1' }],
  ])('reject %s', (_name, request) => {
    expect(BrowserRequestSchema.safeParse(request).success).toBe(false);
  });

  it('have a schema per direction', () => {
    const request = {
      type: 'browser.request',
      requestId: REQUEST,
      sessionId: SESSION,
      request: { op: 'screencast_start', streamId: STREAM },
    };
    expect(BrowserRequestMessageSchema.parse(request)).toEqual(request);
    expect(
      BrowserRequestMessageSchema.safeParse({ ...request, type: 'browser.response' }).success,
    ).toBe(false);
    const response = {
      type: 'browser.response',
      requestId: REQUEST,
      sessionId: SESSION,
      result: { status: 'error', error: { code: 'browser_unavailable', message: 'No Chromium.' } },
    };
    expect(BrowserResponseMessageSchema.parse(response)).toEqual(response);
    expect(BrowserResponseMessageSchema.safeParse({ ...response, result: {} }).success).toBe(false);
  });

  it('travel as browser.request and browser.response', () => {
    const request = {
      type: 'browser.request',
      requestId: REQUEST,
      sessionId: SESSION,
      request: { op: 'navigate', url: PAGE },
    };
    expect(parseServerMessage(JSON.stringify(request))).toEqual(request);
    const done = {
      type: 'browser.response',
      requestId: REQUEST,
      sessionId: SESSION,
      result: { status: 'ok' },
    };
    expect(parseRunnerMessage(JSON.stringify(done))).toEqual(done);
    const failed = {
      ...done,
      result: { status: 'error', error: { code: 'no_browser', message: 'No browser is open.' } },
    };
    expect(parseRunnerMessage(JSON.stringify(failed))).toEqual(failed);
  });

  it.each([
    ['a request without correlation id', { requestId: undefined }],
    ['a request whose id is not a UUID', { requestId: 'r-1' }],
    ['a request without session', { sessionId: undefined }],
    ['a request with an invalid body', { request: { op: 'navigate', url: 'about:blank' } }],
  ])('reject %s', (_name, change) => {
    const message = {
      type: 'browser.request',
      requestId: REQUEST,
      sessionId: SESSION,
      request: { op: 'reload' },
      ...change,
    };
    expect(() => parseServerMessage(JSON.stringify(message))).toThrow();
  });

  it('do not go the other way: a runner cannot send a request, a server a response', () => {
    const request = {
      type: 'browser.request',
      requestId: REQUEST,
      sessionId: SESSION,
      request: { op: 'reload' },
    };
    expect(() => parseRunnerMessage(JSON.stringify(request))).toThrow();
    const response = {
      type: 'browser.response',
      requestId: REQUEST,
      sessionId: SESSION,
      result: { status: 'ok' },
    };
    expect(() => parseServerMessage(JSON.stringify(response))).toThrow();
  });

  it('have limits the navigation fits in', () => {
    expect(BROWSER_RPC_TIMEOUT_MS).toBe(15_000);
    expect(BROWSER_NAVIGATION_TIMEOUT_MS).toBeLessThan(BROWSER_RPC_TIMEOUT_MS);
    expect(MAX_BROWSER_REQUESTS_IN_FLIGHT).toBe(8);
    expect(MAX_BROWSER_VIEWERS_PER_SESSION).toBe(4);
  });
});

describe('browser errors', () => {
  it('have an HTTP status for every code, and no other', () => {
    expect(Object.keys(BROWSER_ERROR_HTTP_STATUS).sort()).toEqual([...BROWSER_ERROR_CODES].sort());
    for (const status of Object.values(BROWSER_ERROR_HTTP_STATUS)) {
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(600);
    }
    expect(BROWSER_ERROR_HTTP_STATUS).toMatchObject({
      invalid_request: 400,
      no_browser: 409,
      navigation_failed: 422,
      unsupported: 501,
      runner_unavailable: 503,
      timeout: 504,
      too_many_viewers: 429,
      session_closed: 410,
    });
  });

  it('carry a code and a bounded message', () => {
    const error = { code: 'navigation_failed', message: 'net::ERR_NAME_NOT_RESOLVED' };
    expect(BrowserErrorSchema.parse(error)).toEqual(error);
    expect(BrowserErrorSchema.safeParse({ code: 'not_found', message: 'm' }).success).toBe(false);
    expect(BrowserErrorSchema.safeParse({ code: 'internal' }).success).toBe(false);
    expect(
      BrowserErrorSchema.safeParse({
        code: 'internal',
        message: 'm'.repeat(MAX_BROWSER_ERROR_MESSAGE_LENGTH + 1),
      }).success,
    ).toBe(false);
  });

  it('are the result of a request that failed; a success carries nothing', () => {
    expect(BrowserRpcResultSchema.parse({ status: 'ok' })).toEqual({ status: 'ok' });
    expect(BrowserRpcResultSchema.parse({ status: 'ok', url: PAGE })).toEqual({ status: 'ok' });
    expect(BrowserRpcResultSchema.safeParse({ status: 'error' }).success).toBe(false);
    expect(BrowserRpcResultSchema.safeParse({ status: 'done' }).success).toBe(false);
  });

  it('are the body of a refused REST command', () => {
    const body = {
      statusCode: 409,
      error: 'Conflict',
      message: 'The session has no browser open.',
      code: 'no_browser',
    };
    expect(BrowserApiErrorSchema.parse(body)).toEqual(body);
    expect(BrowserApiErrorSchema.safeParse({ ...body, code: 'nope' }).success).toBe(false);
    expect(BrowserApiErrorSchema.safeParse({ ...body, code: undefined }).success).toBe(false);
  });
});

describe('the viewer stream', () => {
  it('has a path per session', () => {
    expect(browserStreamPath(SESSION)).toBe(`/api/sessions/${SESSION}/browser/stream`);
    expect(() => browserStreamPath('../admin')).toThrow(ZodError);
    expect(() => browserStreamPath('')).toThrow(ZodError);
  });

  it('says when a stream is ready, and why it is not', () => {
    const ready = { type: 'ready', sessionId: SESSION, streamId: STREAM };
    expect(BrowserViewerMessageSchema.parse(ready)).toEqual(ready);
    const error = { type: 'error', code: 'too_many_viewers', message: 'Four viewers already.' };
    expect(BrowserViewerMessageSchema.parse(error)).toEqual(error);
  });

  it.each([
    ['a ready without stream', { type: 'ready', sessionId: SESSION }],
    ['an error without code', { type: 'error', message: 'm' }],
    ['an error with an unknown code', { type: 'error', code: 'forbidden', message: 'm' }],
    ['a frame as JSON', { type: 'frame', data: 'AAAA' }],
  ])('rejects %s', (_name, message) => {
    expect(BrowserViewerMessageSchema.safeParse(message).success).toBe(false);
  });
});

const meta: BrowserFrameMeta = {
  sessionId: SESSION,
  streamId: STREAM,
  seq: 7,
  ts: TS,
  format: 'jpeg',
  size: 4,
  viewport: { width: 1280, height: 800 },
  url: PAGE,
  title: 'cctf-2 · Challenges',
};
const picture = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);

/**
 * Builds a frame by hand from any metadata value, bypassing the encoder.
 *
 * @param value - Metadata to serialise as it is, or raw metadata bytes.
 * @param image - Bytes after the metadata.
 * @param prefix - Kind and version bytes.
 * @returns The frame.
 */
function rawFrame(value: unknown, image: Uint8Array = picture, prefix = [1, 1]): Uint8Array {
  const json =
    value instanceof Uint8Array ? value : new TextEncoder().encode(JSON.stringify(value));
  const frame = new Uint8Array(BROWSER_FRAME_PREFIX_BYTES + json.length + image.length);
  frame.set(prefix, 0);
  new DataView(frame.buffer).setUint16(2, json.length);
  frame.set(json, BROWSER_FRAME_PREFIX_BYTES);
  frame.set(image, BROWSER_FRAME_PREFIX_BYTES + json.length);
  return frame;
}

/**
 * Runs a decode that must fail and returns why.
 *
 * @param frame - Bytes to decode.
 * @returns The reason of the error.
 */
function decodeFailure(frame: Uint8Array): string {
  try {
    decodeBrowserFrame(frame);
  } catch (error) {
    expect(error).toBeInstanceOf(BrowserFrameError);
    return (error as BrowserFrameError).reason;
  }
  throw new Error('The frame decoded');
}

describe('browser frame limits', () => {
  it('keep a whole frame under the size runners plan their frames by', () => {
    expect(MAX_BROWSER_FRAME_BYTES).toBe(512 * 1024);
    expect(
      BROWSER_FRAME_PREFIX_BYTES + MAX_BROWSER_FRAME_META_BYTES + MAX_BROWSER_FRAME_BYTES,
    ).toBeLessThanOrEqual(FRAME_BUDGET_BYTES);
    // The metadata length is written on 16 bits.
    expect(MAX_BROWSER_FRAME_META_BYTES).toBeLessThanOrEqual(0xffff);
  });

  it('make frames yield long before events would wait', () => {
    expect(BROWSER_FRAME_BACKPRESSURE_BYTES).toBe(256 * 1024);
    // A runner pauses its event frames at 4 MiB in the socket's write queue.
    expect(BROWSER_FRAME_BACKPRESSURE_BYTES + MAX_BROWSER_FRAME_BYTES).toBeLessThan(
      4 * 1024 * 1024,
    );
  });

  it('send at most ten frames a second', () => {
    expect(MAX_BROWSER_FRAME_RATE).toBe(10);
    expect(BROWSER_FRAME_MIN_INTERVAL_MS).toBe(100);
  });

  it('name a media type for every format', () => {
    expect(BROWSER_FRAME_FORMATS).toEqual(['jpeg', 'png']);
    expect(BROWSER_FRAME_MEDIA_TYPES).toEqual({ jpeg: 'image/jpeg', png: 'image/png' });
  });
});

describe('browser frame metadata', () => {
  it('parses unchanged', () => {
    expect(BrowserFrameMetaSchema.parse(meta)).toEqual(meta);
    const blank = { ...meta, url: '', title: '', format: 'png' };
    expect(BrowserFrameMetaSchema.parse(blank)).toEqual(blank);
  });

  it.each([
    ['no session', { sessionId: undefined }],
    ['a session that is not a UUID', { sessionId: 'session-1' }],
    ['no stream', { streamId: undefined }],
    ['a seq of zero', { seq: 0 }],
    ['a fractional seq', { seq: 1.5 }],
    ['a timestamp without zone', { ts: '2026-12-12T10:02:02' }],
    ['a time in milliseconds', { ts: 1765533722000 }],
    ['an unknown format', { format: 'webp' }],
    ['an empty picture', { size: 0 }],
    ['a picture past the limit', { size: MAX_BROWSER_FRAME_BYTES + 1 }],
    ['no viewport', { viewport: undefined }],
    ['an address past the limit', { url: 'a'.repeat(MAX_BROWSER_URL_LENGTH + 1) }],
    ['a title past the limit', { title: 't'.repeat(MAX_BROWSER_TITLE_LENGTH + 1) }],
    ['no title', { title: undefined }],
  ])('rejects %s', (_name, change) => {
    expect(BrowserFrameMetaSchema.safeParse({ ...meta, ...change }).success).toBe(false);
  });
});

describe('browser frame encoding', () => {
  it('writes the prefix, the metadata and the picture', () => {
    const frame = encodeBrowserFrame(meta, picture);
    expect(frame[0]).toBe(BROWSER_FRAME_KIND);
    expect(frame[1]).toBe(BROWSER_FRAME_VERSION);
    const length = new DataView(frame.buffer).getUint16(2);
    const json = new TextDecoder().decode(
      frame.subarray(BROWSER_FRAME_PREFIX_BYTES, BROWSER_FRAME_PREFIX_BYTES + length),
    );
    expect(JSON.parse(json)).toEqual(meta);
    expect([...frame.subarray(BROWSER_FRAME_PREFIX_BYTES + length)]).toEqual([...picture]);
    expect(frame).toHaveLength(BROWSER_FRAME_PREFIX_BYTES + length + picture.length);
  });

  it('round-trips metadata and picture', () => {
    const decoded = decodeBrowserFrame(encodeBrowserFrame(meta, picture));
    expect(decoded.meta).toEqual(meta);
    expect([...decoded.image]).toEqual([...picture]);
  });

  it('round-trips text of any script, quotes and control characters included', () => {
    const tricky: BrowserFrameMeta = {
      ...meta,
      url: 'https://例え.jp/パス?q="a"&b=\\c',
      title: 'Traînées d\'étoiles \u{1F384} "quoted" \\ \n\t\u0000 ‮',
    };
    const decoded = decodeBrowserFrame(encodeBrowserFrame(tricky, picture));
    expect(decoded.meta).toEqual(tricky);
  });

  it('round-trips every byte value, and a picture of the largest size', () => {
    const bytes = Uint8Array.from({ length: 256 }, (_value, index) => index);
    const small = decodeBrowserFrame(encodeBrowserFrame({ ...meta, size: 256 }, bytes));
    expect([...small.image]).toEqual([...bytes]);

    const largest = new Uint8Array(MAX_BROWSER_FRAME_BYTES);
    for (let index = 0; index < largest.length; index += 4099) largest[index] = index % 251;
    const frame = encodeBrowserFrame({ ...meta, size: largest.length, format: 'png' }, largest);
    expect(frame.length).toBeLessThanOrEqual(FRAME_BUDGET_BYTES);
    const decoded = decodeBrowserFrame(frame);
    expect(decoded.meta.size).toBe(MAX_BROWSER_FRAME_BYTES);
    expect(decoded.image).toHaveLength(MAX_BROWSER_FRAME_BYTES);
    expect(Buffer.from(decoded.image).equals(Buffer.from(largest))).toBe(true);
  });

  it('fits the largest address and title, whatever their characters', () => {
    const worst: BrowserFrameMeta = {
      ...meta,
      seq: Number.MAX_SAFE_INTEGER,
      viewport: { width: MAX_BROWSER_VIEWPORT_SIDE, height: MAX_BROWSER_VIEWPORT_SIDE },
      // A control character takes six bytes once escaped in JSON.
      url: '\u0001'.repeat(MAX_BROWSER_URL_LENGTH),
      title: '\u0001'.repeat(MAX_BROWSER_TITLE_LENGTH),
    };
    const frame = encodeBrowserFrame(worst, picture);
    const length = new DataView(frame.buffer).getUint16(2);
    expect(length).toBeGreaterThan(6 * (MAX_BROWSER_URL_LENGTH + MAX_BROWSER_TITLE_LENGTH));
    expect(length).toBeLessThanOrEqual(MAX_BROWSER_FRAME_META_BYTES);
    expect(decodeBrowserFrame(frame).meta).toEqual(worst);
  });

  it('gives the picture as a view into the frame, not a copy', () => {
    const frame = encodeBrowserFrame(meta, picture);
    const { image } = decodeBrowserFrame(frame);
    expect(image.buffer).toBe(frame.buffer);
    expect(image.byteOffset + image.byteLength).toBe(frame.byteLength);
  });

  it('decodes a frame that is itself a view inside a larger buffer', () => {
    const frame = encodeBrowserFrame(meta, picture);
    const pool = new Uint8Array(frame.length + 64).fill(0xee);
    pool.set(frame, 23);
    const decoded = decodeBrowserFrame(pool.subarray(23, 23 + frame.length));
    expect(decoded.meta).toEqual(meta);
    expect([...decoded.image]).toEqual([...picture]);
    // As a Node Buffer, which is such a view.
    const buffer = Buffer.concat([Buffer.alloc(9, 0xee), Buffer.from(frame)]).subarray(9);
    expect(decodeBrowserFrame(buffer).meta).toEqual(meta);
  });

  it('does not change its arguments, and applies no default', () => {
    const input = { ...meta };
    const bytes = Uint8Array.from(picture);
    encodeBrowserFrame(input, bytes);
    expect(input).toEqual(meta);
    expect([...bytes]).toEqual([...picture]);
  });

  it('carries a redacted address like any other text', () => {
    const redacted = { ...meta, url: `http://${REDACTED}/x`, title: REDACTED };
    expect(decodeBrowserFrame(encodeBrowserFrame(redacted, picture)).meta).toEqual(redacted);
  });

  it('refuses a picture that is not as long as the metadata says', () => {
    for (const bytes of [picture.subarray(0, 3), Uint8Array.from([...picture, 0])]) {
      let caught: unknown;
      try {
        encodeBrowserFrame(meta, bytes);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(BrowserFrameError);
      expect((caught as BrowserFrameError).reason).toBe('size_mismatch');
      expect((caught as BrowserFrameError).name).toBe('BrowserFrameError');
    }
  });

  it('refuses invalid metadata', () => {
    expect(() => encodeBrowserFrame({ ...meta, seq: 0 }, picture)).toThrow(ZodError);
    expect(() =>
      encodeBrowserFrame({ ...meta, size: MAX_BROWSER_FRAME_BYTES + 1 }, picture),
    ).toThrow(ZodError);
    expect(() =>
      encodeBrowserFrame({ ...meta, format: 'webp' } as unknown as BrowserFrameMeta, picture),
    ).toThrow(ZodError);
  });

  it('refuses metadata that would not fit its length field', () => {
    // A timestamp may carry any number of fractional digits.
    const ts = `2026-12-12T10:02:02.${'1'.repeat(MAX_BROWSER_FRAME_META_BYTES)}Z`;
    expect(BrowserFrameMetaSchema.safeParse({ ...meta, ts }).success).toBe(true);
    let caught: unknown;
    try {
      encodeBrowserFrame({ ...meta, ts }, picture);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BrowserFrameError);
    expect((caught as BrowserFrameError).reason).toBe('invalid_metadata');
  });
});

describe('browser frame decoding', () => {
  it('ignores metadata fields it does not know, so a later version can add some', () => {
    const decoded = decodeBrowserFrame(rawFrame({ ...meta, deviceScaleFactor: 2, future: 'x' }));
    expect(decoded.meta).toEqual(meta);
  });

  it.each([
    ['nothing', new Uint8Array(0)],
    ['three bytes', Uint8Array.from([1, 1, 0])],
  ])('refuses %s as too short', (_name, frame) => {
    expect(decodeFailure(frame)).toBe('too_short');
  });

  it('refuses another kind of binary frame', () => {
    expect(decodeFailure(rawFrame(meta, picture, [2, 1]))).toBe('unknown_kind');
    expect(decodeFailure(rawFrame(meta, picture, [0, 1]))).toBe('unknown_kind');
    // A JSON text frame sent as binary starts with "{".
    expect(decodeFailure(new TextEncoder().encode('{"type":"hello"}'))).toBe('unknown_kind');
  });

  it('refuses a layout version it does not know', () => {
    expect(decodeFailure(rawFrame(meta, picture, [1, 2]))).toBe('unsupported_version');
    expect(decodeFailure(rawFrame(meta, picture, [1, 0]))).toBe('unsupported_version');
  });

  it('refuses a metadata length of zero, or longer than the frame or the limit', () => {
    expect(decodeFailure(Uint8Array.from([1, 1, 0, 0, 0xff]))).toBe('invalid_metadata');
    expect(decodeFailure(Uint8Array.from([1, 1, 0, 9, 0x7b, 0x7d]))).toBe('invalid_metadata');
    const padded = { ...meta, padding: 'x'.repeat(MAX_BROWSER_FRAME_META_BYTES) };
    const frame = rawFrame(padded);
    expect(new DataView(frame.buffer).getUint16(2)).toBeGreaterThan(MAX_BROWSER_FRAME_META_BYTES);
    expect(decodeFailure(frame)).toBe('invalid_metadata');
  });

  it('refuses metadata that is not UTF-8, not JSON, or not the schema', () => {
    expect(decodeFailure(rawFrame(Uint8Array.from([0xff, 0xfe, 0xfd])))).toBe('invalid_metadata');
    expect(decodeFailure(rawFrame(new TextEncoder().encode('{"sessionId":')))).toBe(
      'invalid_metadata',
    );
    expect(decodeFailure(rawFrame('a string'))).toBe('invalid_metadata');
    expect(decodeFailure(rawFrame(null))).toBe('invalid_metadata');
    expect(decodeFailure(rawFrame({ ...meta, sessionId: 'nope' }))).toBe('invalid_metadata');
    expect(decodeFailure(rawFrame({ ...meta, size: MAX_BROWSER_FRAME_BYTES + 1 }))).toBe(
      'invalid_metadata',
    );
    expect(decodeFailure(rawFrame({ ...meta, url: 'a'.repeat(MAX_BROWSER_URL_LENGTH + 1) }))).toBe(
      'invalid_metadata',
    );
  });

  it('refuses a picture shorter or longer than announced', () => {
    expect(decodeFailure(rawFrame(meta, picture.subarray(0, 3)))).toBe('size_mismatch');
    expect(decodeFailure(rawFrame(meta, Uint8Array.from([...picture, 0])))).toBe('size_mismatch');
    expect(decodeFailure(rawFrame(meta, new Uint8Array(0)))).toBe('size_mismatch');
    const truncated = encodeBrowserFrame(meta, picture).subarray(0, -1);
    expect(decodeFailure(truncated)).toBe('size_mismatch');
  });

  it('never returns a frame for random bytes', () => {
    // A fixed pseudo-random sequence, so a failure can be reproduced.
    let state = 0x2545f491;
    const next = (): number => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) % 256;
    };
    for (let round = 0; round < 300; round++) {
      const bytes = Uint8Array.from({ length: next() + 2 }, next);
      // Half of them start like a browser frame, so the rest of the checks run too.
      if (round % 2 === 0) bytes.set([1, 1], 0);
      expect(() => decodeBrowserFrame(bytes)).toThrow(BrowserFrameError);
    }
  });
});

describe('canSendBrowserFrame', () => {
  it('sends on a free socket once the interval has passed', () => {
    expect(canSendBrowserFrame(0, Infinity)).toBe(true);
    expect(canSendBrowserFrame(0, BROWSER_FRAME_MIN_INTERVAL_MS)).toBe(true);
    expect(canSendBrowserFrame(BROWSER_FRAME_BACKPRESSURE_BYTES, 1000)).toBe(true);
  });

  it('drops while the socket has more waiting than the mark', () => {
    expect(canSendBrowserFrame(BROWSER_FRAME_BACKPRESSURE_BYTES + 1, Infinity)).toBe(false);
    expect(canSendBrowserFrame(4 * 1024 * 1024, Infinity)).toBe(false);
  });

  it('drops a frame that comes too soon after the previous one', () => {
    expect(canSendBrowserFrame(0, BROWSER_FRAME_MIN_INTERVAL_MS - 1)).toBe(false);
    expect(canSendBrowserFrame(0, 0)).toBe(false);
  });
});
