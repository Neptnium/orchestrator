import {
  context,
  ROOT_CONTEXT,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import type { NextFunction, Request, Response } from 'express';
import { httpMethodLabel, type Metrics, statusClassLabel } from './metrics.js';
import { tracer, tracingActive } from './tracing.js';

/** Route label of a request no route matched under `/api`. */
export const UNMATCHED_ROUTE = 'unmatched';

/** Route label of a request outside `/api` (the web app and its files). */
export const STATIC_ROUTE = 'static';

/** Status label of a request whose client left before any response header. */
export const ABORTED = 'aborted';

/**
 * Paths that make no span: probes and scrapes run every few seconds and
 * would bury the traces worth reading. They are still counted.
 */
const UNTRACED_PATH = /^\/api\/(?:health(?:\/live|\/ready)?|metrics)\/?$/;

/**
 * Builds the first middleware of the HTTP server: counts every request by
 * route template and status, and wraps it in a server span.
 *
 * @remarks
 * The route template is read when the response ends, from the route Express
 * matched (`/api/sessions/:id`), so a label never holds an id; a request no
 * route matched is `unmatched` under `/api` and `static` elsewhere. A
 * request whose client disconnects first is recorded when its socket closes
 * (an event stream ends that way), with its status when headers were sent,
 * and as {@link ABORTED} (no status code on the span) when none was. Each span starts a new trace: a
 * `traceparent` header sent by a client is ignored. The request and response
 * emitters are bound to the span's context, so work started from their
 * events (the body parser's) stays in the trace.
 *
 * @param metrics - Instruments, or null when metrics are off.
 * @returns The middleware.
 */
export function httpObservability(
  metrics: Metrics | null,
): (request: Request, response: Response, next: NextFunction) => void {
  return (request, response, next) => {
    const startedAt = performance.now();
    const method = httpMethodLabel(request.method);
    let span: Span | null = null;
    if (tracingActive() && !UNTRACED_PATH.test(request.path)) {
      span = tracer.startSpan(
        method,
        {
          kind: SpanKind.SERVER,
          attributes: {
            'http.request.method': method,
            'url.path': request.path,
            'network.protocol.version': request.httpVersion,
          },
        },
        ROOT_CONTEXT,
      );
    }
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      const route = routeTemplate(request);
      // A client gone before any header was sent got no response at all:
      // `statusCode` is still Express's default 200.
      const answered = response.headersSent;
      const status = response.statusCode;
      metrics?.httpRequests.inc({ method, route, status: answered ? String(status) : ABORTED });
      metrics?.httpDuration.observe(
        { method, route, status_class: answered ? statusClassLabel(status) : ABORTED },
        (performance.now() - startedAt) / 1000,
      );
      if (span !== null) {
        if (route !== UNMATCHED_ROUTE && route !== STATIC_ROUTE) {
          span.updateName(`${method} ${route}`);
          span.setAttribute('http.route', route);
        }
        if (!answered) span.setAttribute('orch.http.aborted', true);
        else span.setAttribute('http.response.status_code', status);
        if (answered && status >= 500) {
          span.setAttribute('error.type', String(status));
          span.setStatus({ code: SpanStatusCode.ERROR });
        }
        span.end();
      }
    };
    response.once('finish', finish);
    response.once('close', finish);
    if (span === null) {
      next();
      return;
    }
    const active = trace.setSpan(ROOT_CONTEXT, span);
    context.bind(active, request);
    context.bind(active, response);
    context.with(active, next);
  };
}

/**
 * The route template of a handled request, as a label value.
 *
 * @param request - The request, after routing.
 * @returns `/api/…/:param`, {@link UNMATCHED_ROUTE} or {@link STATIC_ROUTE}.
 */
export function routeTemplate(request: Request): string {
  const path = (request.route as { path?: unknown } | undefined)?.path;
  if (typeof path === 'string') return `${request.baseUrl}${path}`;
  return request.path === '/api' || request.path.startsWith('/api/')
    ? UNMATCHED_ROUTE
    : STATIC_ROUTE;
}
