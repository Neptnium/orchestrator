import type { ModelGatewayApi, ModelGatewayOperation } from '@app/protocol';
import type { ModelRequestTokens } from '../usage/usage-model-requests.js';

/** What the gateway read of a response: the model and the tokens the vendor reported. */
export interface UsageReading extends ModelRequestTokens {
  /** Model the vendor answered with, or null when it said none. */
  model: string | null;
}

/**
 * Largest text the observer holds to read usage from: one SSE event, or a
 * whole JSON body. OpenAI's final event repeats the whole response, so it
 * can be large; past this, the usage of that response is not read (the
 * bytes are still relayed).
 */
export const MAX_USAGE_TEXT_BYTES = 8 * 1024 * 1024;

/** SSE events (`type` of their JSON data) that carry usage, per API. */
const USAGE_EVENTS: Readonly<Record<ModelGatewayApi, readonly string[]>> = {
  anthropic: ['message_start', 'message_delta'],
  openai: ['response.completed', 'response.incomplete', 'response.failed'],
};

/**
 * Reads the usage of a response while the gateway relays it, without
 * changing or holding back a byte.
 *
 * @remarks
 * - Anthropic Messages, streamed: `message_start` gives the model and the
 *   tokens in (and the first count out); each `message_delta` gives the
 *   cumulative counts so far, the last one wins. Not streamed: the body's
 *   `model` and `usage`.
 * - OpenAI Responses, streamed: the final `response.completed` (or
 *   `response.incomplete`, `response.failed`) event's `response.model` and
 *   `response.usage`. Not streamed: the body's `model` and `usage`.
 * - `count_tokens` uses no tokens: nothing is read.
 *
 * Only events that carry usage are parsed. A count that is not a
 * non-negative safe integer is recorded as not reported.
 */
export class UsageObserver {
  private readonly decoder = new TextDecoder();
  private readonly mode: 'sse' | 'json' | 'none';
  private reading: UsageReading = {
    model: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadInputTokens: null,
    cacheCreationInputTokens: null,
  };
  /** Text after the last complete line (SSE), or the whole body (JSON). */
  private pending = '';
  /** `data:` lines of the SSE event being read. */
  private data: string[] = [];
  private dataBytes = 0;
  /** Set when the text to hold grew past {@link MAX_USAGE_TEXT_BYTES}. */
  private overflow = false;

  /**
   * Creates an observer for one response.
   *
   * @param api - The vendor API.
   * @param operation - The route's operation.
   * @param contentType - The response's `Content-Type`, if any.
   */
  constructor(
    private readonly api: ModelGatewayApi,
    private readonly operation: ModelGatewayOperation,
    contentType: string | undefined,
  ) {
    const type = (contentType ?? '').toLowerCase();
    this.mode =
      operation === 'count_tokens'
        ? 'none'
        : type.startsWith('text/event-stream')
          ? 'sse'
          : type.startsWith('application/json')
            ? 'json'
            : 'none';
  }

  /**
   * Reads the next bytes of the response.
   *
   * @param chunk - Bytes as relayed.
   */
  push(chunk: Uint8Array): void {
    if (this.mode === 'none') return;
    const text = this.decoder.decode(chunk, { stream: true });
    if (this.mode === 'json') {
      if (this.overflow) return;
      if (this.pending.length + text.length > MAX_USAGE_TEXT_BYTES) {
        this.overflow = true;
        this.pending = '';
        return;
      }
      this.pending += text;
      return;
    }
    this.pending += text;
    let newline = this.pending.indexOf('\n');
    while (newline !== -1) {
      const line = this.pending.slice(0, newline).replace(/\r$/, '');
      this.pending = this.pending.slice(newline + 1);
      this.line(line);
      newline = this.pending.indexOf('\n');
    }
    // A line without an end so far: never hold more than the limit.
    if (this.pending.length > MAX_USAGE_TEXT_BYTES) {
      this.pending = '';
      this.skipEvent();
    }
  }

