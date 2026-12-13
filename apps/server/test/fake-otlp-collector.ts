import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** OTLP span kinds, as numbers in OTLP/JSON. */
export const SPAN_KIND = { internal: 1, server: 2, client: 3, producer: 4, consumer: 5 } as const;

/** One exported span, flattened from an OTLP/JSON request. */
export interface CollectedSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  kind: number;
  /** Attribute values by key (strings, numbers or booleans). */
  attributes: Record<string, unknown>;
  /** `status.code`: 0 unset, 1 ok, 2 error. */
  statusCode: number;
  /** `status.message`, empty when none. */
  statusMessage: string;
  /** Span events with their attribute values. */
  events: { name: string; attributes: Record<string, unknown> }[];
  /** Instrumentation scope that made it. */
  scope: string;
  /** `service.name` of its resource. */
  service: string;
}

interface AnyValue {
  stringValue?: string;
  intValue?: number | string;
  doubleValue?: number;
  boolValue?: boolean;
}

interface KeyValue {
  key: string;
  value: AnyValue;
}

interface ExportRequest {
  resourceSpans?: {
    resource?: { attributes?: KeyValue[] };
    scopeSpans?: {
      scope?: { name?: string };
      spans?: {
        traceId: string;
        spanId: string;
        parentSpanId?: string;
        name: string;
        kind: number;
        attributes?: KeyValue[];
        status?: { code?: number; message?: string };
        events?: { name: string; attributes?: KeyValue[] }[];
      }[];
    }[];
  }[];
}

/**
 * An OTLP/HTTP collector for tests: accepts `POST /v1/traces` in OTLP/JSON
 * and keeps the spans and the headers of each request.
 */
export class FakeOtlpCollector {
  readonly spans: CollectedSpan[] = [];
  readonly requests: IncomingHttpHeaders[] = [];
  /** Raw bodies of the export requests. */
  readonly bodies: string[] = [];
  private server: Server | null = null;
  private base = '';

  /** URL of the traces endpoint. */
  get endpoint(): string {
    return `${this.base}/v1/traces`;
  }

  async start(): Promise<void> {
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        if (request.method !== 'POST' || request.url !== '/v1/traces') {
          response.writeHead(404).end();
          return;
        }
        this.requests.push(request.headers);
        const body = Buffer.concat(chunks).toString('utf8');
        this.bodies.push(body);
        this.collect(JSON.parse(body) as ExportRequest);
        response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    this.server = server;
    this.base = `http://127.0.0.1:${(server.address() as AddressInfo).port.toString()}`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }

  /** The spans with this name. */
  named(name: string): CollectedSpan[] {
    return this.spans.filter((span) => span.name === name);
  }

  private collect(request: ExportRequest): void {
    for (const resourceSpans of request.resourceSpans ?? []) {
      const resource = attributes(resourceSpans.resource?.attributes);
      const service = resource['service.name'];
      for (const scopeSpans of resourceSpans.scopeSpans ?? []) {
        for (const span of scopeSpans.spans ?? []) {
          this.spans.push({
            traceId: span.traceId,
            spanId: span.spanId,
            parentSpanId: span.parentSpanId ?? '',
            name: span.name,
            kind: span.kind,
            attributes: attributes(span.attributes),
            statusCode: span.status?.code ?? 0,
            statusMessage: span.status?.message ?? '',
            events: (span.events ?? []).map((event) => ({
              name: event.name,
              attributes: attributes(event.attributes),
            })),
            scope: scopeSpans.scope?.name ?? '',
            service: typeof service === 'string' ? service : '',
          });
        }
      }
    }
  }
}

function attributes(list: KeyValue[] | undefined): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const { key, value } of list ?? []) {
    result[key] =
      value.stringValue ??
      (value.intValue === undefined ? undefined : Number(value.intValue)) ??
      value.doubleValue ??
      value.boolValue;
  }
  return result;
}
