import { lookup } from 'node:dns/promises';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  request as httpRequest,
  type Server,
  type ServerResponse,
  STATUS_CODES,
} from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import {
  type EgressDecision,
  type EgressDecisionRequest,
  isIpAddress,
  normalizeEgressHost,
} from '@app/protocol';
import type { Decide } from './decisions.js';
import type { ProxyLogger } from './log.js';

/** Path of the proxy's own health check (`GET`, origin-form). */
export const HEALTH_PATH = '/healthz';

/** Longest wait for a connection to a destination, in milliseconds. */
export const CONNECT_TIMEOUT_MS = 10_000;

/**
 * Longest silence on a tunnel or a forwarded request before it is closed, in
 * milliseconds. Long enough for a model API stream between two chunks.
 */
export const IDLE_TIMEOUT_MS = 15 * 60_000;

/** At most one log line per client, host and port refused in this window. */
export const DENIAL_LOG_INTERVAL_MS = 60_000;

/**
 * How often an open tunnel is checked again with the server, in
 * milliseconds: it is closed once an answer refuses it (an allowlist change)
 * or is for another sandbox (its address changed hands).
 */
export const TUNNEL_RECHECK_MS = 60_000;

/**
 * How long an open tunnel may go without a successful re-check while the
 * server cannot answer, in milliseconds, counted from the last answer that
 * allowed it: one failed re-check (a server restart) is tolerated, the next
 * one closes it.
 */
export const TUNNEL_RECHECK_GRACE_MS = 90_000;

/** Request headers that concern one connection only (RFC 9110, 7.6.1), never forwarded. */
const HOP_BY_HOP = new Set([
  'connection',
  'proxy-connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-authenticate',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'expect',
]);

/** Everything the proxy needs; tests pass fakes. */
export interface EgressProxyOptions {
  /** Asks the server about a destination (`proxyDecisions`). */
  decide: Decide;
  /** Tells whether an address may be connected to (`connectableAddresses`). */
  canConnect: (address: string) => boolean;
  /** Resolves a host name to its addresses; default `dns.lookup` with `all`. */
  resolve?: (host: string) => Promise<string[]>;
  /** Where the proxy logs. */
  log: ProxyLogger;
  /** Longest wait for a destination's connection; default {@link CONNECT_TIMEOUT_MS}. */
  connectTimeoutMs?: number;
  /** Longest silence on a connection; default {@link IDLE_TIMEOUT_MS}. */
  idleTimeoutMs?: number;
  /** Interval of the re-check of open tunnels; default {@link TUNNEL_RECHECK_MS}. */
  recheckMs?: number;
  /**
   * Longest time an open tunnel stays without a successful re-check;
   * default {@link TUNNEL_RECHECK_GRACE_MS}.
   */
  recheckGraceMs?: number;
  /** Most client connections at once; default 4096. */
  maxConnections?: number;
}

/** A running proxy. */
export interface EgressProxy {
  /** The HTTP server; listen with `server.listen`. */
  server: Server;
  /** Stops listening and closes every connection, tunnels included. */
  close(): Promise<void>;
}

/** A destination: normalized host and port. */
export interface Destination {
  /** Host, normalized (`normalizeEgressHost`). */
  host: string;
  /** Port, 1 to 65535. */
  port: number;
}

/** Why the proxy does not open a connection, as the client is told. */
interface Refusal {
  status: number;
  /** RFC 9209 `Proxy-Status` error type. */
  error: string;
  message: string;
}

/**
 * Parses the target of a `CONNECT` request (authority-form).
 *
 * @param authority - `host:port` or `[ipv6]:port`.
 * @returns The normalized destination, or null when it is not one.
 */
export function parseConnectTarget(authority: string): Destination | null {
  const match = /^(\[[^\]]+\]|[^:[\]]+):(\d{1,5})$/.exec(authority);
  if (match === null) return null;
  const port = Number(match[2]);
  const host = normalizeEgressHost(match[1] ?? '');
  return host === null || port < 1 || port > 65_535 ? null : { host, port };
}

/**
 * Builds the headers forwarded with a plain HTTP request or response:
 * every header but the hop-by-hop ones and those `Connection` names.
 *
 * @param headers - Headers as received.
 * @returns The headers to send on.
 */
export function forwardedHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const named = new Set(
    (headers.connection ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter((name) => name !== ''),
  );
  const result: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !HOP_BY_HOP.has(name) && !named.has(name)) result[name] = value;
  }
  return result;
}

