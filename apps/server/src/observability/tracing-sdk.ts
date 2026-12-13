import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import type { TracingConfig } from './observability-config.js';
import { setTracingActive } from './tracing.js';

/** A started trace pipeline. */
export interface TracingHandle {
  /** Exports the spans still queued, then unregisters the provider and the context manager. */
  shutdown(): Promise<void>;
}

/** Longest a span attribute value may be; longer ones are truncated by the SDK. */
const ATTRIBUTE_VALUE_LENGTH_LIMIT = 4096;

/** Most spans waiting for export; above it new spans are dropped, never the server slowed. */
const MAX_QUEUED_SPANS = 4096;

/** Longest one export request may take. */
const EXPORT_TIMEOUT_MS = 10_000;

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
 * request (anyone can send one) nor sends one to a git host. Call at most
 * once per process.
 *
 * @param config - Tracing settings.
 * @returns The handle that flushes and stops it.
 */
export function startTracing(config: TracingConfig): TracingHandle {
  const contextManager = new AsyncLocalStorageContextManager();
  contextManager.enable();
  context.setGlobalContextManager(contextManager);
  const exporter = new OTLPTraceExporter({
    url: config.endpoint,
    headers: { ...config.headers },
    timeoutMillis: EXPORT_TIMEOUT_MS,
  });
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
    shutdown: () => {
      stopping ??= (async () => {
        setTracingActive(false);
        try {
          await provider.shutdown();
        } finally {
          trace.disable();
          propagation.disable();
          context.disable();
        }
      })();
      return stopping;
    },
  };
}
