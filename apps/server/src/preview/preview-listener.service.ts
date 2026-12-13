import { AllowedHosts } from '../common/allowed-hosts.js';
import { singleHost } from '../common/http-host.js';
import { StreamLimits } from '../streams/stream-limits.service.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import { PREVIEW_GRANT_PATH, PREVIEW_IDLE_MS, PREVIEW_MAX_BODY_BYTES } from '@app/protocol';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { proxyPreviewRequest, proxyUpgrade } from '../instances/forwarding.js';
import { RunnerForwarding } from '../instances/runner-forwarding.service.js';
import { PREVIEW_COOKIE, PREVIEW_COOKIE_SECONDS, PreviewGrants } from './preview-grants.service.js';
import { type PreviewClient, previewError } from './preview-http.js';
import { PreviewOrigin } from './preview-origin.js';
import { PreviewRelay } from './preview-relay.service.js';

// Allow the owning server to use its queue deadline and then its stream deadline.
const PEER_TIMEOUT_MS = 2 * PREVIEW_IDLE_MS + 5_000;

/** The dedicated, isolated listener for private preview traffic and grant exchange. */
@Injectable()
export class PreviewListener {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PreviewGrants) private readonly grants: PreviewGrants,
    @Inject(PreviewOrigin) private readonly origins: PreviewOrigin,
    @Inject(PreviewRelay) private readonly relay: PreviewRelay,
    @Inject(RunnerForwarding) private readonly forwarding: RunnerForwarding,
    @Inject(StreamLimits) private readonly limits: StreamLimits,
    @Inject(AllowedHosts) private readonly hosts: AllowedHosts,
  ) {}

  /** Binds the separate port and prepares the shared signing state.
   * @returns Actual bound listener port.
   */
  async start(): Promise<number> {
    await this.grants.start();
    const server = createServer((request, response) => {
      // Only this listener sees the grant URL. Failures never log it or sandbox data.
      const client: PreviewClient = { kind: 'http', request, response };
      request.on('error', () => response.destroy());
      response.on('error', () => response.destroy());
      void this.handle(client).catch(() => {
        previewError(client, 503);
      });
    });
    this.server = server;
    server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    server.on('upgrade', (request, socket, head) => {
      socket.on('error', () => socket.destroy());
      socket.pause();
      const client: PreviewClient = { kind: 'websocket', request, socket, head };
      void this.handle(client).catch(() => {
        previewError(client, 503);
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.config.preview.listenPort, this.config.listenHost, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const port = (server.address() as AddressInfo).port;
    this.origins.listening(port);
    return port;
  }

  /** Stops accepting previews and closes any HTTP or upgraded connections. */
  async stop(): Promise<void> {
    const server = this.server;
    if (server === null) return;
    this.server = null;
    const stopped = new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    for (const socket of this.sockets) socket.destroy();
    await stopped;
  }

  private async handle(client: PreviewClient): Promise<void> {
    const { request } = client;
    const address = this.origins.parse(singleHost(request));
    if (address === null) {
      this.hosts.refuse(request, client.kind === 'http' ? client.response : client.socket);
      return;
    }
    const path = request.url ?? '';
    if (
      !path.startsWith('/') ||
      path.startsWith('//') ||
      path.includes('\\') ||
      path.includes('#') ||
      path.length > 8192
    ) {
      previewError(client, 400);
      return;
    }

    const url = new URL(path, address.origin);
    if (url.pathname === PREVIEW_GRANT_PATH) {
      if (client.kind !== 'http' || request.method !== 'GET') {
        previewError(client, 405);
        return;
      }
      const grant = url.searchParams.get('grant') ?? '';
      const redeemed = await this.grants.redeem(address, grant, request);
      if (redeemed === null) {
        previewError(client, 401);
        return;
      }
      const cookie = `${PREVIEW_COOKIE}=${redeemed.cookie}; Path=/; Max-Age=${PREVIEW_COOKIE_SECONDS}; HttpOnly; Secure; SameSite=None; Partitioned`;
      client.response
        .writeHead(303, {
          'Set-Cookie': cookie,
          Location: '/',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': `frame-ancestors ${redeemed.appOrigin}`,
          'Referrer-Policy': 'no-referrer',
        })
        .end();
      return;
    }

    if (Number(request.headers['content-length'] ?? 0) > PREVIEW_MAX_BODY_BYTES) {
      previewError(client, 413);
      return;
    }
    if (!allowsRequest(client, address.origin)) {
      previewError(client, 403);
      return;
    }
    const cookie = previewCookie(request.headers.cookie);
    if (cookie === null) {
      previewError(client, 401);
      return;
    }
    const access = await this.grants.authorize(address, cookie);
    if (client.kind === 'http' ? client.response.destroyed : client.socket.destroyed) return;
    if (access === null) {
      previewError(client, 401);
      return;
    }

    const target = await this.forwarding.target(request.headers, access.grant.sandbox_id, true);
    if (client.kind === 'http' ? client.response.destroyed : client.socket.destroyed) return;
    if (target === null) {
      if (client.kind === 'websocket') {
        if ((await this.limits.admit(access.user.id, null, client.socket)) !== null) {
          previewError(client, 429);
          return;
        }
        if (client.socket.destroyed) return;
      }
      this.relay.open(address, access, cookie, client);
      return;
    }
    const fail = (): void => {
      previewError(client, 503);
    };
    if (client.kind === 'websocket') {
      const stop = proxyUpgrade(
        target,
        request,
        client.socket,
        client.head,
        this.forwarding.serverId,
        fail,
        PEER_TIMEOUT_MS,
      );
      client.socket.once('close', stop);
    } else {
      proxyPreviewRequest(
        target,
        request,
        client.response,
        this.forwarding.serverId,
        fail,
        PEER_TIMEOUT_MS,
      );
    }
  }
}

function previewCookie(header: string | undefined): string | null {
  const values = header
    ?.split(';')
    .map((field) => field.trim())
    .filter((field) => field.startsWith(`${PREVIEW_COOKIE}=`));
  return values?.length === 1 ? (values[0]?.slice(PREVIEW_COOKIE.length + 1) ?? null) : null;
}

function allowsRequest(client: PreviewClient, origin: string): boolean {
  const { headers, method } = client.request;
  if (headers['service-worker'] !== undefined || headers['sec-fetch-dest'] === 'serviceworker')
    return false;
  if (headers.origin !== undefined && headers.origin !== origin) return false;
  if (client.kind === 'websocket') {
    const key = headers['sec-websocket-key'];
    return (
      method === 'GET' &&
      headers.upgrade?.toLowerCase() === 'websocket' &&
      headers['sec-websocket-version'] === '13' &&
      typeof key === 'string' &&
      /^[A-Za-z0-9+/]{22}==$/.test(key) &&
      !['same-site', 'cross-site'].includes(headers['sec-fetch-site'] ?? '')
    );
  }
  if (headers['sec-fetch-site'] !== 'same-site' && headers['sec-fetch-site'] !== 'cross-site')
    return true;
  return (method === 'GET' || method === 'HEAD') && headers['sec-fetch-mode'] === 'navigate';
}