/**
 * Creates the egress proxy of restricted sandboxes.
 *
 * @remarks
 * Two ways in, no TLS interception:
 * - `CONNECT host:port` (HTTPS, and any TLS client): the decision is on the
 *   host name the client names; once allowed, bytes are relayed both ways.
 * - an absolute-form plain HTTP request (`GET http://host/path`): the
 *   decision is on the URL's host, which also replaces the `Host` header
 *   sent on (RFC 9112, 3.2.2), so a request cannot name one host and
 *   address another.
 *
 * For each, the proxy asks the server (`decide`) with the client's address,
 * then resolves the host itself and connects only to an address
 * `canConnect` accepts. Refusals answer `403` (policy, or a non-public
 * address), `502` (DNS or connection failure) or `503` (the server could
 * not answer: fail closed), with a `Proxy-Status` header and a one-line
 * text body. `GET /healthz` answers `200`. Upgrades are refused (`501`).
 *
 * @param options - Decision, address check, resolver, logger and limits.
 * @returns The proxy, not yet listening.
 */
export function createEgressProxy(options: EgressProxyOptions): EgressProxy {
  const { decide, canConnect, log } = options;
  const resolve =
    options.resolve ??
    (async (host: string) =>
      (await lookup(host, { all: true, order: 'verbatim' })).map((entry) => entry.address));
  const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const recheckMs = options.recheckMs ?? TUNNEL_RECHECK_MS;
  const recheckGraceMs = options.recheckGraceMs ?? TUNNEL_RECHECK_GRACE_MS;
  const tunnels = new Set<Socket>();
  const deniedLogged = new Map<string, number>();

  /**
   * Logs a refused destination, once per client, host and port a minute.
   *
   * @param client - Client address.
   * @param destination - The destination.
   * @param reason - Why.
   */
  function logDenied(client: string, destination: Destination, reason: string): void {
    const key = `${client}|${destination.host}|${String(destination.port)}`;
    const now = Date.now();
    const last = deniedLogged.get(key);
    if (last !== undefined && now - last < DENIAL_LOG_INTERVAL_MS) return;
    if (deniedLogged.size >= 10_000) deniedLogged.clear();
    deniedLogged.set(key, now);
    log.info('egress denied', { client, host: destination.host, port: destination.port, reason });
  }

  /**
   * Decides and resolves a destination.
   *
   * @param client - Client address.
   * @param destination - The destination.
   * @returns The addresses to try and the server's answer, or the refusal.
   */
  async function admit(
    client: string,
    destination: Destination,
  ): Promise<{ addresses: string[]; decision: EgressDecision } | Refusal> {
    let decision: EgressDecision;
    try {
      decision = await decide({ address: client, ...destination });
    } catch (error) {
      log.warn('egress decision failed', {
        client,
        host: destination.host,
        error: (error as Error).message,
      });
      return {
        status: 503,
        error: 'proxy_internal_error',
        message: 'The egress policy could not be checked; try again.',
      };
    }
    if (!decision.allow) {
      logDenied(client, destination, decision.reason);
      return {
        status: 403,
        error: 'http_request_denied',
        message: refusalText(decision, destination),
      };
    }
    log.debug('egress allowed', { client, ...destination, reason: decision.reason });
    let addresses: string[];
    try {
      addresses = isIpAddress(destination.host)
        ? [destination.host]
        : await resolve(destination.host);
    } catch {
      return {
        status: 502,
        error: 'dns_error',
        message: `${destination.host} could not be resolved.`,
      };
    }
    const connectable = addresses.filter(canConnect);
    if (connectable.length === 0) {
      logDenied(client, destination, 'non_public_address');
      return {
        status: 403,
        error: 'destination_ip_prohibited',
        message: `${destination.host} resolves to a non-public address, which the egress proxy does not reach.`,
      };
    }
    return { addresses: connectable, decision };
  }

  /**
   * Connects to the first address that answers, each within the timeout.
   *
   * @param addresses - Addresses to try, in order.
   * @param port - Port.
   * @returns The connected socket.
   * @throws Error of the last attempt when none connects.
   */
  async function connectTo(addresses: readonly string[], port: number): Promise<Socket> {
    let last: unknown = new Error('no address');
    for (const address of addresses) {
      try {
        return await connectOne(address, port, connectTimeoutMs);
      } catch (error) {
        last = error;
      }
    }
    throw last;
  }

  /**
   * Handles a `CONNECT`: decides, connects, then relays both ways.
   *
   * @param request - The request.
   * @param client - The client's socket.
   * @param head - Bytes the client already sent after the request.
   */
  async function handleConnect(request: IncomingMessage, client: Socket, head: Buffer) {
    const destination = parseConnectTarget(request.url ?? '');
    if (destination === null) {
      refuseSocket(client, {
        status: 400,
        error: 'http_request_error',
        message: 'Expected CONNECT host:port.',
      });
      return;
    }
    const admitted = await admit(client.remoteAddress ?? '', destination);
    if ('status' in admitted) {
      refuseSocket(client, admitted);
      return;
    }
    let upstream: Socket;
    try {
      upstream = await connectTo(admitted.addresses, destination.port);
    } catch {
      refuseSocket(client, {
        status: 502,
        error: 'connection_refused',
        message: `Could not connect to ${destination.host}:${String(destination.port)}.`,
      });
      return;
    }
    if (client.destroyed) {
      upstream.destroy();
      return;
    }
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length > 0) upstream.write(head);
    relay(client, upstream);
    recheck(client, { address: client.remoteAddress ?? '', ...destination }, admitted.decision);
  }

  /**
   * Asks the server about an open tunnel every {@link TUNNEL_RECHECK_MS}
   * and closes it when the answer refuses it or is for another sandbox
   * than the one it was opened for. A failed question keeps the tunnel for
   * {@link TUNNEL_RECHECK_GRACE_MS} from the last answer that allowed it (a
   * restarting server must not cut every transfer; new connections are
   * refused meanwhile), then closes it: no tunnel outlives its last
   * authorization by more than that.
   *
   * @param client - The client's socket; closing it closes the tunnel.
   * @param question - Client address and destination, as first asked.
   * @param admitted - The answer the tunnel was opened with.
   */
  function recheck(client: Socket, question: EgressDecisionRequest, admitted: EgressDecision) {
    let confirmedAt = Date.now();
    const timer = setInterval(() => {
      decide(question).then(
        (answer) => {
          if (answer.allow && answer.sandbox === admitted.sandbox) {
            confirmedAt = Date.now();
            return;
          }
          log.info('egress tunnel closed', {
            client: question.address,
            host: question.host,
            port: question.port,
            reason: answer.allow ? 'sandbox_changed' : answer.reason,
          });
          client.destroy();
        },
        (error: unknown) => {
          const expired = Date.now() - confirmedAt >= recheckGraceMs;
          log.warn('egress tunnel re-check failed', {
            client: question.address,
            host: question.host,
            error: (error as Error).message,
            closed: expired,
          });
          if (expired) client.destroy();
        },
      );
    }, recheckMs);
    timer.unref();
    client.once('close', () => {
      clearInterval(timer);
    });
  }

  /**
   * Relays bytes both ways until either side closes or stays silent.
   *
   * @param client - The client's socket.
   * @param upstream - The destination's socket.
   */
  function relay(client: Socket, upstream: Socket): void {
    tunnels.add(client);
    const close = () => {
      tunnels.delete(client);
      client.destroy();
      upstream.destroy();
    };
    for (const socket of [client, upstream]) {
      socket.setTimeout(idleTimeoutMs);
      socket.on('timeout', close);
      socket.on('error', close);
      socket.on('close', close);
    }
    client.pipe(upstream);
    upstream.pipe(client);
  }

  /**
   * Handles a plain HTTP request: the health check, or an absolute-form
   * request to forward.
   *
   * @param request - The request.
   * @param response - Its response.
   */
  async function handleRequest(request: IncomingMessage, response: ServerResponse) {
    const target = request.url ?? '';
    if (target.startsWith('/')) {
      request.resume();
      if (target === HEALTH_PATH && (request.method === 'GET' || request.method === 'HEAD')) {
        response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('ok\n');
        return;
      }
      refuse(response, {
        status: 400,
        error: 'http_request_error',
        message: 'This is a forward proxy: send absolute-form requests, or CONNECT for HTTPS.',
      });
      return;
    }
    const url = URL.parse(target);
    const host = url === null ? null : normalizeEgressHost(url.hostname);
    if (url?.protocol !== 'http:' || url.username !== '' || url.password !== '' || host === null) {
      request.resume();
      refuse(response, {
        status: 400,
        error: 'http_request_error',
        message: 'Expected an http:// URL without credentials; use CONNECT for HTTPS.',
      });
      return;
    }
    const destination = { host, port: url.port === '' ? 80 : Number(url.port) };
    // Checked after each wait: a client that left while the decision or the
    // dial was pending gets no connection to the origin.
    const gone = () => request.socket.destroyed;
    const admitted = await admit(request.socket.remoteAddress ?? '', destination);
    if (gone()) return;
    if ('status' in admitted) {
      request.resume();
      refuse(response, admitted);
      return;
    }
    let socket: Socket;
    try {
      socket = await connectTo(admitted.addresses, destination.port);
    } catch {
      request.resume();
      refuse(response, {
        status: 502,
        error: 'connection_refused',
        message: `Could not connect to ${destination.host}:${String(destination.port)}.`,
      });
      return;
    }
    if (gone()) {
      socket.destroy();
      return;
    }
    const headers = forwardedHeaders(request.headers);
    headers.host = url.host;
    const upstream = httpRequest({
      method: request.method,
      path: `${url.pathname}${url.search}`,
      headers,
      createConnection: () => socket,
    });
    upstream.setTimeout(idleTimeoutMs, () => upstream.destroy(new Error('idle timeout')));
    upstream.on('response', (answer) => {
      response.writeHead(
        answer.statusCode ?? 502,
        answer.statusMessage,
        forwardedHeaders(answer.headers),
      );
      answer.pipe(response);
      answer.on('error', () => response.destroy());
    });
    upstream.on('error', () => {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      refuse(response, {
        status: 502,
        error: 'connection_terminated',
        message: `The connection to ${destination.host}:${String(destination.port)} failed.`,
      });
    });
    request.on('error', () => upstream.destroy());
    response.on('close', () => {
      if (!response.writableFinished) upstream.destroy();
    });
    request.pipe(upstream);
  }

  const server = createServer(
    { requestTimeout: 0, headersTimeout: 30_000 },
    (request, response) => {
      void handleRequest(request, response);
    },
  );
  server.maxConnections = options.maxConnections ?? 4096;
  server.on('connect', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    // A raw socket has no error listener: add one before anything awaits.
    socket.on('error', () => undefined);
    void handleConnect(request, socket as Socket, head);
  });
  server.on('upgrade', (_request: IncomingMessage, socket: Duplex) => {
    socket.on('error', () => undefined);
    refuseSocket(socket, {
      status: 501,
      error: 'http_request_error',
      message: 'Upgrades are not proxied; use CONNECT.',
    });
  });
  server.on('clientError', (_error, socket: Duplex) => {
    socket.on('error', () => undefined);
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    else socket.destroy();
  });

  return {
    server,
    close: () =>
      new Promise<void>((done) => {
        server.close(() => {
          done();
        });
        server.closeAllConnections();
        for (const socket of tunnels) socket.destroy();
        tunnels.clear();
      }),
  };
}

