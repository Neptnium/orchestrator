import { z } from 'zod';
import { IdSchema, TimestampSchema } from './common.js';
import type { SessionEvent } from './events.js';

/*
 * The live browser: a Chromium inside the sandbox, driven by the agent and
 * shown in the Browser panel. Three channels, by what each carries:
 *
 * - State, small and durable: the `browser.*` session events (opened,
 *   navigated, agent browsing, closed; their payloads are in `events.ts`).
 *   {@link browserState} folds them, so the URL bar and the "Agent is
 *   browsing" indicator work without a live viewer.
 * - User commands and stream control: a request and response pair on the
 *   runner WebSocket (`browser.request`, `browser.response`), never stored
 *   and never resent, like the workspace RPC.
 * - Frames: binary WebSocket frames ({@link encodeBrowserFrame}), from the
 *   runner to the server on the existing connection and from the server to
 *   each viewer. They never enter the event log, Postgres or the EventBus,
 *   and they are dropped, never queued, when a receiver is slow.
 *
 * See docs/protocol.md, "Live browser".
 */

/** Longest URL the protocol carries for the browser, in characters. */
export const MAX_BROWSER_URL_LENGTH = 2048;

/** Longest page title the protocol carries, in characters. */
export const MAX_BROWSER_TITLE_LENGTH = 512;

/** Largest side of a browser viewport, in CSS pixels. */
export const MAX_BROWSER_VIEWPORT_SIDE = 8192;

/** Schema of the size of the page's viewport, in CSS pixels. */
export const BrowserViewportSchema = z.object({
  width: z.int().min(1).max(MAX_BROWSER_VIEWPORT_SIDE),
  height: z.int().min(1).max(MAX_BROWSER_VIEWPORT_SIDE),
});

/** Size of a page's viewport, in CSS pixels. */
export type BrowserViewport = z.infer<typeof BrowserViewportSchema>;

/**
 * URL schemes a user may ask the sandbox's browser to open.
 *
 * @remarks
 * Web pages only. Everything else is refused by
 * {@link BrowserNavigateUrlSchema}: `file:` would read the sandbox's disk
 * through the panel, `javascript:` and `data:` would run text the user
 * pasted in the page that is open, and `chrome:`, `about:`, `view-source:`
 * and `blob:` are not pages to visit. The agent's own tool is not bound by
 * this list: it drives its own browser in its own sandbox.
 */
export const BROWSER_URL_SCHEMES = ['http', 'https'] as const;

/**
 * Tells whether a string has a whitespace, control or backslash character.
 *
 * @remarks
 * The URL parser trims, drops or rewrites these (a tab inside a host, a
 * backslash read as `/`), so two different strings would name one address:
 * what a user sees, what the server checks and what the browser opens could
 * differ.
 *
 * @param value - Candidate URL.
 * @returns True when the string has such a character.
 */
function hasAmbiguousCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f || code === 0x5c) return true;
  }
  return /\s/.test(value);
}

/**
 * Tells whether a string is a URL a user may ask the browser to open.
 *
 * @remarks
 * `http` or `https` ({@link BROWSER_URL_SCHEMES}) written out with its `//`
 * and a host, at most {@link MAX_BROWSER_URL_LENGTH} characters, without
 * whitespace, control characters or backslashes, and without credentials
 * (`user:password@`): the URL ends up in a `browser.navigated` event, and a
 * password must not. Any host is allowed, `localhost` and private addresses
 * included: the request runs in the sandbox's browser, with the reach the
 * agent's own tools already have, and the server never fetches the URL.
 *
 * @param value - Candidate URL.
 * @returns True when the URL may be opened.
 */
