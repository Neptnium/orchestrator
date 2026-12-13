import { STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';

/** Raw browser client, before the HTTP response or WebSocket handshake has started. */
export type PreviewClient =
  | { kind: 'http'; request: IncomingMessage; response: ServerResponse }
  | { kind: 'websocket'; request: IncomingMessage; socket: Duplex; head: Buffer };

const HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'expect',
  'http2-settings',
]);
const REQUEST_HEADERS = new Set(['host', 'cookie', 'forwarded', 'x-real-ip']);
const RESPONSE_HEADERS = new Set([
  'set-cookie',
  'set-cookie2',
  'clear-site-data',
  'alt-svc',
  'strict-transport-security',
  'service-worker-allowed',
  'x-frame-options',
  'origin-agent-cluster',
  'cache-control',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'x-accel-redirect',
  'x-sendfile',
]);

/** Filters one hop's header pairs and browser security metadata.
 * @param pairs - Untrusted header pairs.
 * @param request - True for browser-to-sandbox headers.
 * @param upgrade - True for a WebSocket handshake.
 * @returns Sanitized headers for the other end.
 */
export function previewHeaders(
  pairs: readonly [string, string][],
  request: boolean,
  upgrade: boolean,
): [string, string][] {
  const lower = pairs.map(([name, value]): [string, string] => [name.toLowerCase(), value]);
  const nominated = new Set(
    lower
      .filter(([name]) => name === 'connection')
      .flatMap(([, value]) =>
        value
          .toLowerCase()
          .split(',')
          .map((field) => field.trim()),
      ),
  );
  const forbidden = request ? REQUEST_HEADERS : RESPONSE_HEADERS;
  const filtered = lower.filter(
    ([name]) =>
      !nominated.has(name) &&
      !HOP_HEADERS.has(name) &&
      !forbidden.has(name) &&
      (!request || (!name.startsWith('x-forwarded-') && !name.startsWith('x-orch-'))),
  );
  if (upgrade) filtered.push(['connection', 'Upgrade'], ['upgrade', 'websocket']);
  return filtered;
}

/** Converts Node header storage to pairs without discarding duplicates.
 * @param raw - Alternating names and values.
 * @returns Header pairs.
 */
export function headerPairs(raw: readonly string[]): [string, string][] {
  const result: [string, string][] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = raw[i];
    const value = raw[i + 1];
    if (name !== undefined && value !== undefined) result.push([name, value]);
  }
  return result;
}

/** Answers a refusal or connection failure using the client's protocol.
 * @param client - HTTP or upgrade client.
 * @param status - Failure status.
 */
export function previewError(client: PreviewClient, status: number): void {
  const message = STATUS_CODES[status] ?? 'Preview unavailable';
  if (client.kind === 'http') {
    const { response } = client;
    if (response.destroyed) return;
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.writeHead(status, {
      'Cache-Control': 'no-store',
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      Connection: 'close',
    });
    response.end(message);
    return;
  }
  const { socket } = client;
  if (!socket.destroyed) {
    socket.end(
      `HTTP/1.1 ${status} ${message}\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  }
}
