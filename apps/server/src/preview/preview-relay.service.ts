import { createHash, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import {
  PREVIEW_CHUNK_BYTES,
  PREVIEW_IDLE_MS,
  PREVIEW_MAX_BODY_BYTES,
  PREVIEW_MAX_STREAMS,
  PreviewFlow,
  PreviewOpenMessageSchema,
  type PreviewAbortReason,
  type PreviewHeadersMessage,
  type PreviewSignal,
  type RunnerMessage,
} from '@app/protocol';
import { AuditService } from '../audit/audit.service.js';
import { userActor } from '../audit/audit-record.js';
import { RunnerGateway } from '../runner-gateway/runner-gateway.js';
import type { RunnerLink } from '../runner-gateway/runner-link.js';
import { PreviewGrants, type PreviewAccess } from './preview-grants.service.js';
import { headerPairs, previewError, previewHeaders, type PreviewClient } from './preview-http.js';
import type { PreviewAddress } from './preview-origin.js';

const RECHECK_MS = 5000;
const MAX_WAITING_PER_SESSION = 128;
const WEBSOCKET_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface RunningPreview {
  connection: RunnerLink;
  port: number;
  flow: PreviewFlow;
  headers: (message: PreviewHeadersMessage) => void;
  ready: () => void;
}

interface WaitingPreview {
  connection: RunnerLink;
  port: number;
  start(): void;
  cancel(status?: number): void;
}

/** Owns ephemeral streams on the instance that holds the runner connection. */
@Injectable()
export class PreviewRelay implements OnModuleInit {
  private readonly streams = new Map<string, RunningPreview>();
  private readonly sessionCounts = new Map<string, number>();
  private readonly waiting = new Map<string, Set<WaitingPreview>>();

  constructor(
    @Inject(RunnerGateway) private readonly gateway: RunnerGateway,
    @Inject(PreviewGrants) private readonly grants: PreviewGrants,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /** Connects the relay to the runner channel. */
  onModuleInit(): void {
    this.gateway.listen({
      message: (link, message) => {
        this.receive(link, message);
      },
      closed: (link) => {
        this.cancelWaiting(link);
        for (const stream of this.streams.values()) {
          if (stream.connection === link) stream.flow.abort('unavailable', false);
        }
      },
    });
  }

  /** Opens a bounded stream on the exact runner authorized for this request.
   * @param address - The session and port encoded in the preview host.
   * @param access - Authorization from Postgres.
   * @param cookie - Credential for periodic revocation checks.
   * @param client - The waiting browser client.
   */
  open(
    address: PreviewAddress,
    access: PreviewAccess,
    cookie: string,
    client: PreviewClient,
  ): void {
    const link = this.gateway.linkOf(access.grant.sandbox_id);
    if (link === null || link.connectionId !== access.connectionId || !link.has('preview')) {
      previewError(client, 503);
      return;
    }
    const { sessionId } = address;
    if (
      (this.sessionCounts.get(sessionId) ?? 0) >= PREVIEW_MAX_STREAMS ||
      this.waiting.has(sessionId)
    ) {
      this.enqueue(address, link, cookie, client);
      return;
    }
    this.start(address, access, link, cookie, client);
  }

  private enqueue(
    address: PreviewAddress,
    link: RunnerLink,
    cookie: string,
    client: PreviewClient,
  ): void {
    const { sessionId, port } = address;
    const queue = this.waiting.get(sessionId) ?? new Set<WaitingPreview>();
    if (queue.size >= MAX_WAITING_PER_SESSION) {
      previewError(client, 429);
      return;
    }
    const output = client.kind === 'http' ? client.response : client.socket;
    let starting = false;
    const remove = (): boolean => {
      if (!queue.delete(pending)) return false;
      clearTimeout(timer);
      output.off('close', disconnect);
      if (queue.size === 0) this.waiting.delete(sessionId);
      return true;
    };
    const disconnect = (): void => {
      pending.cancel();
    };
    const pending: WaitingPreview = {
      connection: link,
      port,
      start: () => {
        if (starting) return;
        starting = true;
        void this.grants
          .authorize(address, cookie)
          .then(
            (access) => {
              if (!remove() || output.destroyed) return;
              if (access === null) previewError(client, 401);
              else if (
                access.connectionId !== link.connectionId ||
                this.gateway.linkOf(access.grant.sandbox_id) !== link
              )
                previewError(client, 503);
              else {
                try {
                  this.start(address, access, link, cookie, client);
                } catch {
                  previewError(client, 503);
                }
              }
            },
            () => {
              if (remove()) previewError(client, 503);
            },
          )
          .finally(() => {
            this.drain(sessionId);
          });
      },
      cancel: (status) => {
        if (!remove()) return;
        if (status !== undefined) previewError(client, status);
        this.drain(sessionId);
      },
    };
    const timer = setTimeout(() => {
      pending.cancel(504);
    }, PREVIEW_IDLE_MS);
    timer.unref();
    output.once('close', disconnect);
    queue.add(pending);
    this.waiting.set(sessionId, queue);
    this.drain(sessionId);
  }

  private drain(sessionId: string): void {
    if ((this.sessionCounts.get(sessionId) ?? 0) >= PREVIEW_MAX_STREAMS) return;
    this.waiting.get(sessionId)?.values().next().value?.start();
  }

  private cancelWaiting(link: RunnerLink, ports?: number[]): void {
    for (const queue of this.waiting.values()) {
      for (const pending of queue) {
        if (pending.connection === link && !ports?.includes(pending.port)) pending.cancel(503);
      }
    }
  }

  private start(
    address: PreviewAddress,
    access: PreviewAccess,
    link: RunnerLink,
    cookie: string,
    client: PreviewClient,
  ): void {
    const { sessionId, port } = address;
    const count = this.sessionCounts.get(sessionId) ?? 0;
    const { request } = client;
    const upgrade = client.kind === 'websocket';
    const headers = previewHeaders(headerPairs(request.rawHeaders), true, upgrade);
    const streamId = randomUUID();
    const length = Number(request.headers['content-length'] ?? 0);
    if (length > PREVIEW_MAX_BODY_BYTES) {
      previewError(client, 413);
      return;
    }
    const body = length > 0 || request.headers['transfer-encoding'] !== undefined;
    if (upgrade && body) {
      previewError(client, 400);
      return;
    }
    const open = PreviewOpenMessageSchema.safeParse({
      type: 'preview.open',
      streamId,
      sessionId,
      port,
      upgrade,
      body,
      path: request.url,
      method: request.method,
      headers,
    });
    if (!open.success || ['CONNECT', 'TRACE'].includes(open.data.method)) {
      previewError(client, 400);
      return;
    }

    let answered = false;
    let inputStarted = false;
    let bytes = 0;
    let checking = false;
    const output = client.kind === 'http' ? client.response : client.socket;
    const recheck = setInterval(() => {
      if (checking) {
        flow.abort('unavailable');
        return;
      }
      checking = true;
      void this.grants
        .authorize(address, cookie)
        .then((still) => {
          if (still?.connectionId !== access.connectionId) flow.abort('unavailable');
        })
        .catch(() => {
          flow.abort('unavailable');
        })
        .finally(() => {
          checking = false;
        });
    }, RECHECK_MS);
    recheck.unref();

    const flow = new PreviewFlow({
      id: streamId,
      send: (message) => link.send(message),
      write: (data, done) => {
        const chunk = Buffer.from(data, 'base64');
        bytes += chunk.length;
        if (!answered || chunk.length > PREVIEW_CHUNK_BYTES) {
          flow.abort('invalid');
          return;
        }
        if (!upgrade && bytes > PREVIEW_MAX_BODY_BYTES) {
          flow.abort('body_too_large');
          return;
        }
        output.write(chunk, done);
      },
      end: () => {
        if (!answered) {
          flow.abort('invalid');
          return;
        }
        output.end();
      },
      close: (reason) => {
        clearInterval(recheck);
        this.streams.delete(streamId);
        const remaining = (this.sessionCounts.get(sessionId) ?? 1) - 1;
        if (remaining === 0) this.sessionCounts.delete(sessionId);
        else this.sessionCounts.set(sessionId, remaining);
        if (reason !== undefined) {
          if (answered) output.destroy();
          else previewError(client, failureStatus(reason));
        }
        this.drain(sessionId);
      },
    });

    this.sessionCounts.set(sessionId, count + 1);
    this.streams.set(streamId, {
      connection: link,
      port,
      flow,
      ready: () => {
        if (inputStarted || client.kind !== 'http') {
          flow.abort('invalid');
          return;
        }
        inputStarted = true;
        flow.touch();
        void sendInput(request, flow, false);
      },
      headers: (message) => {
        if (answered) {
          flow.abort('invalid');
          return;
        }
        const length = message.headers.find(
          ([name]) => name.toLowerCase() === 'content-length',
        )?.[1];
        if (!upgrade && Number(length) > PREVIEW_MAX_BODY_BYTES) {
          flow.abort('body_too_large');
          return;
        }
        if (!sendHeaders(client, message, address, access.grant.app_origin)) {
          flow.abort('invalid');
          return;
        }
        answered = true;
        flow.touch();
        if (client.kind === 'websocket') {
          if (message.status !== 101) {
            flow.abort('closed');
            return;
          }
          if (client.head.length > 0) client.socket.unshift(client.head);
          void sendInput(client.socket, flow, true);
        }
      },
    });
    output.on('close', () => {
      flow.abort('closed');
    });
    output.on('error', () => {
      flow.abort('closed');
    });
    request.on('error', () => {
      flow.abort('closed');
    });

    if (!link.send(open.data)) {
      flow.abort('unavailable', false);
      return;
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(open.data.method)) {
      void this.audit.record({
        action: 'preview.request',
        actor: userActor(access.user),
        target: { kind: 'session', id: sessionId },
        organizationId: access.organizationId,
        origin: this.audit.origin(request),
        metadata: { port, method: open.data.method },
        outcome: 'success',
      });
    }
  }

  private receive(link: RunnerLink, message: RunnerMessage): void {
    if (message.type === 'preview.ports') {
      this.cancelWaiting(link, message.ports);
      for (const stream of this.streams.values()) {
        if (stream.connection === link && !message.ports.includes(stream.port)) {
          stream.flow.abort('unavailable');
        }
      }
      return;
    }
    if (!tunnelMessage(message) && message.type !== 'preview.ready') return;
    const stream = this.streams.get(message.streamId);
    if (stream?.connection !== link) return;
    if (message.type === 'preview.ready') stream.ready();
    else if (message.type === 'preview.headers') stream.headers(message);
    else stream.flow.receive(message);
  }
}

function tunnelMessage(message: RunnerMessage): message is PreviewSignal | PreviewHeadersMessage {
  return (
    message.type === 'preview.headers' ||
    message.type === 'preview.data' ||
    message.type === 'preview.ack' ||
    message.type === 'preview.end' ||
    message.type === 'preview.abort'
  );
}

function failureStatus(reason: PreviewAbortReason): number {
  switch (reason) {
    case 'body_too_large':
      return 413;
    case 'timeout':
      return 504;
    case 'invalid':
    case 'closed':
      return 502;
    case 'unavailable':
      return 503;
  }
}

function sendHeaders(
  client: PreviewClient,
  message: PreviewHeadersMessage,
  address: PreviewAddress,
  appOrigin: string,
): boolean {
  const { status } = message;
  const upgraded = client.kind === 'websocket' && status === 101;
  const headers = previewHeaders(message.headers, false, upgraded);
  if (upgraded) {
    const accept = headers.filter(([name]) => name === 'sec-websocket-accept');
    const key = client.request.headers['sec-websocket-key'];
    const expected = createHash('sha1')
      .update(`${String(key)}${WEBSOCKET_GUID}`)
      .digest('base64');
    if (accept.length !== 1 || accept[0]?.[1] !== expected) return false;
    client.socket.write(
      `HTTP/1.1 101 Switching Protocols\r\n${headers.map(([key, value]) => `${key}: ${value}\r\n`).join('')}\r\n`,
    );
    return true;
  }
  if (client.kind === 'websocket') {
    previewError(client, status >= 400 ? status : 502);
    return true;
  }
  if (status === 101) return false;
  for (const header of headers) {
    if (header[0] !== 'location') continue;
    const url = URL.parse(header[1]);
    if (
      url?.protocol === 'http:' &&
      ['127.0.0.1', 'localhost'].includes(url.hostname) &&
      Number(url.port || 80) === address.port
    ) {
      header[1] = `${address.origin}${url.pathname}${url.search}${url.hash}`;
    }
  }
  headers.push(
    ['cache-control', 'no-store'],
    ['referrer-policy', 'no-referrer'],
    ['origin-agent-cluster', '?1'],
    ['content-security-policy', `frame-ancestors ${appOrigin}`],
  );
  client.response.writeHead(status, headers.flat());
  return true;
}

async function sendInput(source: Readable, flow: PreviewFlow, upgraded: boolean): Promise<void> {
  let total = 0;
  try {
    for await (const chunk of source.iterator({
      destroyOnReturn: false,
    }) as AsyncIterable<Buffer>) {
      total += chunk.length;
      if (!upgraded && total > PREVIEW_MAX_BODY_BYTES) {
        flow.abort('body_too_large');
        return;
      }
      for (let offset = 0; offset < chunk.length; offset += PREVIEW_CHUNK_BYTES) {
        const data = chunk.subarray(offset, offset + PREVIEW_CHUNK_BYTES).toString('base64');
        if (!(await flow.sendData(data))) return;
      }
    }
    flow.finish();
  } catch {
    flow.abort('closed');
  }
}
