import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import {
  createServer as createH2Server,
  type Http2Server,
  type Http2ServerRequest,
  type ServerHttp2Session,
} from 'node:http2';
import type { AddressInfo } from 'node:net';
import { crc32 } from 'node:zlib';
import { anthropicStream, openAiStream, type UpstreamRequest } from './fake-model-api.js';

/** Temporary credentials returned by the fake STS service. */
export const roleCredentials = {
  accessKeyId: 'test-assumed-role-id',
  secretAccessKey: 'test-assumed-role-signing-value',
  sessionToken: 'test-assumed-role-session-value',
};

/** Methods this test needs from either HTTP response implementation. */
interface FakeResponse {
  writableFinished: boolean;
  on(event: 'close', listener: () => void): unknown;
  once(event: 'close', listener: () => void): unknown;
  writeHead(status: number, headers: Record<string, string>): unknown;
  write(chunk: Buffer): boolean;
  end(chunk?: string | Buffer): unknown;
  destroy(): unknown;
}

/** Wire-level local fakes for Anthropic, Bedrock runtime, STS, Vertex and Azure OpenAI. */
export class FakeRegionalModelApi {
  readonly requests: UpstreamRequest[] = [];
  private releaseStream: (() => void) | undefined;
  private readonly h2Sessions = new Set<ServerHttp2Session>();

  private constructor(
    private readonly server: Server,
    private readonly h2: Http2Server,
    readonly url: string,
    readonly bedrockUrl: string,
  ) {}

  /**
   * Opens the fake on loopback.
   * @returns The running API. Close it once finished.
   */
  static async start(): Promise<FakeRegionalModelApi> {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    const h2 = createH2Server();
    h2.listen(0, '127.0.0.1');
    await Promise.all([once(server, 'listening'), once(h2, 'listening')]);
    const endpoint = (listener: Server | Http2Server): string =>
      `http://127.0.0.1:${(listener.address() as AddressInfo).port.toString()}`;
    const fake = new FakeRegionalModelApi(server, h2, endpoint(server), endpoint(h2));
    h2.on('session', (session) => {
      fake.h2Sessions.add(session);
      session.once('close', () => fake.h2Sessions.delete(session));
    });
    const handleRequest = (req: IncomingMessage | Http2ServerRequest, res: FakeResponse): void => {
      const record: UpstreamRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.alloc(0),
        closedEarly: false,
      };
      fake.requests.push(record);
      res.on('close', () => {
        record.closedEarly = !res.writableFinished;
      });
      const handle = async (): Promise<void> => {
        const chunks: Buffer[] = [];
        for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
        record.body = Buffer.concat(chunks);
        const path = new URL(record.url, fake.url).pathname;
        if (path === '/') {
          res.writeHead(200, { 'content-type': 'text/xml' });
          res.end(`<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult>
            <Credentials><AccessKeyId>${roleCredentials.accessKeyId}</AccessKeyId>
            <SecretAccessKey>${roleCredentials.secretAccessKey}</SecretAccessKey>
            <SessionToken>${roleCredentials.sessionToken}</SessionToken>
            <Expiration>2035-01-01T00:00:00Z</Expiration></Credentials>
            </AssumeRoleResult></AssumeRoleResponse>`);
          return;
        }
        if (path.endsWith('/invoke-with-response-stream')) {
          res.writeHead(200, {
            'content-type': 'application/vnd.amazon.eventstream',
            'x-amzn-bedrock-content-type': 'application/json',
          });
          const stream = anthropicStream('bedrock');
          res.write(awsFrames(stream.head));
          await new Promise<void>((resolve) => {
            fake.releaseStream = resolve;
            res.once('close', resolve);
          });
          res.end(awsFrames(stream.tail));
          return;
        }
        if (path.endsWith('/count-tokens') || path.endsWith('count-tokens:rawPredict')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify(
              path.endsWith('/count-tokens') ? { inputTokens: 77 } : { input_tokens: 77 },
            ),
          );
          return;
        }
        if (path.endsWith('/invoke')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({ model: 'bedrock', usage: { input_tokens: 11, output_tokens: 22 } }),
          );
          return;
        }
        if (path.startsWith('/redirect')) {
          res.writeHead(307, { location: 'https://outside.example.com/v1/messages' });
          res.end();
          return;
        }
        const body = JSON.parse(record.body.toString()) as { model?: string; stream?: boolean };
        const stream =
          path === '/openai/v1/responses'
            ? openAiStream(body.model ?? 'missing')
            : anthropicStream(body.model ?? 'vertex');
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(stream.head + stream.tail);
      };
      void handle().catch(() => {
        res.destroy();
      });
    };
    server.on('request', handleRequest);
    h2.on('request', handleRequest);
    return fake;
  }

  /** Releases the remainder of the Bedrock stream. */
  release(): void {
    this.releaseStream?.();
    this.releaseStream = undefined;
  }

  /** Stops the loopback server and any held stream. */
  async close(): Promise<void> {
    this.release();
    this.server.closeAllConnections();
    for (const session of this.h2Sessions) session.destroy();
    const closed = Promise.all([once(this.server, 'close'), once(this.h2, 'close')]);
    this.server.close();
    this.h2.close();
    await closed;
  }
}

/** Encodes independent AWS event-stream frames with prelude and message CRCs. */
function awsFrames(sse: string): Buffer {
  const headers = Buffer.concat(
    Object.entries({
      ':message-type': 'event',
      ':event-type': 'chunk',
      ':content-type': 'application/json',
    }).map(([name, value]) => {
      const prefix = Buffer.alloc(4);
      prefix.writeUInt8(Buffer.byteLength(name), 0);
      prefix.writeUInt8(7, 1); // String header type.
      prefix.writeUInt16BE(Buffer.byteLength(value), 2);
      return Buffer.concat([
        prefix.subarray(0, 1),
        Buffer.from(name),
        prefix.subarray(1),
        Buffer.from(value),
      ]);
    }),
  );
  return Buffer.concat(
    sse
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => {
        const payload = Buffer.from(
          JSON.stringify({ bytes: Buffer.from(line.slice(6)).toString('base64') }),
        );
        const frame = Buffer.alloc(16 + headers.length + payload.length);
        frame.writeUInt32BE(frame.length, 0);
        frame.writeUInt32BE(headers.length, 4);
        frame.writeUInt32BE(crc32(frame.subarray(0, 8)), 8);
        headers.copy(frame, 12);
        payload.copy(frame, 12 + headers.length);
        frame.writeUInt32BE(crc32(frame.subarray(0, -4)), frame.length - 4);
        return frame;
      }),
  );
}