export function isBrowserNavigateUrl(value: string): boolean {
  if (value.length === 0 || value.length > MAX_BROWSER_URL_LENGTH) return false;
  if (hasAmbiguousCharacter(value)) return false;
  if (!/^https?:\/\/[^/?#]/i.test(value)) return false;
  const url = URL.parse(value);
  if (url === null) return false;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  return url.hostname !== '' && url.username === '' && url.password === '';
}

/**
 * Schema of a URL a user asks the browser to open ({@link isBrowserNavigateUrl}).
 *
 * @remarks
 * Invalid URLs are rejected, never repaired: turn what a user typed into one
 * with {@link normalizeBrowserUrlInput} first.
 */
export const BrowserNavigateUrlSchema = z
  .string()
  .min(1)
  .max(MAX_BROWSER_URL_LENGTH)
  .refine(isBrowserNavigateUrl, 'Only http and https URLs without credentials can be opened');

/**
 * Turns what a user typed in the URL bar into a URL the browser may open.
 *
 * @remarks
 * - Text with a scheme and `//` is kept as typed, when it is a valid `http`
 *   or `https` URL.
 * - Text that starts with another scheme (`javascript:`, `data:`, `file:`,
 *   `about:`, `mailto:`) gives null: a `name:` not followed by a port number
 *   is a scheme, not a host.
 * - Text that looks like a host gets a scheme: `http` for `localhost`, a
 *   name under `.localhost`, an IP address or a single-label host with a
 *   port (`web:3000`, a service of the sandbox), `https` for a name with a
 *   dot (`example.com/docs`).
 * - Anything else (several words, a single word without a port) gives null:
 *   the caller decides what a search is.
 *
 * @param input - Text of the URL bar.
 * @returns A URL valid for {@link BrowserNavigateUrlSchema}, or null.
 */
export function normalizeBrowserUrlInput(input: string): string | null {
  const text = input.trim();
  if (text === '') return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return isBrowserNavigateUrl(text) ? text : null;
  if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text)) return null;
  const authority = /^[^/?#]*/.exec(text)?.[0] ?? '';
  const host = authority.replace(/:\d+$/, '');
  const hasPort = host !== authority;
  const isAddress = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || /^\[[0-9a-f:.]+\]$/i.test(host);
  const isLocalName = /^(?:[a-z0-9-]+\.)*localhost$/i.test(host);
  const isSingleLabel = /^[a-z][a-z0-9-]*$/i.test(host);
  let scheme: (typeof BROWSER_URL_SCHEMES)[number];
  if (isAddress || isLocalName || (isSingleLabel && hasPort)) scheme = 'http';
  else if (host.includes('.')) scheme = 'https';
  else return null;
  const url = `${scheme}://${text}`;
  return isBrowserNavigateUrl(url) ? url : null;
}

/**
 * Returns a URL as the URL bar and the timeline show it: without `http://`
 * or `https://`, and without the `/` of a bare origin
 * (`localhost:8080/challenges/speed-trap`, `example.com`).
 *
 * @param url - A URL, as an event or a frame carries it; any text is accepted.
 * @returns The label; the text itself when it is not an `http` or `https` URL.
 */
export function browserUrlLabel(url: string): string {
  const match = /^https?:\/\/(.*)$/i.exec(url);
  if (match === null) return url;
  const rest = match[1] ?? '';
  return rest.indexOf('/') === rest.length - 1 ? rest.slice(0, -1) : rest;
}

/**
 * Returns the host of a URL, with its port, for the panel's status line
 * (`localhost:8080`).
 *
 * @param url - A URL, as an event or a frame carries it; any text is accepted.
 * @returns The host, or null when the text is not an `http` or `https` URL.
 */
export function browserUrlHost(url: string): string | null {
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null;
  return parsed.host === '' ? null : parsed.host;
}

/**
 * Who started a navigation, in `browser.navigated`.
 *
 * @remarks
 * `user`: a command of this protocol (navigate, back, forward, reload),
 * which the runner performs itself, so it knows. `agent`: everything else
 * that happens in the agent's browser: its tool, a link or a redirect of
 * the page.
 */
export const BROWSER_NAVIGATION_SOURCES = ['agent', 'user'] as const;

/** Schema of who started a navigation. */
export const BrowserNavigationSourceSchema = z.enum(BROWSER_NAVIGATION_SOURCES);

/** Who started a navigation, see {@link BROWSER_NAVIGATION_SOURCES}. */
export type BrowserNavigationSource = z.infer<typeof BrowserNavigationSourceSchema>;

/**
 * Why a browser closed, in `browser.closed`.
 *
 * @remarks
 * `agent`: the agent's tool closed it. `idle`: the runner closed it after a
 * time without use, to free memory. `crashed`: the browser process died.
 * A session that is detached or ends closes its browser without an event.
 */
export const BROWSER_CLOSE_REASONS = ['agent', 'idle', 'crashed'] as const;

/** Schema of why a browser closed. */
export const BrowserCloseReasonSchema = z.enum(BROWSER_CLOSE_REASONS);

/** Why a browser closed, see {@link BROWSER_CLOSE_REASONS}. */
export type BrowserCloseReason = z.infer<typeof BrowserCloseReasonSchema>;

/**
 * Shortest interval between two `browser.navigated` events of a session, in
 * milliseconds. The runner coalesces changes (keeping the last), so a chain
 * of redirects or a title that animates costs at most one event per
 * interval.
 */
export const BROWSER_NAVIGATED_MIN_INTERVAL_MS = 1000;

/**
 * How long after the agent's last browser tool call the runner writes
 * `browser.agent_browsing` with `active: false`, in milliseconds. The end of
 * the turn and the closing of the browser end it sooner.
 */
export const BROWSER_AGENT_IDLE_MS = 10_000;

/** The browser of a session, from {@link browserState}. */
export interface BrowserStateView {
  /** True from `browser.opened` until the browser closes. */
  open: boolean;
  /** URL of the page shown, as the last `browser.navigated` wrote it; null before the first. */
  url: string | null;
  /** Title of the page shown (may be empty); null before the first `browser.navigated`. */
  title: string | null;
  /** Whether "Back" can do something. */
  canGoBack: boolean;
  /** Whether "Forward" can do something. */
  canGoForward: boolean;
  /** True while the agent drives the browser: the "Agent is browsing" indicator. */
  agentBrowsing: boolean;
  /** Viewport of the page; null while closed. */
  viewport: BrowserViewport | null;
  /** Seq of the last event that changed this state; null when no event did. */
  seq: number | null;
}

/** State of a session that has no browser open. */
export const CLOSED_BROWSER_STATE: Readonly<BrowserStateView> = {
  open: false,
  url: null,
  title: null,
  canGoBack: false,
  canGoForward: false,
  agentBrowsing: false,
  viewport: null,
  seq: null,
};

/**
 * Folds a session's events into the state of its browser, for the URL bar,
 * the navigation buttons and the "Agent is browsing" indicator.
 *
 * @remarks
 * A browser is open from `browser.opened` to `browser.closed`.
 * `session.detached` and the terminal events close it too: the sandbox no
 * longer runs it. `browser.navigated` sets the page shown;
 * `browser.agent_browsing` sets the indicator, which `turn.completed` also
 * clears (the agent cannot browse outside a turn), so a missing "off" event
 * never leaves it on. Events of a browser that is not open are ignored: a
 * navigation a runner would still report after a browser closed never
 * brings back a page that is gone.
 *
 * @param events - The session's events, in seq order.
 * @returns The browser's state after the last event.
 */
export function browserState(events: readonly SessionEvent[]): BrowserStateView {
  let state: BrowserStateView = CLOSED_BROWSER_STATE;
  for (const event of events) {
    switch (event.type) {
      case 'browser.opened':
        state = {
          ...CLOSED_BROWSER_STATE,
          open: true,
          viewport: event.payload.viewport,
          seq: event.seq,
        };
        break;
      case 'browser.navigated': {
        if (!state.open) break;
        const { url, title, canGoBack, canGoForward } = event.payload;
        state = { ...state, url, title, canGoBack, canGoForward, seq: event.seq };
        break;
      }
      case 'browser.agent_browsing':
        if (state.open && state.agentBrowsing !== event.payload.active) {
          state = { ...state, agentBrowsing: event.payload.active, seq: event.seq };
        }
        break;
      case 'turn.completed':
        if (state.agentBrowsing) state = { ...state, agentBrowsing: false, seq: event.seq };
        break;
      case 'session.sleeping':
      case 'browser.closed':
      case 'session.recovering':
      case 'session.detached':
      case 'session.stopped':
      case 'session.crashed':
      case 'session.failed':
        if (state.open) state = { ...CLOSED_BROWSER_STATE, seq: event.seq };
        break;
      default:
        break;
    }
  }
  return state;
}

/**
 * Schema of a command a user gives the browser from the panel: the body of
 * `POST /api/sessions/:id/browser/commands`.
 *
 * @remarks
 * `navigate` opens `url` in the page shown, and opens the browser first when
 * the session has none. `back`, `forward` and `reload` act on the page
 * shown and need an open browser (`no_browser` otherwise). There is no
 * command to click or type in the page: the agent drives it.
 */
export const BrowserCommandSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('navigate'), url: BrowserNavigateUrlSchema }),
  z.object({ op: z.literal('back') }),
  z.object({ op: z.literal('forward') }),
  z.object({ op: z.literal('reload') }),
]);

