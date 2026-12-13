// A fake of the Anthropic Messages API and the OpenAI Responses API, for the
// model gateway's tests: no test ever calls a real vendor. It checks the API
// key the gateway adds, records what it received, and answers by the `model`
// of the request:
// - `hold`: streams its first events, then waits for `release()`;
// - `hang`: streams its first events and never ends (until the caller goes);
// - `overloaded`: a 529 error, with `retry-after`;
// - `drop`: closes the connection without answering;
// - anything else: a whole answer, streamed when the request says `stream`.
import { once } from 'node:events';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

/** What the fake received. */
export interface UpstreamRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
  /** Set when the gateway closed the request before the answer ended. */
  closedEarly: boolean;
}

/** The Anthropic stream of a `messages` request, as the fake sends it. */
export function anthropicStream(model: string): { head: string; tail: string } {
  const event = (type: string, data: object): string =>
    `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  return {
    head:
      event('message_start', {
        type: 'message_start',
        message: {
          id: 'msg_test',
          type: 'message',
          role: 'assistant',
          model: `claude-test-${model}`,
          content: [],
          stop_reason: null,
          usage: {
            input_tokens: 120,
            cache_creation_input_tokens: 30,
            cache_read_input_tokens: 400,
            output_tokens: 1,
          },
        },
      }) + event('ping', { type: 'ping' }),
    tail:
      event('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }) +
      event('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Héllo, wörld' },
      }) +
      event('content_block_stop', { type: 'content_block_stop', index: 0 }) +
      event('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 42 },
      }) +
      event('message_stop', { type: 'message_stop' }),
  };
}

/** The OpenAI stream of a `responses` request, as the fake sends it. */
export function openAiStream(model: string): { head: string; tail: string } {
  const event = (type: string, data: object): string =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const response = { id: 'resp_test', model: `gpt-test-${model}` };
  return {
    head: event('response.created', { response: { ...response, status: 'in_progress' } }),
    tail:
      event('response.output_text.delta', { delta: 'Hi' }) +
      event('response.completed', {
        response: {
          ...response,
          status: 'completed',
          usage: {
            input_tokens: 900,
            input_tokens_details: { cached_tokens: 800 },
            output_tokens: 70,
            output_tokens_details: { reasoning_tokens: 50 },
            total_tokens: 970,
          },
        },
      }),
  };
}

/** The fake vendor APIs, on one loopback port. */
export class FakeModelApi {
  readonly requests: UpstreamRequest[] = [];
  private readonly held: (() => void)[] = [];

  private constructor(
    private readonly server: Server,
    readonly url: string,
    private readonly keys: { anthropic: string; openai: string },
  ) {}

  /**
   * Starts the fake.
   *
   * @param keys - The API key each vendor accepts.
   * @returns The running fake.
   */
  static async start(keys: { anthropic: string; openai: string }): Promise<FakeModelApi> {
    let fake: FakeModelApi | null = null;
    const server = createServer((req, res) => {
      // The gateway aborting a request breaks its body: not an error of the test.
      fake?.handle(req, res).catch(() => {
        res.destroy();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    fake = new FakeModelApi(server, `http://127.0.0.1:${port.toString()}`, keys);
    return fake;
  }

  /** Lets every held stream finish. */
  release(): void {
    for (const release of this.held.splice(0)) release();
  }

  /** Stops the fake. */
  async close(): Promise<void> {
    this.release();
    this.server.closeAllConnections();
    this.server.close();
    await once(this.server, 'close');
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Recorded as soon as the headers arrive; the body when it is complete.
    const record: UpstreamRequest = {
      method: req.method ?? '',
      url: req.url ?? '',
      headers: req.headers,
      body: Buffer.alloc(0),
      closedEarly: false,
    };
    this.requests.push(record);
    res.on('close', () => {
      if (!res.writableFinished) record.closedEarly = true;
    });
    const chunks: Buffer[] = [];
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
    record.body = Buffer.concat(chunks);
    const path = (req.url ?? '').split('?')[0];
    const anthropic = path?.startsWith('/v1/messages') === true;
    if (
      anthropic
        ? req.headers['x-api-key'] !== this.keys.anthropic ||
          req.headers.authorization !== undefined
        : req.headers.authorization !== `Bearer ${this.keys.openai}`
    ) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'bad key' } }));
      return;
    }
    const body = JSON.parse(record.body.toString('utf8') || '{}') as {
      model?: string;
      stream?: boolean;
    };
    const model = body.model ?? 'default';
    if (path === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chat_test',
          model,
          usage: { prompt_tokens: 9, completion_tokens: 2 },
        }),
      );
      return;
    }
    if (path === '/v1/messages/count_tokens') {
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_count' });
      res.end(JSON.stringify({ input_tokens: 77 }));
      return;
    }
    if (model === 'drop') {
      res.socket?.destroy();
      return;
    }
    if (model === 'overloaded') {
      res.writeHead(529, {
        'content-type': 'application/json',
        'retry-after': '3',
        'x-should-retry': 'true',
      });
      res.end(
        JSON.stringify({
          type: 'error',
          error: { type: 'overloaded_error', message: 'Overloaded' },
        }),
      );
      return;
    }
    const stream = anthropic ? anthropicStream(model) : openAiStream(model);
    if (body.stream !== true) {
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_json' });
      res.end(
        JSON.stringify(
          anthropic
            ? {
                id: 'msg_json',
                model: `claude-test-${model}`,
                usage: { input_tokens: 11, output_tokens: 22, cache_read_input_tokens: 0 },
              }
            : {
                id: 'resp_json',
                model: `gpt-test-${model}`,
                usage: {
                  input_tokens: 5,
                  output_tokens: 6,
                  input_tokens_details: { cached_tokens: 0 },
                },
              },
        ),
      );
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'request-id': 'req_stream',
      'anthropic-ratelimit-unified-status': 'allowed',
      'set-cookie': 'vendor=1; Path=/',
    });
    res.write(stream.head);
    if (model === 'hang') return;
    if (model === 'hold') {
      await new Promise<void>((resolve) => {
        this.held.push(resolve);
      });
    }
    if (!res.destroyed) res.end(stream.tail);
  }
}
