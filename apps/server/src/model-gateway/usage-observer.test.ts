import { describe, expect, it } from 'vitest';
import { MAX_USAGE_TEXT_BYTES, UsageObserver } from './usage-observer.js';

const event = (type: string, data: object): string =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

const ANTHROPIC_STREAM =
  event('message_start', {
    message: {
      model: 'claude-test',
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 2,
        cache_read_input_tokens: 300,
        output_tokens: 1,
      },
    },
  }) +
  event('ping', {}) +
  event('content_block_delta', {
    index: 0,
    delta: { type: 'text_delta', text: 'ünïcödé "message_delta"' },
  }) +
  event('message_delta', { delta: { stop_reason: null }, usage: { output_tokens: 7 } }) +
  event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 25 } }) +
  event('message_stop', {});

const OPENAI_STREAM =
  event('response.created', { response: { model: 'gpt-test', status: 'in_progress' } }) +
  event('response.output_text.delta', { delta: 'hi' }) +
  event('response.completed', {
    response: {
      model: 'gpt-test',
      usage: {
        input_tokens: 900,
        input_tokens_details: { cached_tokens: 800 },
        output_tokens: 70,
        output_tokens_details: { reasoning_tokens: 50 },
      },
    },
  });

/** Feeds text to an observer in pieces of `size` bytes, splitting characters and lines. */
function feed(observer: UsageObserver, text: string, size: number): void {
  const bytes = Buffer.from(text, 'utf8');
  for (let at = 0; at < bytes.length; at += size) observer.push(bytes.subarray(at, at + size));
}

describe('UsageObserver', () => {
  it('reads an Anthropic stream, the last message_delta winning, whatever the chunk size', () => {
    for (const size of [1, 3, 7, 64, 100_000]) {
      const observer = new UsageObserver(
        'anthropic',
        'messages',
        'text/event-stream; charset=utf-8',
      );
      feed(observer, ANTHROPIC_STREAM, size);
      expect(observer.finish()).toEqual({
        model: 'claude-test',
        inputTokens: 10,
        outputTokens: 25,
        cacheReadInputTokens: 300,
        cacheCreationInputTokens: 2,
      });
    }
  });

  it('reads CRLF lines and multi-line data', () => {
    const observer = new UsageObserver('anthropic', 'messages', 'text/event-stream');
    const data = JSON.stringify({
      type: 'message_start',
      message: { model: 'm', usage: { input_tokens: 4 } },
    });
    const cut = data.indexOf(',') + 1;
    feed(
      observer,
      `event: message_start\r\ndata: ${data.slice(0, cut)}\r\ndata:${data.slice(cut)}\r\n\r\n`,
      5,
    );
    // Two data lines join with a newline, which JSON allows between tokens.
    expect(observer.finish()).toMatchObject({ model: 'm', inputTokens: 4 });
  });

  it('reads OpenAI Chat Completions token usage from the final SSE chunk', () => {
    const observer = new UsageObserver('openai', 'chat_completions', 'text/event-stream');
    feed(
      observer,
      'data: {"model":"gpt-test","usage":null}\n\ndata: {"usage":{"prompt_tokens":12,"completion_tokens":9,"prompt_tokens_details":{"cached_tokens":3}}}\n\ndata: [DONE]\n\n',
      17,
    );
    expect(observer.finish()).toMatchObject({
      model: 'gpt-test',
      inputTokens: 12,
      outputTokens: 9,
      cacheReadInputTokens: 3,
    });
  });

  it('reads an OpenAI Responses stream and answers that do not stream', () => {
    const streamed = new UsageObserver('openai', 'responses', 'text/event-stream');
    feed(streamed, OPENAI_STREAM, 11);
    expect(streamed.finish()).toEqual({
      model: 'gpt-test',
      inputTokens: 900,
      outputTokens: 70,
      cacheReadInputTokens: 800,
      cacheCreationInputTokens: null,
    });

    const whole = new UsageObserver('anthropic', 'messages', 'application/json');
    feed(
      whole,
      JSON.stringify({ model: 'claude-json', usage: { input_tokens: 3, output_tokens: 4 } }),
      2,
    );
    expect(whole.finish()).toEqual({
      model: 'claude-json',
      inputTokens: 3,
      outputTokens: 4,
      cacheReadInputTokens: null,
      cacheCreationInputTokens: null,
    });
  });

  it('reads nothing for token counting, errors, other types and broken values', () => {
    const counting = new UsageObserver('anthropic', 'count_tokens', 'application/json');
    feed(counting, JSON.stringify({ input_tokens: 77 }), 4);
    expect(counting.finish()).toMatchObject({ inputTokens: null, model: null });

    const error = new UsageObserver('anthropic', 'messages', 'application/json');
    feed(error, '{"type":"error","error":{"type":"overloaded_error"}}', 8);
    expect(error.finish()).toMatchObject({ inputTokens: null, outputTokens: null });

    const html = new UsageObserver('openai', 'responses', 'text/html');
    feed(html, '<html>usage</html>', 4);
    expect(html.finish().model).toBeNull();

    const broken = new UsageObserver('anthropic', 'messages', 'text/event-stream');
    feed(
      broken,
      event('message_start', {
        message: { model: 'm', usage: { input_tokens: -1, output_tokens: 1.5 } },
      }) + 'data: {not json "message_delta"\n\n',
      9,
    );
    expect(broken.finish()).toMatchObject({ model: 'm', inputTokens: null, outputTokens: null });
  });

  it('gives up on an event or body over the limit, and reads the next event', () => {
    const observer = new UsageObserver('anthropic', 'messages', 'text/event-stream');
    const huge = `data: {"type":"message_start","pad":"${'x'.repeat(MAX_USAGE_TEXT_BYTES)}"}\n\n`;
    feed(observer, huge, 1024 * 1024);
    feed(observer, event('message_delta', { usage: { output_tokens: 5 } }), 1000);
    expect(observer.finish()).toMatchObject({ outputTokens: 5, inputTokens: null });

    const body = new UsageObserver('openai', 'responses', 'application/json');
    feed(
      body,
      `{"model":"m","pad":"${'x'.repeat(MAX_USAGE_TEXT_BYTES)}","usage":{"input_tokens":1}}`,
      1024 * 1024,
    );
    expect(body.finish()).toMatchObject({ model: null, inputTokens: null });
  });
});
