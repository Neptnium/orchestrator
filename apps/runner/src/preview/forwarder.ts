import { request, type ClientRequest, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { Readable } from 'node:stream';
import {
  PREVIEW_CHUNK_BYTES,
  PREVIEW_MAX_BODY_BYTES,
  PREVIEW_MAX_STREAMS,
  PreviewFlow,
  PreviewHeadersMessageSchema,
  PreviewOpenMessageSchema,
  type PreviewHeadersMessage,
  type PreviewOpenMessage,
  type PreviewSignal,
  type RunnerMessage,
} from '@app/protocol';

type Send = (
  message:
    PreviewSignal | PreviewHeadersMessage | Extract<RunnerMessage, { type: 'preview.ready' }>,
) => boolean;
const MAX_SANDBOX_STREAMS = 2 * PREVIEW_MAX_STREAMS;
const TARGET = '127.0.0.1';

interface Stream {
  sessionId: string;
  port: number;
  flow: PreviewFlow;
}

/** Forwards authenticated tunnel requests to advertised localhost listeners. */
export class PreviewForwarder {
  private readonly streams = new Map<string, Stream>();

  /** Creates a forwarder for the current runner.
   * @param allows - Rechecks whether a port was advertised and is still present.
   * @param attached - Rechecks whether this runner still serves a session.
   * @param send - Writes to the welcomed connection.
   */
  constructor(
    private readonly allows: (port: number) => Promise<boolean>,
    private readonly attached: (sessionId: string) => boolean,
    private readonly send: Send,
  ) {}

  /** Closes the connection's streams; no bytes can carry over to a reconnect. */
  close(): void {
    for (const { flow } of this.streams.values()) flow.abort('unavailable', false);
  }

  /** Ends streams to ports that are no longer advertised.
   * @param ports - The latest port snapshot.
   */
  updatePorts(ports: readonly number[]): void {
    for (const { flow, port } of this.streams.values()) {
      if (!ports.includes(port)) flow.abort('unavailable');
    }
  }

  /** Ends a detached session's streams.
   * @param sessionId - Session that no longer runs here.
   */
  closeSession(sessionId: string): void {
    for (const stream of this.streams.values()) {
      if (stream.sessionId === sessionId) stream.flow.abort('unavailable');
    }
  }

  /** Dispatches a validated server request or signal.
   * @param message - Tunnel message.
   */
  receive(message: PreviewOpenMessage | PreviewSignal): void {
    if (message.type !== 'preview.open') {
      this.streams.get(message.streamId)?.flow.receive(message);
      return;
    }
    const { streamId, sessionId, port } = message;
    if (this.streams.has(streamId)) return;
    const sessionStreams = [...this.streams.values()].filter(
      (stream) => stream.sessionId === sessionId,
    );
    if (
      !this.attached(sessionId) ||
      this.streams.size >= MAX_SANDBOX_STREAMS ||
      sessionStreams.length >= PREVIEW_MAX_STREAMS
    ) {
      this.send({ type: 'preview.abort', streamId, reason: 'unavailable' });
      return;
    }

    let upstreamRequest: ClientRequest | undefined;
    let upstreamSocket: Socket | undefined;
    let upstreamResponse: IncomingMessage | undefined;
    let bodyBytes = 0;
    const flow = new PreviewFlow({
      id: streamId,
      send: this.send,
      write: (data, done) => {
        const bytes = Buffer.from(data, 'base64');
        const sink = message.upgrade ? upstreamSocket : upstreamRequest;
        bodyBytes += bytes.length;
        if (sink === undefined || bytes.length > PREVIEW_CHUNK_BYTES) {
          flow.abort('invalid');
          return;
        }
        if (!message.upgrade && bodyBytes > PREVIEW_MAX_BODY_BYTES) {
          flow.abort('body_too_large');
          return;
        }
        sink.write(bytes, done);
      },
      end: () => {
        const sink = message.upgrade ? upstreamSocket : upstreamRequest;
        if (sink !== undefined && !sink.writableEnded) sink.end();
      },
      close: (reason) => {
        this.streams.delete(streamId);
        if (reason !== undefined || message.upgrade) {
          upstreamResponse?.destroy();
          upstreamRequest?.destroy();
          if (reason === undefined) upstreamSocket?.destroySoon();
          else upstreamSocket?.destroy();
        }
      },
    });
    this.streams.set(streamId, { sessionId, port, flow });
    void this.allows(port)
      .then((allowed) => {
        if (this.streams.get(streamId)?.flow !== flow) return;
        if (!allowed || !this.attached(sessionId)) {
          flow.abort('unavailable');
          return;
        }
        if (
          !PreviewOpenMessageSchema.safeParse(message).success ||
          message.method === 'CONNECT' ||
          message.method === 'TRACE' ||
          (message.upgrade && message.method !== 'GET')
        ) {
          flow.abort('invalid');
          return;
        }

        const headers = message.headers.filter(([name]) => name.toLowerCase() !== 'host');
        if (message.body && !headers.some(([name]) => name.toLowerCase() === 'content-length')) {
          headers.push(['transfer-encoding', 'chunked']);
        }
        headers.push(['host', `${TARGET}:${port}`]);
        upstreamRequest = request({
          hostname: TARGET,
          port,
          path: message.path,
          method: message.method,
          headers: headers.flat(),
          agent: false,
        });
        upstreamRequest.on('error', () => {
          flow.abort('unavailable');
        });
        upstreamRequest.on('response', (response) => {
          upstreamResponse = response;
          response.on('error', () => {
            flow.abort('unavailable');
          });
          if (!this.headers(streamId, response.statusCode ?? 502, response.rawHeaders, flow))
            return;
          if (message.upgrade) {
            // A failed WebSocket handshake has no tunneled response body.
            response.destroy();
            flow.receive({ type: 'preview.end', streamId });
            flow.finish();
            return;
          }
          void sendResponse(response, flow, false);
        });
        upstreamRequest.on('upgrade', (response, socket, head) => {
          upstreamSocket = socket;
          socket.on('error', () => {
            flow.abort('unavailable');
          });
          socket.on('close', () => {
            flow.abort('closed');
          });
          if (!message.upgrade || response.headers.upgrade?.toLowerCase() !== 'websocket') {
            flow.abort('invalid');
            return;
          }
          if (!this.headers(streamId, 101, response.rawHeaders, flow)) return;
          if (head.length > 0) socket.unshift(head);
          void sendResponse(socket, flow, true);
        });
        if (!message.body) upstreamRequest.end();
        else upstreamRequest.flushHeaders();
        if (!message.upgrade && !this.send({ type: 'preview.ready', streamId })) {
          flow.abort('unavailable', false);
        }
      })
      .catch(() => {
        flow.abort('unavailable');
      });
  }

  private headers(id: string, status: number, raw: string[], flow: PreviewFlow): boolean {
    const headers: [string, string][] = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const name = raw[i];
      const value = raw[i + 1];
      if (name !== undefined && value !== undefined) headers.push([name.toLowerCase(), value]);
    }
    const message = PreviewHeadersMessageSchema.safeParse({
      type: 'preview.headers',
      streamId: id,
      status,
      headers,
    });
    if (!message.success || !this.send(message.data)) {
      flow.abort(message.success ? 'unavailable' : 'invalid');
      return false;
    }
    flow.touch();
    return true;
  }
}

async function sendResponse(source: Readable, flow: PreviewFlow, upgraded: boolean): Promise<void> {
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
    flow.abort('unavailable');
  }
}