/** A command a user gives the browser. */
export type BrowserCommand = z.infer<typeof BrowserCommandSchema>;

/**
 * Schema of a browser request, the `request` of a `browser.request` server
 * message: a user's command, or the control of the frame stream.
 *
 * @remarks
 * `screencast_start` asks the runner to send frames of the session's browser
 * under the stream id the server chose; it replaces a stream already started
 * for the session. With no browser open it is accepted, and frames begin
 * when one opens. `screencast_stop` ends the stream of that id (a stop for
 * another id is accepted and changes nothing). The server sends them when
 * the first viewer attaches and when the last one leaves, so frames only
 * flow while somebody watches.
 */
export const BrowserRequestSchema = z.discriminatedUnion('op', [
  ...BrowserCommandSchema.options,
  z.object({ op: z.literal('screencast_start'), streamId: IdSchema }),
  z.object({ op: z.literal('screencast_stop'), streamId: IdSchema }),
]);

/** A browser request. */
export type BrowserRequest = z.infer<typeof BrowserRequestSchema>;

/** Operation of a browser request. */
export type BrowserOperation = BrowserRequest['op'];

/**
 * How long the server waits for a `browser.response`, in milliseconds. Then
 * the call fails with `timeout` and a late response is dropped.
 */
export const BROWSER_RPC_TIMEOUT_MS = 15_000;

