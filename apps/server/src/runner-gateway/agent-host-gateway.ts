import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { HostedHostFrameSchema, MAX_PROMPT_LENGTH } from '@app/protocol';
import { WebSocketServer } from 'ws';
import { bearerToken } from '../sandboxes/runner-tokens.js';
import type { AgentHostMailbox } from './agent-host-mailbox.js';

const digest = (token: string) => createHash('sha256').update(token).digest();

/** Authenticated outbound sockets opened by the deployment's agent hosts. */
export class AgentHostGateway {
  private readonly sockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_PROMPT_LENGTH * 4 + 1024,
  });
  private readonly token: Buffer | null;

  constructor(
    token: string | null,
    private readonly mailbox: AgentHostMailbox,
    private readonly claude: boolean,
  ) {
    this.token = token === null ? null : digest(token);
  }

  /**
   * Handles an upgrade on the reserved agent host path.
   *
   * @param request - Incoming upgrade request.
   * @param socket - The raw socket with the gateway's error listener installed.
   * @param head - Bytes already read from the upgraded stream.
   * @param secure - Whether the listener meets the configured TLS policy.
   * @param tls - Whether this is the TLS listener, required for credential delivery.
   * @param onUpgrade - Releases the raw socket listener after WebSocket takes over.
   */
  upgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    secure: boolean,
    tls: boolean,
    onUpgrade: () => void,
  ): void {
    const candidate = bearerToken(request.headers.authorization);
    if (!secure || this.token === null || !timingSafeEqual(this.token, digest(candidate))) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    if (this.sockets.clients.size >= 32) {
      socket.end(
        'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      );
      return;
    }
    this.sockets.handleUpgrade(request, socket, head, (ws) => {
      onUpgrade();
      const hostId = randomUUID();
      const peer = this.claude && tls ? request.socket.remoteAddress : undefined;
      let handling = false;
      ws.on('error', () => {
        ws.terminate();
      });
      ws.on('message', (raw, binary) => {
        if (binary || handling || !Buffer.isBuffer(raw)) {
          ws.close(1008, 'Invalid host frame');
          return;
        }
        let data: unknown;
        try {
          data = JSON.parse(raw.toString('utf8'));
        } catch {
          ws.close(1008, 'Invalid host frame');
          return;
        }
        const frame = HostedHostFrameSchema.safeParse(data);
        if (!frame.success) {
          ws.close(1008, 'Invalid host frame');
          return;
        }
        handling = true;
        void this.mailbox.host(hostId, frame.data.request, peer).then(
          (reply) => {
            handling = false;
            if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(reply));
          },
          () => {
            ws.close(1011, 'Host exchange failed');
          },
        );
      });
    });
  }

  /** Keeps idle supervisors' socket watchdogs alive. */
  ping(): void {
    for (const socket of this.sockets.clients) {
      if (socket.readyState === socket.OPEN) socket.ping();
    }
  }

  /** Closes host sockets when the gateway exits. */
  close(): void {
    for (const socket of this.sockets.clients) socket.terminate();
    this.sockets.close();
  }
}
