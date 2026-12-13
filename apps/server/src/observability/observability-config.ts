import { BlockList, isIP } from 'node:net';
import { APP_SLUG } from '@app/protocol';

/**
 * Shortest metrics bearer token accepted. A shorter one is easy to guess,
 * and below 8 characters the redactor would not even hide it.
 */
export const METRICS_TOKEN_MIN_LENGTH = 16;

/** Bind address of the metrics listener when only its port is set. */
export const DEFAULT_METRICS_HOST = '127.0.0.1';

/**
 * The addresses that listen on every interface. A `BlockList` also matches
 * their other spellings, IPv4-mapped IPv6 included (`::ffff:0.0.0.0` binds
 * `0.0.0.0` on a dual-stack socket).
 */
const WILDCARD_ADDRESSES = new BlockList();
WILDCARD_ADDRESSES.addAddress('0.0.0.0', 'ipv4');
WILDCARD_ADDRESSES.addAddress('::', 'ipv6');

/**
 * Where and how the Prometheus metrics are served (`ORCH_METRICS_*`).
 *
 * @remarks
 * Off unless configured: the server then serves no metrics anywhere and
 * collects none of the process metrics. A separate listener (`listener`)
 * serves `GET /metrics` on its own address; a token (`token`) also serves
 * `GET /api/metrics` on the main listener. When both are set, the separate
 * listener asks for the token too. A wildcard bind address requires the
 * token: the server is also on the sandbox network, so a listener on every
 * interface without a token would show the metrics to every sandbox.
 */
export interface MetricsConfig {
  /** Bearer token a scraper sends, or null when the separate listener alone serves metrics. */
  token: string | null;
  /** Address and port of the separate metrics listener, or null for none. */
  listener: { host: string; port: number } | null;
}

/**
 * Trace export settings (`ORCH_TRACING_*`): spans go to an OTLP/HTTP
 * collector. Null in `AppConfig` when no endpoint is set: no span is made.
 */
export interface TracingConfig {
  /** Full URL of the collector's traces endpoint, for example `http://collector:4318/v1/traces`. */
  endpoint: string;
  /** Extra request headers (for example an API key). Secrets: registered for redaction. */
  headers: Readonly<Record<string, string>>;
  /** Share of new traces recorded, from 0 to 1. */
  sampleRatio: number;
  /** `service.name` of the exported spans. */
  serviceName: string;
}

/** Raw `ORCH_METRICS_*` values, empty ones already treated as unset. */
export interface MetricsSettings {
  /** `ORCH_METRICS_HOST`. */
  host: string | undefined;
  /** `ORCH_METRICS_PORT`, already a number. */
  port: number | undefined;
  /** `ORCH_METRICS_TOKEN`. */
  token: string | undefined;
}

/** Raw `ORCH_TRACING_*` values, empty ones already treated as unset. */
export interface TracingSettings {
  /** `ORCH_TRACING_OTLP_ENDPOINT`. */
  endpoint: string | undefined;
  /** `ORCH_TRACING_OTLP_HEADERS`. */
  headers: string | undefined;
  /** `ORCH_TRACING_SAMPLE_RATIO`, already a number. */
  sampleRatio: number;
  /** `ORCH_TRACING_SERVICE_NAME`. */
  serviceName: string | undefined;
}

/**
 * Checks the metrics settings.
 *
 * @param settings - The raw values.
 * @param problems - Receives one message per invalid variable; never a token.
 * @returns The metrics configuration, or null when metrics are off.
 */