/**
 * How long the runner waits for a navigation to commit (the page's response
 * arrived), in milliseconds, before it answers `navigation_failed`. Shorter
 * than {@link BROWSER_RPC_TIMEOUT_MS}, so the user gets the runner's reason
 * and not a timeout.
 */
export const BROWSER_NAVIGATION_TIMEOUT_MS = 10_000;

/**
 * Most browser requests the server keeps waiting on one runner connection.
 * One more fails at once with `busy`.
 */
export const MAX_BROWSER_REQUESTS_IN_FLIGHT = 8;

/** Most viewers one session's browser has at once; one more is refused (`too_many_viewers`). */
export const MAX_BROWSER_VIEWERS_PER_SESSION = 4;

/**
 * Error codes of the browser RPC, its REST route and the viewer stream.
 *
 * @remarks
 * Answered by the runner: `invalid_request` (it cannot handle the request),
 * `no_browser` (`back`, `forward` or `reload` without an open browser),
 * `navigation_failed` (the page did not answer within
 * {@link BROWSER_NAVIGATION_TIMEOUT_MS}, or the browser refused the URL),
 * `browser_unavailable` (the session is not attached, or its browser cannot
 * start), `internal`.
 * Produced by the server: `unsupported` (the runner did not announce
 * `browser`), `runner_unavailable` (no runner connection on this server
 * instance), `timeout` (no answer within {@link BROWSER_RPC_TIMEOUT_MS}),
 * `busy` (already {@link MAX_BROWSER_REQUESTS_IN_FLIGHT} requests waiting),
 * `too_many_viewers` (already {@link MAX_BROWSER_VIEWERS_PER_SESSION}
 * viewers), `session_closed` (the session ended).
 */
export const BROWSER_ERROR_CODES = [
  'invalid_request',
  'no_browser',
  'navigation_failed',
  'browser_unavailable',
  'unsupported',
  'runner_unavailable',
  'timeout',
  'busy',
  'too_many_viewers',
  'session_closed',
  'internal',
] as const;