/**
 * The text a refused client reads.
 *
 * @param decision - The server's refusal.
 * @param destination - The destination.
 * @returns One line.
 */
function refusalText(decision: EgressDecision, destination: Destination): string {
  const target = `${destination.host.includes(':') ? `[${destination.host}]` : destination.host}:${String(destination.port)}`;
  switch (decision.reason) {
    case 'unknown_sandbox':
      return 'This client is not a running sandbox.';
    case 'invalid_host':
      return `${target} is not a valid destination.`;
    default:
      return (
        `${target} is not on this sandbox's egress allowlist. An administrator can add it to ` +
        "ORCH_EGRESS_ALLOWLIST, or the project's owner to the project's allowed hosts."
      );
  }
}

/**
 * Answers a refusal on a raw socket (`CONNECT`, upgrade) and closes it.
 *
 * @param socket - The client's socket.
 * @param refusal - Status, `Proxy-Status` error and text.
 */
function refuseSocket(socket: Duplex, refusal: Refusal): void {
  const body = `${refusal.message}\n`;
  socket.end(
    `HTTP/1.1 ${String(refusal.status)} ${STATUS_CODES[refusal.status] ?? ''}\r\n` +
      `Proxy-Status: egress-proxy; error=${refusal.error}\r\n` +
      'Content-Type: text/plain; charset=utf-8\r\n' +
      `Content-Length: ${String(Buffer.byteLength(body))}\r\n` +
      'Connection: close\r\n\r\n' +
      body,
  );
}

/**
 * Answers a refusal to a plain HTTP request.
 *
 * @param response - The response.
 * @param refusal - Status, `Proxy-Status` error and text.
 */
function refuse(response: ServerResponse, refusal: Refusal): void {
  response
    .writeHead(refusal.status, {
      'proxy-status': `egress-proxy; error=${refusal.error}`,
      'content-type': 'text/plain; charset=utf-8',
      connection: 'close',
    })
    .end(`${refusal.message}\n`);
}

/**
 * Opens one TCP connection within a deadline.
 *
 * @param address - IP address.
 * @param port - Port.
 * @param timeoutMs - Deadline.
 * @returns The connected socket, with an error listener attached.
 * @throws Error when the connection fails or times out.
 */
function connectOne(address: string, port: number, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: address, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('connect timeout'));
    }, timeoutMs);
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
  });
}