  /**
   * Ends the response and returns what was read.
   *
   * @returns The model and tokens; nulls for what the vendor did not report.
   */
  finish(): UsageReading {
    if (this.mode === 'json') {
      this.pending += this.decoder.decode();
      if (!this.overflow) this.readBody(parseJson(this.pending));
      this.pending = '';
    } else if (this.mode === 'sse') {
      this.pending += this.decoder.decode();
      if (this.pending !== '') this.line(this.pending.replace(/\r$/, ''));
      this.line('');
      this.pending = '';
    }
    return { ...this.reading };
  }

  /**
   * Reads one SSE line.
   *
   * @param line - The line, without its end.
   */
  private line(line: string): void {
    if (line === '') {
      if (!this.overflow && this.data.length > 0) this.event(this.data.join('\n'));
      this.data = [];
      this.dataBytes = 0;
      this.overflow = false;
      return;
    }
    if (this.overflow || !line.startsWith('data:')) return;
    const value = line.slice(line.startsWith('data: ') ? 6 : 5);
    this.dataBytes += value.length;
    if (this.dataBytes > MAX_USAGE_TEXT_BYTES) {
      this.skipEvent();
      return;
    }
    this.data.push(value);
  }

  /** Drops the event being read: its usage is not read. */
  private skipEvent(): void {
    this.data = [];
    this.dataBytes = 0;
    this.overflow = true;
  }

  /**
   * Reads one SSE event's data.
   *
   * @param data - The joined `data:` lines.
   */
  private event(data: string): void {
    if (this.operation === 'chat_completions') {
      if (data.includes('"usage"') || this.reading.model === null) this.readBody(parseJson(data));
      return;
    }
    // Most events are text deltas: parse only those that can carry usage.
    if (!USAGE_EVENTS[this.api].some((type) => data.includes(`"${type}"`))) return;
    const value = parseJson(data);
    if (!isObject(value) || typeof value.type !== 'string') return;
    if (this.api === 'anthropic') {
      if (value.type === 'message_start' && isObject(value.message)) {
        this.readBody(value.message);
      } else if (value.type === 'message_delta') {
        this.readUsage(value.usage);
      }
      return;
    }
    if (USAGE_EVENTS.openai.includes(value.type) && isObject(value.response)) {
      this.readBody(value.response);
    }
  }

  /**
   * Reads a message or response object: its model and usage.
   *
   * @param body - The parsed object.
   */
  private readBody(body: unknown): void {
    if (!isObject(body)) return;
    if (typeof body.model === 'string' && body.model !== '') this.reading.model = body.model;
    this.readUsage(body.usage);
  }

  /**
   * Reads a usage object, keeping earlier counts it does not repeat.
   *
   * @param usage - The vendor's `usage`.
   */
  private readUsage(usage: unknown): void {
    if (!isObject(usage)) return;
    const next = { ...this.reading };
    const set = (field: keyof ModelRequestTokens, value: unknown): void => {
      if (value === undefined) return;
      next[field] = count(value);
    };
    if (this.operation === 'chat_completions') {
      set('inputTokens', usage.prompt_tokens);
      set('outputTokens', usage.completion_tokens);
      if (isObject(usage.prompt_tokens_details)) {
        set('cacheReadInputTokens', usage.prompt_tokens_details.cached_tokens);
      }
    } else {
      set('inputTokens', usage.input_tokens);
      set('outputTokens', usage.output_tokens);
    }
    if (this.api === 'anthropic') {
      set('cacheReadInputTokens', usage.cache_read_input_tokens);
      set('cacheCreationInputTokens', usage.cache_creation_input_tokens);
    } else if (isObject(usage.input_tokens_details)) {
      set('cacheReadInputTokens', usage.input_tokens_details.cached_tokens);
    }
    this.reading = next;
  }
}

/**
 * Reads a token count.
 *
 * @param value - The vendor's value.
 * @returns The count, or null when it is not a non-negative safe integer.
 */
function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Parses JSON text.
 *
 * @param text - The text.
 * @returns The value, or undefined when it is not JSON.
 */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Tells whether a value is a JSON object.
 *
 * @param value - The value.
 * @returns True for a non-null, non-array object.
 */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