/** Schema of a browser error code. */
export const BrowserErrorCodeSchema = z.enum(BROWSER_ERROR_CODES);

/** A browser error code, see {@link BROWSER_ERROR_CODES}. */
export type BrowserErrorCode = z.infer<typeof BrowserErrorCodeSchema>;

/** HTTP status of the REST answer for each browser error code. */
export const BROWSER_ERROR_HTTP_STATUS: Readonly<Record<BrowserErrorCode, number>> = {
  invalid_request: 400,
  no_browser: 409,
  navigation_failed: 422,
  browser_unavailable: 409,
  unsupported: 501,
  runner_unavailable: 503,
  timeout: 504,
  busy: 429,
  too_many_viewers: 429,
  session_closed: 410,
  internal: 500,
};

/** Longest error message of a browser response, in characters. */
export const MAX_BROWSER_ERROR_MESSAGE_LENGTH = 1000;

/** Schema of a browser error: a code and a message for the user. */
export const BrowserErrorSchema = z.object({
  code: BrowserErrorCodeSchema,
  message: z.string().max(MAX_BROWSER_ERROR_MESSAGE_LENGTH),
});

/** A browser error. */
export type BrowserError = z.infer<typeof BrowserErrorSchema>;

/**
 * Schema of the `result` of a `browser.response`: done, or an error.
 *
 * @remarks
 * A success carries nothing: what the command changed arrives as events
 * (`browser.opened`, `browser.navigated`), which every client of the session
 * receives, not only the one that asked.
 */
export const BrowserRpcResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok') }),
  z.object({ status: z.literal('error'), error: BrowserErrorSchema }),
]);

/** Result of a browser request. */
export type BrowserRpcResult = z.infer<typeof BrowserRpcResultSchema>;

/**
 * Schema of the server → runner `browser.request` message.
 *
 * @remarks
 * Sent only to a runner that announced `browser`. Not stored and not
 * resent: a request is lost with its connection (the call then fails with
 * `runner_unavailable`), so a "Back" is never applied minutes later.
 */
export const BrowserRequestMessageSchema = z.object({
  type: z.literal('browser.request'),
  /** Correlation id, chosen by the server; the response echoes it. */
  requestId: IdSchema,
  /** Session whose browser is meant. */
  sessionId: IdSchema,
  request: BrowserRequestSchema,
});

/** A `browser.request` message. */
export type BrowserRequestMessage = z.infer<typeof BrowserRequestMessageSchema>;

/**
 * Schema of the runner → server `browser.response` message.
 *
 * @remarks
 * Exactly one per request, on the connection the request arrived on. The
 * server ignores a response whose `requestId` it no longer waits for.
 */
export const BrowserResponseMessageSchema = z.object({
  type: z.literal('browser.response'),
  requestId: IdSchema,
  sessionId: IdSchema,
  result: BrowserRpcResultSchema,
});

/** A `browser.response` message. */
export type BrowserResponseMessage = z.infer<typeof BrowserResponseMessageSchema>;

/**
 * Path of the viewer stream of a session's browser, relative to the
 * server's origin: a WebSocket.
 *
 * @remarks
 * Opened by the web app with the login cookie. The server accepts the
 * upgrade only for the owner of the session and only from its own origin
 * (a WebSocket upgrade is not subject to the same-origin policy, so the
 * server checks `Origin` itself). It then sends
 * {@link BrowserViewerMessageSchema} text frames and browser frames
 * ({@link decodeBrowserFrame}) as binary frames. The client sends nothing.
 *
 * @param sessionId - Session whose browser to watch.
 * @returns The path, for example `/api/sessions/<id>/browser/stream`.
 * @throws ZodError when the id is not a UUID.
 */
export function browserStreamPath(sessionId: string): string {
  return `/api/sessions/${IdSchema.parse(sessionId)}/browser/stream`;
}

/**
 * Schema of a text frame the server sends on the viewer stream.
 *
 * @remarks
 * - `ready`: the runner accepted the frame stream `streamId`. Binary frames
 *   of that stream follow, when the session has a browser open. A later
 *   `ready` names a stream that replaces the previous one (the runner
 *   reconnected): the viewer then drops frames of any other stream.
 * - `error`: the stream cannot start or ended; the server closes the
 *   socket after it. `runner_unavailable`, `timeout` and `busy` are worth
 *   trying again later; the others are final for the session's state.
 */