export function readMetricsConfig(
  settings: MetricsSettings,
  problems: string[],
): MetricsConfig | null {
  const token = settings.token ?? null;
  if (token !== null && token.length < METRICS_TOKEN_MIN_LENGTH) {
    problems.push(`ORCH_METRICS_TOKEN: must have ${METRICS_TOKEN_MIN_LENGTH} characters or more`);
  }
  if (token !== null && !/^[\x21-\x7e]+$/.test(token)) {
    problems.push('ORCH_METRICS_TOKEN: must be printable ASCII without spaces');
  }
  if (settings.port === undefined) {
    if (settings.host !== undefined) {
      problems.push('ORCH_METRICS_HOST: set ORCH_METRICS_PORT too, or leave it empty');
    }
    return token === null ? null : { token, listener: null };
  }
  const host = settings.host ?? DEFAULT_METRICS_HOST;
  if (isIP(host) === 0 && host !== 'localhost') {
    problems.push('ORCH_METRICS_HOST: must be an IP address or localhost');
  } else if (isWildcard(host) && token === null) {
    problems.push(
      'ORCH_METRICS_HOST: listening on every interface needs ORCH_METRICS_TOKEN (sandboxes share a network with the server)',
    );
  }
  return { token, listener: { host, port: settings.port } };
}

/**
 * Checks the tracing settings.
 *
 * @param settings - The raw values.
 * @param problems - Receives one message per invalid variable; never a header value.
 * @returns The tracing configuration, or null when tracing is off.
 */
export function readTracingConfig(
  settings: TracingSettings,
  problems: string[],
): TracingConfig | null {
  if (settings.endpoint === undefined) {
    for (const [name, value] of [
      ['ORCH_TRACING_OTLP_HEADERS', settings.headers],
      ['ORCH_TRACING_SERVICE_NAME', settings.serviceName],
    ] as const) {
      if (value !== undefined) problems.push(`${name}: set ORCH_TRACING_OTLP_ENDPOINT too`);
    }
    return null;
  }
  const url = URL.parse(settings.endpoint);
  if (
    url === null ||
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== ''
  ) {
    problems.push(
      'ORCH_TRACING_OTLP_ENDPOINT: must be an http(s) URL without credentials or fragment (put credentials in ORCH_TRACING_OTLP_HEADERS)',
    );
  }
  const headers = parseHeaders(settings.headers ?? '', problems);
  const serviceName = settings.serviceName ?? `${APP_SLUG}-server`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(serviceName)) {
    problems.push('ORCH_TRACING_SERVICE_NAME: letters, digits, dots, dashes and underscores');
  }
  return {
    endpoint: url?.href ?? settings.endpoint,
    headers,
    sampleRatio: settings.sampleRatio,
    serviceName,
  };
}

/**
 * What the startup log says about the trace export.
 *
 * @remarks
 * The collector by its origin only: an endpoint's path and query can hold a
 * credential (a signed URL, a key in the query string), which the redactor
 * does not know. The headers are never logged.
 *
 * @param config - Tracing settings.
 * @returns Log fields.
 */
export function tracingLogFields(config: TracingConfig): Record<string, unknown> {
  return {
    collector: URL.parse(config.endpoint)?.origin ?? '(invalid)',
    sampleRatio: config.sampleRatio,
    serviceName: config.serviceName,
  };
}

/**
 * Parses `name=value` pairs separated by commas, values percent-encoded (the
 * format of `OTEL_EXPORTER_OTLP_HEADERS`).
 *
 * @param text - The raw setting.
 * @param problems - Receives a message naming the variable, never a value.
 * @returns The headers.
 */
function parseHeaders(text: string, problems: string[]): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const entry of text.split(',')) {
    if (entry.trim() === '') continue;
    const equals = entry.indexOf('=');
    const name = equals < 0 ? '' : entry.slice(0, equals).trim();
    let value: string | null;
    try {
      value = equals < 0 ? null : decodeURIComponent(entry.slice(equals + 1).trim());
    } catch {
      value = null;
    }
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || value === null || /[\r\n]/.test(value)) {
      problems.push(
        'ORCH_TRACING_OTLP_HEADERS: expected name=value pairs separated by commas, values percent-encoded',
      );
      return {};
    }
    headers[name.toLowerCase()] = value;
  }
  return headers;
}

/**
 * Tells whether a bind address listens on every interface.
 *
 * @param host - An IP address.
 * @returns True for `0.0.0.0` and `::`, in any spelling, IPv4-mapped included.
 */
function isWildcard(host: string): boolean {
  const family = isIP(host);
  if (family === 0) return false;
  return WILDCARD_ADDRESSES.check(host, family === 4 ? 'ipv4' : 'ipv6');
}
