# Observability

The server exposes three things, all optional except the probes:

- **Metrics** in the Prometheus text format, on a protected endpoint. Off by
  default.
- **Traces** exported with OpenTelemetry over OTLP/HTTP. Off by default.
- **Health probes**: liveness and readiness, always on, used by the compose
  healthcheck.

Code: `apps/server/src/observability/` and `apps/server/src/health/`.

## Configuration

Compose does not pass these variables from `deploy/compose/.env`: put them in
the secrets file (`ORCH_SECRETS_FILE`, by default `.env.secrets` at the
repository root), which compose loads into the server as it is. The token and
the OTLP headers are secrets: the server registers them with its redactor, so
they never appear in a log line.

| Variable                     | Default             | Meaning                                                                                                                                    |
| ---------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `ORCH_METRICS_TOKEN`         | unset               | Bearer token of the scraper, 16 printable characters or more. Serves `GET /api/metrics` on the main port.                                  |
| `ORCH_METRICS_PORT`          | unset               | Port of a separate metrics listener serving `GET /metrics`. Asks for the token too when one is set.                                        |
| `ORCH_METRICS_HOST`          | `127.0.0.1`         | Bind address of that listener: an IP address or `localhost`. A wildcard (`0.0.0.0`, `::`, `::ffff:0.0.0.0`) requires `ORCH_METRICS_TOKEN`. |
| `ORCH_TRACING_OTLP_ENDPOINT` | unset               | Full URL of the collector's OTLP/HTTP traces endpoint, for example `http://otel-collector:4318/v1/traces`. Unset: no span is made.         |
| `ORCH_TRACING_OTLP_HEADERS`  | unset               | Extra headers of the export requests, `name=value` pairs separated by commas, values percent-encoded (`Authorization=Bearer%20abc`).       |
| `ORCH_TRACING_SAMPLE_RATIO`  | `1`                 | Share of new traces recorded, from 0 to 1. A child span follows its parent's decision.                                                     |
| `ORCH_TRACING_SERVICE_NAME`  | `<app slug>-server` | `service.name` of the exported spans.                                                                                                      |

**Metrics are never public by default.** With neither `ORCH_METRICS_TOKEN`
nor `ORCH_METRICS_PORT` the server serves no metrics: `GET /api/metrics`
answers 404 and no process metrics are collected. Why a wildcard bind address
needs the token: the server is attached to the sandbox network (sandboxes
reach it as `server`), so a token-less listener on every interface would show
the metrics to every sandbox. Do not publish the metrics port; reach it from
a container on the `backend` network, or bind it to `127.0.0.1` and scrape
from the host's network namespace.

The login cookie does not open `/api/metrics`: only the token does.

## Metrics

All label values are bounded enums: route templates, status codes, protocol
enum values. No metric carries an id, a path, a repository or a user.

Counters count on the instance that serves the scrape. Gauges marked
"Postgres" are read from the database at scrape time and describe the whole
installation: with several server instances, aggregate counters with `sum`
and Postgres gauges with `max`.