export const BrowserViewerMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready'), sessionId: IdSchema, streamId: IdSchema }),
  z.object({
    type: z.literal('error'),
    code: BrowserErrorCodeSchema,
    message: z.string().max(MAX_BROWSER_ERROR_MESSAGE_LENGTH),
  }),
]);

/** A text frame of the viewer stream. */
export type BrowserViewerMessage = z.infer<typeof BrowserViewerMessageSchema>;

/**
 * First byte of a binary WebSocket frame that carries a browser frame.
 *
 * @remarks
 * The kind byte leaves room for other binary payloads on the same sockets
 * later; a receiver drops a kind it does not know.
 */
export const BROWSER_FRAME_KIND = 0x01;

/** Version of the browser frame layout, its second byte. */
export const BROWSER_FRAME_VERSION = 1;

/** Size of the fixed prefix of a browser frame: kind, version and metadata length. */
export const BROWSER_FRAME_PREFIX_BYTES = 4;

/** Largest metadata of a browser frame, in bytes of UTF-8 JSON. */
export const MAX_BROWSER_FRAME_META_BYTES = 16 * 1024;

/**
 * Largest image of a browser frame, in bytes (512 KiB).
 *
 * @remarks
 * With its prefix and metadata a frame stays under the size runners plan
 * their frames by (`FRAME_BUDGET_BYTES`, about 1 MiB), so one frame in the
 * socket's send buffer delays an event behind it by half a planned frame at
 * most. A runner lowers the quality or the size of a picture that does not
 * fit, and never sends it larger.
 */
export const MAX_BROWSER_FRAME_BYTES = 512 * 1024;

/** Most frames a runner sends per second for one stream. */
export const MAX_BROWSER_FRAME_RATE = 10;

/** Shortest interval between two frames of one stream, in milliseconds. */
export const BROWSER_FRAME_MIN_INTERVAL_MS = 1000 / MAX_BROWSER_FRAME_RATE;

/**
 * Bytes waiting in a socket's send buffer above which a sender drops browser
 * frames instead of sending them (256 KiB).
 *
 * @remarks
 * Far below the 4 MiB at which a runner pauses its event frames: frames
 * yield to events long before events would have to wait, and a slow link
 * shows fewer frames, never a growing queue of old ones.
 */
export const BROWSER_FRAME_BACKPRESSURE_BYTES = 256 * 1024;

/** Picture formats of a browser frame. */
export const BROWSER_FRAME_FORMATS = ['jpeg', 'png'] as const;

/** Schema of a browser frame's picture format. */
export const BrowserFrameFormatSchema = z.enum(BROWSER_FRAME_FORMATS);

/** Picture format of a browser frame, see {@link BROWSER_FRAME_FORMATS}. */
export type BrowserFrameFormat = z.infer<typeof BrowserFrameFormatSchema>;

/** Media type of each picture format, for the `Blob` a viewer builds. */
export const BROWSER_FRAME_MEDIA_TYPES: Readonly<Record<BrowserFrameFormat, string>> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
};

/**
 * Schema of the metadata of a browser frame.
 *
 * @remarks
 * `seq` grows with every frame the runner sends on a stream; a gap is a
 * frame that was dropped, and a receiver drops a frame whose `seq` is not
 * greater than the last one it showed for that stream. `url` and `title`
 * are plain text, not checked URLs: the runner replaces known secret values
 * in them like in any event string, and cuts them to their maximum. The
 * picture itself cannot be redacted: a secret a page displays is in the
 * frame, which is why frames are shown and never stored.
 */
