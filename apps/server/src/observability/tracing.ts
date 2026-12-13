import {
  type Attributes,
  context,
  type Span,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  trace,
} from '@opentelemetry/api';
import type { LogEvent } from 'kysely';
import { secrets } from '../common/secrets.js';

/**
 * Spans of the server's own code (HTTP requests, runner messages and
 * commands, Postgres queries, git host calls). pg-boss makes the spans of
 * jobs itself, with the same global provider.
 *
 * @remarks
 * A proxy: a no-op until `startTracing` registers a provider, and it follows
 * the provider registered later. Only `@opentelemetry/api` is loaded here;
 * the SDK and the exporter are loaded by `tracing-sdk.ts`, only when tracing
 * is configured.
 */
export const tracer = trace.getTracer('@app/server');

/** Longest SQL text kept on a query span, in UTF-16 code units. */
export const MAX_QUERY_TEXT_LENGTH = 2048;

/** SQL keywords a query span is named after; any other query is named `QUERY`. */
const SQL_OPERATIONS = new Set([
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'WITH',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'SET',
  'LOCK',
  'CREATE',
  'ALTER',
  'DROP',
  'TRUNCATE',
  'CALL',
  'NOTIFY',
]);

let active = false;

/**
 * Says whether spans are made: true between `startTracing` and its
 * shutdown. The helpers here do nothing (and cost nothing) otherwise.
 *
 * @returns True while tracing is on.
 */
export function tracingActive(): boolean {
  return active;
}

/**
 * Turns the helpers on or off; called by `startTracing` and its shutdown only.
 *
 * @param value - Whether a tracer provider is registered.
 */
export function setTracingActive(value: boolean): void {
  active = value;
}

/**
 * Runs work in a span of its own, ended when the work settles; a failure is
 * recorded on the span and rethrown.
 *
 * @param name - Span name: low cardinality, never an id.
 * @param options - Kind, attributes, and `root` to start a new trace whatever
 *   the active context (work started by a socket, not by a request).
 * @param work - The work; it can read the span with `trace.getActiveSpan()`.
 * @returns What the work returns.
 */
export async function inSpan<T>(
  name: string,
  options: { kind?: SpanKind; attributes?: Attributes; root?: boolean },
  work: () => Promise<T>,
): Promise<T> {
  if (!active) return work();
  return tracer.startActiveSpan(name, options, async (span) => {
    try {
      return await work();
    } catch (error) {
      recordFailure(span, error);
      throw error;
    } finally {
      span.end();
    }
  });
}

/**
 * Marks a span as failed.
 *
 * @remarks
 * Records the error's class only, never its message: messages can quote
 * what a runner or a git host sent.
 *
 * @param span - The span.
 * @param error - What was thrown.
 */
export function recordFailure(span: Span, error: unknown): void {
  const type = error instanceof Error ? error.constructor.name : 'unknown';
  span.setAttribute('error.type', type);
  span.setStatus({ code: SpanStatusCode.ERROR, message: type });
}

/**
 * Ids of the active span, for a log line, when it is sampled.
 *
 * @returns `trace_id` and `span_id` (the field names of OpenTelemetry's log
 *   data model), or null outside a sampled span.
 */
export function activeTraceIds(): { trace_id: string; span_id: string } | null {
  if (!active) return null;
  const span = trace.getActiveSpan();
  if (span === undefined) return null;
  const { traceId, spanId, traceFlags } = span.spanContext();
  if ((traceFlags & TraceFlags.SAMPLED) === 0) return null;
  return { trace_id: traceId, span_id: spanId };
}

/**
 * Kysely `log` hook that turns each query into a Postgres client span.
 *
 * @remarks
 * Called when the query settled, in the async context of its caller, so the
 * span is created afterwards with the query's start time and the caller's
 * span as its parent. A query outside any recorded span (pollers, the
 * monitor, health checks) makes none: they would be thousands of one-span
 * traces. The SQL text is kept (redacted, truncated); its parameters, which
 * hold the values, never are.
 *
 * @param event - Kysely's query or error event.
 */
export function traceQuery(event: LogEvent): void {
  if (!active) return;
  const parent = trace.getActiveSpan();
  if (parent?.isRecording() !== true) return;
  const text = event.query.sql;
  const keyword = /^\s*([A-Za-z]+)/.exec(text)?.[1]?.toUpperCase() ?? '';
  const operation = SQL_OPERATIONS.has(keyword) ? keyword : 'QUERY';
  const span = tracer.startSpan(
    operation,
    {
      kind: SpanKind.CLIENT,
      startTime: Date.now() - event.queryDurationMillis,
      attributes: {
        'db.system.name': 'postgresql',
        'db.operation.name': operation,
        'db.query.text': secrets.redact(text.slice(0, MAX_QUERY_TEXT_LENGTH)),
      },
    },
    context.active(),
  );
  if (event.level === 'error') recordFailure(span, event.error);
  span.end();
}

/**
 * `fetch` to a git host in a client span.
 *
 * @remarks
 * No trace context is sent to the host: a trace id means nothing there and
 * would only tell it about this server. The URL is recorded without its
 * query string.
 *
 * @param service - Which host it is (`peer.service`).
 * @param target - URL of this hop.
 * @param init - Request options.
 * @returns The response, as `fetch` resolves it (headers received).
 */
export function tracedFetch(
  service: 'github' | 'gitlab',
  target: URL,
  init: RequestInit & { method: string },
): Promise<Response> {
  if (!active) return fetch(target, init);
  const port = target.port === '' ? (target.protocol === 'https:' ? 443 : 80) : Number(target.port);
  return inSpan(
    init.method,
    {
      kind: SpanKind.CLIENT,
      attributes: {
        'http.request.method': init.method,
        'server.address': target.hostname,
        'server.port': port,
        'url.full': `${target.origin}${target.pathname}`,
        'peer.service': service,
      },
    },
    async () => {
      const response = await fetch(target, init);
      const span = trace.getActiveSpan();
      span?.setAttribute('http.response.status_code', response.status);
      if (response.status >= 500) {
        span?.setAttribute('error.type', String(response.status));
        span?.setStatus({ code: SpanStatusCode.ERROR });
      }
      return response;
    },
  );
}