| Metric                                          | Type      | Labels (values)                                                                                                                                   | Meaning                                                                                                             |
| ----------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `orch_http_requests_total`                      | counter   | `method` (GET, POST, …, OTHER), `route` (template, `unmatched`, `static`), `status` (code, or `aborted` when the client left before any response) | HTTP requests answered. WebSocket upgrades are not HTTP requests here; see the runner metrics.                      |
| `orch_http_request_duration_seconds`            | histogram | `method`, `route`, `status_class` (2xx…5xx)                                                                                                       | Time to the response's end, or to the client's disconnect (event streams end that way: exclude `…/stream` routes).  |
| `orch_runner_connections`                       | gauge     |                                                                                                                                                   | Runner WebSocket connections open on this instance.                                                                 |
| `orch_runner_connections_opened_total`          | counter   |                                                                                                                                                   | Runner connections accepted (reconnections included).                                                               |
| `orch_runner_upgrades_refused_total`            | counter   | `reason` (`unauthorized`, `token_superseded`, `insufficient_scope`)                                                                               | Runner upgrades refused at authentication.                                                                          |
| `orch_runner_commands_sent_total`               | counter   | `kind` (`session.attach`, `session.prompt`, …)                                                                                                    | Commands sent to runners, retries included.                                                                         |
| `orch_session_events_ingested_total`            | counter   |                                                                                                                                                   | Runner events newly stored; resent duplicates are not counted. `rate()` is the ingestion rate.                      |
| `orch_browser_relay_frames_dropped_total`       | counter   | `reason` (`rate_limited`, `viewer_busy`, `unexpected`)                                                                                            | Live browser frames not relayed: above the stream's cap, to a viewer whose socket is full, or of no started stream. |
| `orch_git_credential_issuances_total`           | counter   | `operation` (`fetch`, `push`), `outcome` (`issued` or the refusal code, `internal`)                                                               | Git credential requests of runners.                                                                                 |
| `orch_notification_deliveries_total`            | counter   | `channel` (`web_push`), `outcome` (`delivered`, `expired`, `rejected`, `failed`)                                                                  | Web Push attempts. `expired`: the subscription is gone and removed; `failed` is retried.                            |
| `orch_sandboxes`                                | gauge     | `status` (every sandbox status, 0 included)                                                                                                       | Postgres: sandboxes by status.                                                                                      |
| `orch_sessions`                                 | gauge     | `status` (every session status, 0 included)                                                                                                       | Postgres: sessions by status, archived ones included.                                                               |
| `orch_runner_command_outbox_pending`            | gauge     |                                                                                                                                                   | Postgres: runner commands waiting for an acknowledgement.                                                           |
| `orch_runner_command_outbox_oldest_age_seconds` | gauge     |                                                                                                                                                   | Postgres: age of the oldest of them, 0 when none.                                                                   |
| `orch_jobs`                                     | gauge     | `queue` (the server's pg-boss queues), `state` (`queued`, `deferred`, `active`, `failed`)                                                         | pg-boss counts, refreshed by its monitor every minute. `failed` is the failures still retained, not a total.        |
| `orch_db_pool_connections`                      | gauge     | `state` (`idle`, `in_use`)                                                                                                                        | Connections of the server's Postgres pool (pg-boss has its own pool of 4).                                          |
| `orch_db_pool_waiting_requests`                 | gauge     |                                                                                                                                                   | Queries waiting for a pool connection.                                                                              |
| `orch_db_pool_max_connections`                  | gauge     |                                                                                                                                                   | Size limit of the pool.                                                                                             |
| `orch_metrics_collection_errors_total`          | counter   | `source` (`database`, `jobs`)                                                                                                                     | Scrapes whose reading of a source failed or took more than 5 s; that source's gauges are left out of the scrape.    |
| `process_*`, `nodejs_*`                         | various   |                                                                                                                                                   | Node's process metrics (CPU, memory, event loop delay, GC, handles), from `prom-client`.                            |

A scrape reads two sources, each on a short-lived connection of its own,
never one of the server's pool or pg-boss's (2 s to connect and per query,
`statement_timeout` included): two short queries on the server's tables, and
the counts pg-boss's monitor stores in its `queue` table. Each source has at
most one read in progress; a scrape that arrives meanwhile shares it. A source that fails is left out
of that scrape; the rest is still served, so a Postgres outage shows as
missing `orch_sessions` series plus a rising
`orch_metrics_collection_errors_total{source="database"}`.

### Prometheus scrape configuration

With the token on the main port (`ORCH_METRICS_TOKEN`), from a container on the
compose `backend` network:

```yaml
scrape_configs:
  - job_name: server
    metrics_path: /api/metrics
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/secrets/metrics-token
    static_configs:
      - targets: ['server:3000']
```

With a separate listener (`ORCH_METRICS_PORT=9464`,
`ORCH_METRICS_HOST=0.0.0.0` and the token, since the address is a wildcard):

```yaml
scrape_configs:
  - job_name: server
    metrics_path: /metrics
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/secrets/metrics-token
    static_configs:
      - targets: ['server:9464']
```

To run Prometheus beside the stack, add it in a compose override file of your
own, attached to the project's `backend` network; never add a `ports:` entry
for the metrics port.

### Grafana dashboard

Import this JSON (Dashboards, New, Import) and pick the Prometheus data
source. It uses `max` for the Postgres gauges and `sum` for counters, so it
stays right with several server instances.

```json
{
  "title": "Server overview",
  "uid": "orch-server-overview",
  "schemaVersion": 39,
  "version": 1,
  "editable": true,
  "time": { "from": "now-6h", "to": "now" },
  "refresh": "30s",
  "templating": {
    "list": [
      {
        "name": "datasource",
        "label": "Prometheus",
        "type": "datasource",
        "query": "prometheus"
      }
    ]
  },
  "panels": [
    {
      "type": "timeseries",
      "title": "HTTP requests by status class",
      "gridPos": { "x": 0, "y": 0, "w": 8, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "${datasource}" },
      "fieldConfig": { "defaults": { "unit": "reqps" } },
      "targets": [
        {
          "refId": "A",
          "expr": "sum by (status_class) (rate(orch_http_request_duration_seconds_count[5m]))",
          "legendFormat": "{{status_class}}"
        }
      ]
    },
    {
      "type": "timeseries",
      "title": "HTTP p95 latency by route (streams excluded)",
      "gridPos": { "x": 8, "y": 0, "w": 8, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "${datasource}" },
      "fieldConfig": { "defaults": { "unit": "s" } },
      "targets": [
        {
          "refId": "A",
          "expr": "histogram_quantile(0.95, sum by (le, route) (rate(orch_http_request_duration_seconds_bucket{route!~\".*/stream|static\"}[5m])))",
          "legendFormat": "{{route}}"
        }
      ]
    },
    {
      "type": "timeseries",
      "title": "HTTP 5xx by route",
      "gridPos": { "x": 16, "y": 0, "w": 8, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "${datasource}" },
      "fieldConfig": { "defaults": { "unit": "reqps" } },
      "targets": [
        {
          "refId": "A",
          "expr": "sum by (route) (rate(orch_http_requests_total{status=~\"5..\"}[5m]))",
          "legendFormat": "{{route}}"
        }
      ]
    },
    {
      "type": "timeseries",
      "title": "Live sessions by status",
      "gridPos": { "x": 0, "y": 8, "w": 8, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "${datasource}" },
      "fieldConfig": {
        "defaults": { "unit": "short", "custom": { "stacking": { "mode": "normal" } } }
      },
      "targets": [
        {
          "refId": "A",
          "expr": "max by (status) (orch_sessions{status!~\"stopped|crashed|failed\"})",
          "legendFormat": "{{status}}"
        }
      ]
    },
    {
      "type": "timeseries",
      "title": "Sandboxes by status",
      "gridPos": { "x": 8, "y": 8, "w": 8, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "${datasource}" },
      "fieldConfig": {
        "defaults": { "unit": "short", "custom": { "stacking": { "mode": "normal" } } }
      },
      "targets": [
        {
          "refId": "A",
          "expr": "max by (status) (orch_sandboxes{status!~\"stopped|crashed|failed\"})",
          "legendFormat": "{{status}}"
        }
      ]
    },
    {
      "type": "timeseries",
      "title": "Runner connections and event ingestion",
      "gridPos": { "x": 16, "y": 8, "w": 8, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "${datasource}" },
      "targets": [
        {
          "refId": "A",
          "expr": "sum(orch_runner_connections)",
          "legendFormat": "connections"
        },
        {
          "refId": "B",
          "expr": "sum(rate(orch_session_events_ingested_total[5m]))",
          "legendFormat": "events/s"
        }
      ]
    },
    {
      "type": "timeseries",
      "title": "Command outbox",
      "gridPos": { "x": 0, "y": 16, "w": 8, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "${datasource}" },
      "targets": [
        {
          "refId": "A",
          "expr": "max(orch_runner_command_outbox_pending)",
          "legendFormat": "pending"
        },
        {
          "refId": "B",
          "expr": "max(orch_runner_command_outbox_oldest_age_seconds)",
          "legendFormat": "oldest (s)"
        }
      ]
    },
    {
      "type": "timeseries",
      "title": "Jobs queued and failed",
      "gridPos": { "x": 8, "y": 16, "w": 8, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "${datasource}" },
      "targets": [
        {
          "refId": "A",
          "expr": "max by (queue) (orch_jobs{state=\"queued\"})",
          "legendFormat": "queued {{queue}}"
        },
        {
          "refId": "B",
          "expr": "max by (queue) (orch_jobs{state=\"failed\"})",
          "legendFormat": "failed {{queue}}"
        }
      ]
    },
    {
      "type": "timeseries",
      "title": "Postgres pool",
      "gridPos": { "x": 16, "y": 16, "w": 8, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "${datasource}" },
      "targets": [
        {
          "refId": "A",
          "expr": "sum by (state) (orch_db_pool_connections)",
          "legendFormat": "{{state}}"
        },
        {
          "refId": "B",
          "expr": "sum(orch_db_pool_waiting_requests)",
          "legendFormat": "waiting"
        }
      ]
    },
    {
      "type": "timeseries",
      "title": "Git credentials by outcome",
      "gridPos": { "x": 0, "y": 24, "w": 8, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "${datasource}" },
      "fieldConfig": { "defaults": { "unit": "ops" } },
      "targets": [
        {
          "refId": "A",
          "expr": "sum by (operation, outcome) (rate(orch_git_credential_issuances_total[5m]))",
          "legendFormat": "{{operation}} {{outcome}}"
        }
      ]
    },
    {
      "type": "timeseries",
      "title": "Notifications and dropped browser frames",
      "gridPos": { "x": 8, "y": 24, "w": 8, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "${datasource}" },
      "fieldConfig": { "defaults": { "unit": "ops" } },
      "targets": [
        {
          "refId": "A",
          "expr": "sum by (outcome) (rate(orch_notification_deliveries_total[5m]))",
          "legendFormat": "push {{outcome}}"
        },
        {
          "refId": "B",
          "expr": "sum by (reason) (rate(orch_browser_relay_frames_dropped_total[5m]))",
          "legendFormat": "frames {{reason}}"
        }
      ]
    },
    {
      "type": "timeseries",
      "title": "Process",
      "gridPos": { "x": 16, "y": 24, "w": 8, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "${datasource}" },
      "targets": [
        {
          "refId": "A",
          "expr": "sum(rate(process_cpu_seconds_total[5m]))",
          "legendFormat": "CPU (cores)"
        },
        {
          "refId": "B",
          "expr": "max(nodejs_eventloop_lag_p99_seconds)",
          "legendFormat": "event loop p99 (s)"
        },
        {
          "refId": "C",
          "expr": "sum(process_resident_memory_bytes) / 1048576",
          "legendFormat": "RSS (MiB)"
        }
      ]
    }
  ]
}
```

## Traces

With `ORCH_TRACING_OTLP_ENDPOINT` set, `main.ts` loads the OpenTelemetry SDK
before the server starts and exports spans in batches as OTLP/JSON over HTTP.
Any OTLP/HTTP receiver works (the OpenTelemetry Collector, Jaeger, Tempo,
vendors). A collector that is down costs dropped spans, never a failed
request; at most 4096 spans wait for export. On shutdown the server gives
the queued spans up to 3 s (within its 8 s shutdown deadline); a collector
that fails then never changes the exit status.

| Span                                                  | Kind               | Made by                                                                                                         |
| ----------------------------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------- |
| `GET /api/sessions/:id`, …                            | server             | Each HTTP request (`http.route`, `http.response.status_code`). Probes and scrapes make none.                    |
| `SELECT`, `INSERT`, `BEGIN`, …                        | client             | Each Postgres query made inside another span (`db.query.text`, never its parameters).                           |
| `GET`, `POST`, …                                      | client             | Each call to GitHub or GitLab (`peer.service`, `server.address`, `url.full` without query string).              |
| `send <queue>`, `process <queue>`, `complete <queue>` | producer, consumer | pg-boss, for each job. The job stores the trace context: its `process` span continues the trace that queued it. |
| `runner.message <type>`                               | server             | Each message of a runner (`hello`, `events`, `command.ack`, …), a trace of its own.                             |
| `runner.command <kind>`                               | producer           | Each command sent to a runner, inside the trace that delivered it.                                              |

A query outside any span (pollers, the sandbox monitor, the probes) makes no
span: these would be thousands of one-span traces.

**Privacy.** A trace context sent by a client (`traceparent`) is ignored:
every request starts its own trace, so nobody outside can choose trace ids or
force sampling. No trace context is sent to GitHub or GitLab. Query
parameters (the values) are never recorded; the SQL text is redacted with the
server's secret registry. Error spans record the error's class, not its
message, which can quote what a runner or a git host sent: the exporter
removes error text from every span, pg-boss's included (the status message
becomes `error.type`; `exception.message` and `exception.stacktrace` are
dropped, `exception.type` stays).