export const BrowserFrameMetaSchema = z.object({
  /** Session whose browser the frame shows. */
  sessionId: IdSchema,
  /** Stream the frame belongs to: the `streamId` of its `screencast_start`. */
  streamId: IdSchema,
  /** Position of the frame in its stream, from 1. */
  seq: z.int().min(1),
  /** When the browser produced the picture (the runner's clock). */
  ts: TimestampSchema,
  format: BrowserFrameFormatSchema,
  /** Size of the picture, in bytes: what follows the metadata. */
  size: z.int().min(1).max(MAX_BROWSER_FRAME_BYTES),
  /** Viewport of the page, in CSS pixels; the picture may be scaled down. */
  viewport: BrowserViewportSchema,
  /** URL of the page shown. */
  url: z.string().max(MAX_BROWSER_URL_LENGTH),
  /** Title of the page shown; may be empty. */
  title: z.string().max(MAX_BROWSER_TITLE_LENGTH),
});

/** Metadata of a browser frame. */
export type BrowserFrameMeta = z.infer<typeof BrowserFrameMetaSchema>;

/** A decoded browser frame. */
export interface BrowserFrame {
  /** The frame's metadata. */
  meta: BrowserFrameMeta;
  /** The picture's bytes: a view into the decoded frame, not a copy. */
  image: Uint8Array;
}

/**
 * Why a binary frame is not a valid browser frame.
 *
 * @remarks
 * `too_short`: shorter than the prefix. `unknown_kind`: its first byte is
 * not {@link BROWSER_FRAME_KIND}. `unsupported_version`: a layout this build
 * does not know. `invalid_metadata`: the metadata length, its UTF-8, its
 * JSON or its fields are wrong, or it is larger than
 * {@link MAX_BROWSER_FRAME_META_BYTES}. `size_mismatch`: the picture is not
 * as long as the metadata says.
 */
export type BrowserFrameErrorReason =
  'too_short' | 'unknown_kind' | 'unsupported_version' | 'invalid_metadata' | 'size_mismatch';

/**
 * Thrown when bytes are not a valid browser frame, or when a frame cannot
 * be built from its parts.
 *
 * @remarks
 * A receiver drops such a frame; the server may also close a runner
 * connection that sends one, as for any invalid message.
 */
