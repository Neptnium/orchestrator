import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';

/**
 * Header of a request one server forwarded to another, with the id of the
 * server that forwarded it. A server never forwards a request that carries
 * it: a client that sets it only loses the forwarding.
 */
export const FORWARDED_BY_HEADER = 'x-orch-forwarded-by';

/** How long a forwarded request may take, the runner's own answer included. */
const FORWARD_TIMEOUT_MS = 30_000;
/** Largest answer read back from the other server (a file preview is the largest). */
const MAX_FORWARDED_BODY_BYTES = 32 * 1024 ** 2;

/** Headers that describe one connection, never carried to the next hop (RFC 9110, 7.6.1). */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'expect',
  'http2-settings',
]);

/**
 * Request headers never forwarded: the client address the receiving server
 * might trust from a proxy (`ORCH_TRUSTED_PROXIES` can name the servers'
 * network), which this hop does not vouch for.
 */
const NOT_FORWARDED = new Set(['x-real-ip']);

/**
 * Headers of the original body, never forwarded: the body is the parsed JSON
 * serialized again (Express already inflated a compressed one).
 */
const BODY_HEADERS = new Set(['content-encoding']);

/** The answer of the server a request was forwarded to. */
export interface ForwardedResponse {
  /** Its status. */
  status: number;
  /** Its JSON body, or null when empty. */
  body: unknown;
}

/**
 * Tells whether a request was forwarded by another server.
 *
 * @param headers - The request's headers.
 * @returns True when it carries {@link FORWARDED_BY_HEADER}.
 */
export function wasForwarded(headers: IncomingHttpHeaders): boolean {
  return headers[FORWARDED_BY_HEADER] !== undefined;
}

/**
 * Sends a request again, as it was received, to another server of the
 * installation, and reads its JSON answer.
 *
 * @remarks
 * The user's own headers travel unchanged (cookie, `Host`, `Origin`,
 * `Sec-Fetch-Site`), so the other server authenticates and checks the
 * request exactly as this one did: forwarding gives nobody more access.
 * Only hop-by-hop headers, `X-Real-IP` and `Content-Encoding` are dropped,
 * and the body is the parsed JSON body, serialized again.
 *
 * @param target - Base URL of the other server.
 * @param request - The request received.
 * @param path - Its request target; only its path and query string are used.
 * @param body - Its parsed JSON body, or undefined for none.
 * @param serverId - This server's id, sent in {@link FORWARDED_BY_HEADER}.
 * @returns The other server's status and JSON body.
 * @throws Error when the other server cannot be reached, times out or
 *   answers something that is not JSON.
 */
export function forwardRequest(
  target: string,
  request: Pick<IncomingMessage, 'method' | 'headers'>,
  path: string,
  body: unknown,
  serverId: string,
): Promise<ForwardedResponse> {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (
      value !== undefined &&
      !HOP_BY_HOP.has(name) &&
      !NOT_FORWARDED.has(name) &&
      !BODY_HEADERS.has(name)
    ) {
      headers[name] = value;
    }
  }
  headers[FORWARDED_BY_HEADER] = serverId;
  if (payload !== null) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = payload.length.toString();
  }
  const url = upstreamUrl(target, path);
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const outgoing = send(url, {
      method: request.method ?? 'GET',
      headers,
      timeout: FORWARD_TIMEOUT_MS,
    });
    outgoing.on('timeout', () => {
      outgoing.destroy(new Error('The other server did not answer in time'));
    });
    outgoing.on('error', reject);
    outgoing.on('response', (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_FORWARDED_BODY_BYTES) {
          response.destroy(new Error('The answer of the other server is too large'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({
            status: response.statusCode ?? 502,
            body: text === '' ? null : JSON.parse(text),
          });
        } catch {
          reject(new Error('The other server answered something that is not JSON'));
        }
      });
    });
    outgoing.end(payload ?? undefined);
  });
}

/**
 * Hands a WebSocket upgrade over to another server: the request goes there
 * as it was received, and once that server answers, the two sockets are
 * joined. The other server authenticates and checks it again.
 *
 * @param target - Base URL of the other server.
 * @param request - The upgrade request received.
 * @param socket - Its raw socket, not upgraded here.
 * @param head - First bytes of the upgraded stream.
 * @param serverId - This server's id, sent in {@link FORWARDED_BY_HEADER}.
 * @param unreachable - Called, with nothing written to the socket yet, when
 *   the other server cannot be reached: the caller answers itself.
 * @param timeoutMs - Maximum wait for the other server to answer the upgrade.
 * @returns A function that closes both sockets, for a server that stops: a
 *   joined socket is no longer an HTTP connection it would close.
 */
