import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { type ExportResult, W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  type ReadableSpan,
  type SpanExporter,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import type { TracingConfig } from './observability-config.js';
import { setTracingActive } from './tracing.js';

/** A started trace pipeline. */
export interface TracingHandle {
  /**
   * Exports the spans still queued, for at most `budgetMs`, then unregisters
   * the provider and the context manager. Never rejects: a collector that
   * is down or slow costs the queued spans, not a failed shutdown.
   *
   * @param budgetMs - Longest the export may take; {@link SHUTDOWN_FLUSH_MS} by default.
   */
  shutdown(budgetMs?: number): Promise<void>;
}

/** Default time the queued spans get to reach the collector at shutdown. */
export const SHUTDOWN_FLUSH_MS = 3_000;

/** Longest a span attribute value may be; longer ones are truncated by the SDK. */
const ATTRIBUTE_VALUE_LENGTH_LIMIT = 4096;

/** Most spans waiting for export; above it new spans are dropped, never the server slowed. */
const MAX_QUEUED_SPANS = 4096;

/** Longest one export request may take. */
const EXPORT_TIMEOUT_MS = 10_000;

/** Attributes of an `exception` event that hold the error's text. */
const EXCEPTION_TEXT = new Set(['exception.message', 'exception.stacktrace']);

/**
 * Starts exporting spans to an OTLP/HTTP collector, for the whole process.
 *
 * @remarks
 * Registers an AsyncLocalStorage context manager (so spans nest across
 * awaits) and a tracer provider with the OpenTelemetry API, which the
 * server's helpers and pg-boss both use. Spans are batched and sent as
 * OTLP/JSON over HTTP; a collector that is down costs dropped spans, never
 * a failed request. New traces are sampled at `sampleRatio`; a child follows
 * its parent's decision. The W3C trace context propagator (trace ids only,
 * no baggage) is registered for pg-boss, which stores the context on each
 * job. The server itself never takes a trace context from an incoming
 * request (anyone can send one) nor sends one to a git host. Every span
 * leaves without error text ({@link withoutErrorText}). Call at most once
 * per process.
 *
 * @param config - Tracing settings.
 * @returns The handle that flushes and stops it.
 */
export function startTracing(config: TracingConfig): TracingHandle {
  const contextManager = new AsyncLocalStorageContextManager();
  contextManager.enable();
  context.setGlobalContextManager(contextManager);
  const exporter = withoutErrorText(
    new OTLPTraceExporter({
      url: config.endpoint,
      headers: { ...config.headers },
      timeoutMillis: EXPORT_TIMEOUT_MS,
    }),
  );
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': config.serviceName }),
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(config.sampleRatio) }),
    spanLimits: { attributeValueLengthLimit: ATTRIBUTE_VALUE_LENGTH_LIMIT },
    spanProcessors: [
      new BatchSpanProcessor({
        exporter,
        maxQueueSize: MAX_QUEUED_SPANS,
        exportTimeoutMillis: EXPORT_TIMEOUT_MS,
      }),
    ],
  });
  trace.setGlobalTracerProvider(provider);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  setTracingActive(true);
  let stopping: Promise<void> | null = null;
  return {
    shutdown: (budgetMs = SHUTDOWN_FLUSH_MS) => {
      stopping ??= (async () => {
        setTracingActive(false);
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            provider.shutdown(),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, budgetMs);
            }),
          ]);
        } catch {
          // The collector failed: the queued spans are lost, the shutdown goes on.
        } finally {
          clearTimeout(timer);
          trace.disable();
          propagation.disable();
          context.disable();
        }
      })();
      return stopping;
    },
  };
}

/**
 * Wraps an exporter so that no span leaves with an error's text.
 *
 * @remarks
 * The server's own spans record the error's class only, but libraries do
 * more: pg-boss puts a failed job's error message in the span status and
 * records an `exception` event with the message and the stack. A message can
 * quote what a git host or a runner answered, so each exported span keeps
 * the error's class (`error.type`, `exception.type`) and loses the rest: the
 * status message becomes `error.type` (or nothing), and `exception.message`
 * and `exception.stacktrace` are dropped.
 *
 * @param exporter - The exporter that sends the spans.
 * @returns An exporter sending the cleaned spans through it.
 */
export function withoutErrorText(exporter: SpanExporter): SpanExporter {
  return {
    export: (spans: ReadableSpan[], resultCallback: (result: ExportResult) => void) => {
      exporter.export(spans.map(cleaned), resultCallback);
    },
    shutdown: () => exporter.shutdown(),
    forceFlush: () => exporter.forceFlush?.() ?? Promise.resolve(),
  };
}

/**
 * A span without its error text, or the span itself when it has none.
 *
 * @param span - An ended span.
 * @returns The span to export.
 */
function cleaned(span: ReadableSpan): ReadableSpan {
  const exceptions = span.events.some((event) => event.name === 'exception');
  if (span.status.message === undefined && !exceptions) return span;
  const type = span.attributes['error.type'];
  return {
    name: span.name,
    kind: span.kind,
    spanContext: () => span.spanContext(),
    ...(span.parentSpanContext === undefined ? {} : { parentSpanContext: span.parentSpanContext }),
    startTime: span.startTime,
    endTime: span.endTime,
    status: {
      code: span.status.code,
      ...(typeof type === 'string' ? { message: type } : {}),
    },
    attributes: span.attributes,
    links: span.links,
    events: span.events.map((event) =>
      event.name !== 'exception'
        ? event
        : {
            ...event,
            attributes: Object.fromEntries(
              Object.entries(event.attributes ?? {}).filter(([key]) => !EXCEPTION_TEXT.has(key)),
            ),
          },
    ),
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}