export class BrowserFrameError extends Error {
  /**
   * Creates the error.
   *
   * @param reason - What is wrong with the frame.
   * @param message - Details, for a log line.
   */
  constructor(
    readonly reason: BrowserFrameErrorReason,
    message: string,
  ) {
    super(message);
    this.name = 'BrowserFrameError';
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/**
 * Builds the binary WebSocket frame of one browser picture.
 *
 * @remarks
 * Layout, integers in network byte order:
 *
 * | Bytes        | Content                                              |
 * | ------------ | ---------------------------------------------------- |
 * | 0            | {@link BROWSER_FRAME_KIND}                           |
 * | 1            | {@link BROWSER_FRAME_VERSION}                        |
 * | 2 to 3       | length `n` of the metadata, unsigned 16 bits         |
 * | 4 to 3 + `n` | the metadata: {@link BrowserFrameMetaSchema} as JSON |
 * | the rest     | the picture, `meta.size` bytes                       |
 *
 * The same bytes travel on both hops: the runner builds the frame, the
 * server checks it ({@link decodeBrowserFrame}) and forwards it unchanged to
 * the viewers.
 *
 * @param meta - The frame's metadata; `size` must be the picture's length.
 * @param image - The picture's bytes.
 * @returns The frame.
 * @throws ZodError when the metadata is invalid.
 * @throws BrowserFrameError when the picture is not `meta.size` bytes long
 *   (`size_mismatch`) or the metadata is too large (`invalid_metadata`).
 */
export function encodeBrowserFrame(meta: BrowserFrameMeta, image: Uint8Array): Uint8Array {
  const checked = BrowserFrameMetaSchema.parse(meta);
  if (image.byteLength !== checked.size) {
    throw new BrowserFrameError(
      'size_mismatch',
      `The picture has ${image.byteLength} bytes, the metadata says ${checked.size}`,
    );
  }
  const json = encoder.encode(JSON.stringify(checked));
  if (json.byteLength > MAX_BROWSER_FRAME_META_BYTES) {
    throw new BrowserFrameError(
      'invalid_metadata',
      `The metadata has ${json.byteLength} bytes, more than ${MAX_BROWSER_FRAME_META_BYTES}`,
    );
  }
  const frame = new Uint8Array(BROWSER_FRAME_PREFIX_BYTES + json.byteLength + image.byteLength);
  frame[0] = BROWSER_FRAME_KIND;
  frame[1] = BROWSER_FRAME_VERSION;
  new DataView(frame.buffer).setUint16(2, json.byteLength);
  frame.set(json, BROWSER_FRAME_PREFIX_BYTES);
  frame.set(image, BROWSER_FRAME_PREFIX_BYTES + json.byteLength);
  return frame;
}

/**
 * Reads a binary WebSocket frame as a browser frame
 * ({@link encodeBrowserFrame} describes the layout).
 *
 * @remarks
 * Checks everything a receiver relies on: the kind and version, the
 * metadata against its schema, and that the picture has exactly the length
 * the metadata announces. It does not look inside the picture. Unknown
 * metadata fields are ignored, so a later version can add optional ones.
 *
 * @param frame - The bytes of one binary frame.
 * @returns The metadata and the picture (a view into `frame`).
 * @throws BrowserFrameError when the bytes are not a valid browser frame.
 */
export function decodeBrowserFrame(frame: Uint8Array): BrowserFrame {
  if (frame.byteLength < BROWSER_FRAME_PREFIX_BYTES) {
    throw new BrowserFrameError('too_short', `A frame of ${frame.byteLength} bytes has no prefix`);
  }
  if (frame[0] !== BROWSER_FRAME_KIND) {
    throw new BrowserFrameError('unknown_kind', `Unknown binary frame kind ${frame[0] ?? -1}`);
  }
  if (frame[1] !== BROWSER_FRAME_VERSION) {
    throw new BrowserFrameError(
      'unsupported_version',
      `Unsupported browser frame version ${frame[1] ?? -1}`,
    );
  }
  const metaLength = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint16(2);
  const metaEnd = BROWSER_FRAME_PREFIX_BYTES + metaLength;
  if (metaLength === 0 || metaLength > MAX_BROWSER_FRAME_META_BYTES || metaEnd > frame.byteLength) {
    throw new BrowserFrameError('invalid_metadata', `Invalid metadata length ${metaLength}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(frame.subarray(BROWSER_FRAME_PREFIX_BYTES, metaEnd)));
  } catch {
    throw new BrowserFrameError('invalid_metadata', 'The metadata is not UTF-8 JSON');
  }
  const meta = BrowserFrameMetaSchema.safeParse(value);
  if (!meta.success) {
    throw new BrowserFrameError('invalid_metadata', 'The metadata does not match its schema');
  }
  const image = frame.subarray(metaEnd);
  if (image.byteLength !== meta.data.size) {
    throw new BrowserFrameError(
      'size_mismatch',
      `The picture has ${image.byteLength} bytes, the metadata says ${meta.data.size}`,
    );
  }
  return { meta: meta.data, image };
}

/**
 * Tells whether a sender may send a browser frame now, or must drop it.
 *
 * @remarks
 * The rule of every hop, so frames are never queued: a frame is sent only
 * while the socket has at most {@link BROWSER_FRAME_BACKPRESSURE_BYTES}
 * waiting, and not sooner than {@link BROWSER_FRAME_MIN_INTERVAL_MS} after
 * the previous frame of the stream. A frame that may not be sent is
 * dropped, or kept as the single latest one and replaced by the next: a
 * sender never holds two.
 *
 * The runner applies it to its connection to the server, where events and
 * acks share the socket. The server applies it to each viewer's socket,
 * with `msSinceLastFrame` infinite: the rate was already limited upstream.
 *
 * @param bufferedBytes - Bytes waiting in the socket's send buffer.
 * @param msSinceLastFrame - Time since the previous frame was sent on the
 *   stream, in milliseconds; `Infinity` for the first one.
 * @returns True when the frame may be sent.
 */
export function canSendBrowserFrame(bufferedBytes: number, msSinceLastFrame: number): boolean {
  return (
    bufferedBytes <= BROWSER_FRAME_BACKPRESSURE_BYTES &&
    msSinceLastFrame >= BROWSER_FRAME_MIN_INTERVAL_MS
  );
}