export function proxyUpgrade(
  target: string,
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  serverId: string,
  unreachable: () => void,
  timeoutMs = FORWARD_TIMEOUT_MS,
): () => void {
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value !== undefined && name !== 'content-length' && !NOT_FORWARDED.has(name)) {
      headers[name] = value;
    }
  }
  headers[FORWARDED_BY_HEADER] = serverId;
  const url = upstreamUrl(target, request.url ?? '/');
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  let answered = false;
  let joined: Duplex | null = null;
  const outgoing = send(url, { method: 'GET', headers, timeout: timeoutMs });
  outgoing.on('timeout', () => {
    outgoing.destroy(new Error('The other server did not answer in time'));
  });
  outgoing.on('error', () => {
    if (answered) socket.destroy();
    else if (!socket.destroyed) unreachable();
  });
  outgoing.on('upgrade', (response, upstream, upstreamHead) => {
    answered = true;
    outgoing.setTimeout(0);
    upstream.setTimeout(0);
    joined = upstream;
    socket.write(statusLine(response) + headerLines(response.rawHeaders) + '\r\n');
    if (upstreamHead.length > 0) socket.write(upstreamHead);
    if (head.length > 0) upstream.write(head);
    const close = (): void => {
      upstream.destroy();
      socket.destroy();
    };
    upstream.on('error', close);
    upstream.on('close', close);
    socket.on('error', close);
    socket.on('close', close);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  outgoing.on('response', (response) => {
    // A refusal (401, 403, 404…): passed on as it is, then the socket closes.
    answered = true;
    const lines = headerLines(response.rawHeaders, HOP_BY_HOP);
    socket.write(`${statusLine(response)}${lines}Connection: close\r\n\r\n`);
    response.pipe(socket);
  });
  outgoing.end();
  return () => {
    outgoing.destroy();
    joined?.destroy();
    socket.destroy();
  };
}

/**
 * The URL a request is forwarded to: the registered server's origin, with
 * the path and query string of the request target only.
 *
 * @remarks
 * A client can send an absolute-form target (`GET http://host/path`) or a
 * path starting with `//`, which the routes still match by their path.
 * Resolved against the other server's URL, either would replace its
 * authority, and the user's cookie would go to the host the client chose.
 *
 * @param target - Base URL of the other server, from the registry.
 * @param requestTarget - The request target as received.
 * @returns The URL on the other server.
 * @throws Error when the target does not parse.
 */
export function upstreamUrl(target: string, requestTarget: string): URL {
  const requested = URL.parse(requestTarget, 'http://request.invalid');
  if (requested === null) throw new Error('The request target does not parse');
  const url = new URL(target);
  url.pathname = requested.pathname;
  url.search = requested.search;
  url.hash = '';
  return url;
}

/**
 * The status line of an answer.
 *
 * @param response - The answer.
 * @returns `HTTP/1.1 <status> <message>` and its line break.
 */
function statusLine(response: IncomingMessage): string {
  return `HTTP/1.1 ${(response.statusCode ?? 502).toString()} ${response.statusMessage ?? ''}\r\n`;
}

/**
 * Header lines from raw name/value pairs.
 *
 * @param raw - Alternating names and values.
 * @param skip - Lowercase names left out.
 * @returns One `name: value` line per pair kept.
 */
function headerLines(raw: readonly string[], skip: ReadonlySet<string> = new Set()): string {
  let lines = '';
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const name = raw[index] ?? '';
    if (!skip.has(name.toLowerCase())) lines += `${name}: ${raw[index + 1] ?? ''}\r\n`;
  }
  return lines;
}

/** Relays an authorized preview request to the registered runner-owning server.
 * @param target - The instance's dedicated preview URL.
 * @param request - Incoming raw request, including the preview cookie.
 * @param response - Browser's response.
 * @param serverId - Prevents another hop.
 * @param unreachable - Called when the runner's server did not respond.
 * @param timeoutMs - Maximum idle time on the inter-server hop.
 */
export function proxyPreviewRequest(
  target: string,
  request: IncomingMessage,
  response: import('node:http').ServerResponse,
  serverId: string,
  unreachable: () => void,
  timeoutMs: number,
): void {
  const headers: Record<string, string | string[]> = {};
  const nominated = new Set(
    request.headers.connection
      ?.toLowerCase()
      .split(',')
      .map((name) => name.trim()),
  );
  for (const [name, value] of Object.entries(request.headers)) {
    if (
      value !== undefined &&
      !nominated.has(name) &&
      !NOT_FORWARDED.has(name) &&
      (!HOP_BY_HOP.has(name) || name === 'content-length')
    )
      headers[name] = value;
  }
  if (
    request.headers['transfer-encoding'] !== undefined ||
    (request.headers['content-length'] !== undefined && headers['content-length'] === undefined)
  ) {
    headers['transfer-encoding'] = 'chunked';
  }
  headers[FORWARDED_BY_HEADER] = serverId;
  const url = upstreamUrl(target, request.url ?? '/');
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const outgoing = send(url, { method: request.method, headers, agent: false, timeout: timeoutMs });
  outgoing.on('timeout', () => outgoing.destroy(new Error('Preview peer timed out')));
  outgoing.on('error', () => {
    if (response.headersSent) response.destroy();
    else if (!response.destroyed) unreachable();
  });
  response.on('close', () => outgoing.destroy());
  request.on('error', () => outgoing.destroy());
  outgoing.on('response', (incoming) => {
    response.writeHead(incoming.statusCode ?? 502, incoming.headers);
    incoming.on('error', () => response.destroy());
    incoming.pipe(response);
  });
  outgoing.flushHeaders();
  request.pipe(outgoing);
}