**Logs.** A JSON log line written inside a sampled span carries `trace_id`
and `span_id` (the field names of OpenTelemetry's log data model), so a log
search can jump to the trace and back.

Try it locally with Jaeger's all-in-one image (OTLP/HTTP on port 4318) on the
`backend` network, then set
`ORCH_TRACING_OTLP_ENDPOINT=http://jaeger:4318/v1/traces`.

## Health probes

| Path                    | Checks                                                                                   | Use                                         |
| ----------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------- |
| `GET /api/health/live`  | Nothing but the process: never touches the database.                                     | Liveness (restart when it stops answering). |
| `GET /api/health/ready` | Postgres answers within 2 s and every migration of this build is applied; 503 otherwise. | Readiness, the compose healthcheck.         |
| `GET /api/health`       | Same as `/api/health/ready`, kept for existing clients.                                  | Former probe.                               |

Probes share one database check at a time. The check opens a short-lived
connection of its own, never one of the server's pool, with 2 s to connect
(handshake included) and 2 s per query (a `statement_timeout` too), and 4 s
in all: probes against a stuck or locked database never pile up, and a
database that answers again is seen as ready at the next probe. The compose file's healthcheck (and the server
image's `HEALTHCHECK`) asks `/api/health/ready` every 5 s; `docker compose ps` shows the server
`healthy` once it is ready. Docker does not restart an unhealthy container by
itself. On Kubernetes, use `/api/health/live` as the liveness probe: a
Postgres outage then makes the server unready (no traffic) without restarting
it, and it recovers when the database is back.

## What the runner does not report

The runner sends no counters of its own: that would need a new runner message
and capability in the protocol and a per-sandbox aggregation on the server,
whose labels would be ids. What the server measures about runners covers the
channel: connections, refused upgrades, events stored, commands sent, frames
the relay dropped. Not measured:

- the runner's reconnection attempts and its backoff;
- the size of its on-disk event buffer, and events it holds that the server
  has not acknowledged yet;
- frames it drops itself before sending (it lowers the JPEG quality and size
  first);
- agent turn durations (they are in each session's history: `turn.started`
  and `turn.completed` timestamps);
- the sandbox container's CPU, memory and disk (use the Docker engine's or
  cAdvisor's metrics).

## Cost when off

- Metrics: the counters are always updated in memory (a lookup and an
  addition). Without `ORCH_METRICS_*` nothing is served, no scrape query runs,
  and Node's process metrics are not collected.
- Traces: without an endpoint the SDK is never imported, the span helpers
  return at once, no query hook is installed, and pg-boss's telemetry is
  turned off.
