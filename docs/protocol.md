# Protocol reference

The source of truth is `packages/protocol/src` (zod schemas); this document
mirrors it. Every frame and body is JSON. Identifiers named `*Id` that are
entity ids (`sessionId`, `sandboxId`, `commandId`) are UUIDs; ids chosen by a
runner or driver (`turnId`, `messageId`, `toolCallId`, `requestId`,
`optionId`) are opaque non-empty strings.

Protocol version: `1` (`PROTOCOL_VERSION`).

## Session events

A session's history is an append-only list of events, stored in
`session_events(session_id, seq, type, payload, created_at)` with primary key
`(session_id, seq)`. Every event has this envelope:

```json
{
  "seq": 7,
  "type": "assistant.delta",
  "payload": { "...": "..." },
  "ts": "2026-12-10T22:00:00.000Z"
}
```

- `seq` starts at 1 and has no gaps.
- `ts` is when the event happened (the runner's clock for runner events). It
  is stored as `created_at`.
- **Writer** says who may write the type. The server writes only while no
  runner owns the session (before attach, after a terminal event); see
  ARCHITECTURE.md.

| Type                         | Writer | Status after (see `nextSessionStatus`) |
| ---------------------------- | ------ | -------------------------------------- |
| `session.created`            | server | provisioning                           |
| `session.ready`              | runner | ready                                  |
| `workspace.cloning`          | runner | unchanged                              |
| `workspace.ready`            | runner | unchanged                              |
| `user.message`               | runner | unchanged                              |
| `turn.started`               | runner | running                                |
| `assistant.delta`            | runner | unchanged                              |
| `reasoning.delta`            | runner | unchanged                              |
| `tool.call`                  | runner | unchanged                              |
| `tool.result`                | runner | unchanged                              |
| `permission.requested`       | runner | waiting_permission                     |
| `permission.resolved`        | runner | running                                |
| `turn.completed`             | runner | ready                                  |
| `agent.error`                | runner | unchanged                              |
| `session.detached`           | runner | unchanged (stays stopping)             |
| `session.history_incomplete` | server | unchanged                              |
| `session.stopped`            | server | stopped (terminal)                     |
| `session.crashed`            | server | crashed (terminal)                     |
| `session.failed`             | server | failed (terminal)                      |

A terminal status never changes. While `stopping`, only a terminal event
changes the status.

### Payload examples

`session.created`: the session exists and has a sandbox. Always seq 1.

```json
{
  "name": "Fix login bug",
  "repoUrl": "https://github.com/octocat/Hello-World.git",
  "driver": "fake",
  "sandboxId": "3b4f6a1d-0000-4000-8000-000000000001"
}
```

`session.ready`: the runner attached the session and started its driver.

```json
{ "workdir": "/data/workspace/Hello-World", "driver": "fake", "runnerVersion": "0.0.0" }
```

`workspace.cloning` / `workspace.ready`: repository preparation. `commit` is
the checked-out commit, or `null` for an empty workspace.

```json
{ "repoUrl": "https://github.com/octocat/Hello-World.git" }
{ "path": "/data/workspace/Hello-World", "repoUrl": "https://github.com/octocat/Hello-World.git", "commit": "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d" }
```

`user.message`: the runner accepted a prompt command. `commandId` links it to
the `POST /api/sessions/:id/prompts` response.

```json
{ "commandId": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f", "text": "Add a health check" }
```

`turn.started` / `turn.completed`: a turn's boundaries. `stopReason` is one of
`end_turn`, `cancelled`, `max_tokens`, `refusal`, `error`; `usage` may be
`null`.

```json
{ "turnId": "t-1" }
{ "turnId": "t-1", "stopReason": "end_turn", "usage": { "inputTokens": 1200, "outputTokens": 340 } }
```

`assistant.delta` / `reasoning.delta`: text chunks, concatenated per
`messageId` in seq order.

```json
{ "turnId": "t-1", "messageId": "m-1", "text": "I'll start by reading " }
```

`tool.call` / `tool.result`: `kind` is one of `read`, `edit`, `delete`,
`move`, `search`, `execute`, `fetch`, `think`, `other` (the ACP tool kinds).
Long outputs are truncated in the event (`truncated: true`); the full output is
in the blob store under `blobKey`.

```json
{ "turnId": "t-1", "toolCallId": "c-1", "name": "read_file", "title": "Read package.json", "kind": "read", "input": { "path": "package.json" } }
{ "turnId": "t-1", "toolCallId": "c-1", "status": "completed", "output": "{ \"name\": \"demo\" }", "truncated": false, "blobKey": null }
```

`permission.requested` / `permission.resolved`: the turn blocks until the user
answers. Option `kind` is one of `allow_once`, `allow_always`, `reject_once`,
`reject_always`. `source` is `user` or `cancelled` (turn cancelled or session
stopped while waiting).

```json
{ "turnId": "t-1", "requestId": "p-1", "toolCallId": "c-2", "title": "Run `npm test`", "description": "The agent wants to execute a shell command.",
  "options": [ { "optionId": "allow", "label": "Allow", "kind": "allow_once" }, { "optionId": "deny", "label": "Deny", "kind": "reject_once" } ] }
{ "turnId": "t-1", "requestId": "p-1", "decision": "allow", "optionId": "allow", "source": "user" }
```

`agent.error`: an error from the agent or runner. `fatal: true` means the
driver cannot continue. Codes in use: `clone_failed` (the repository could not
be cloned; the session continues in an empty workspace), `driver_unavailable`
(unknown or not yet implemented driver, fatal), `driver_start_failed` (fatal),
`driver_error` (a turn failed), `runner_restarted` (the runner process restarted during a turn),
`codex_error` (a non-retried error reported by Codex),
`permission_mode_unavailable` (Claude Code could not be put in its Manual
permission mode at start, fatal) and `permission_mode_changed` (Claude Code
left Manual mode later; the driver is stopped, fatal). `event_too_large` (a driver event could not fit the
delivery limit even with every string shortened; it was dropped, and a
permission request in that case is denied). A fatal error stops the
driver and later prompts fail with `driver_unavailable`; it does not change
the session status. Known secret values in the free-form content of any
event (text, titles, outputs, tool inputs with their property names) are
replaced by `[redacted]` (runner and server); enum values and identifiers
are never rewritten.

```json
{
  "turnId": "t-1",
  "message": "Clone failed: repository not found",
  "code": "clone_failed",
  "fatal": true
}
```

`session.detached`: the runner's last event for a session after a
`session.detach` command.

```json
{ "reason": "stop_requested" }
```

`session.history_incomplete`: server written just before a terminal event
when events the runner still held may never arrive: a stop forced after the
detach deadline (`forced_stop`) or a crash (`crash`). Nothing is recovered;
history before it may have gaps the server cannot see.

```json
{
  "reason": "crash",
  "lastStoredSeq": 41,
  "message": "The sandbox crashed; events it had not sent yet are lost."
}
```

`session.stopped` / `session.crashed` / `session.failed`: terminal, server
written.

```json
{ "reason": "user" }
{ "reason": "oom_killed", "exitCode": 137, "oomKilled": true, "message": "Sandbox container was killed: out of memory" }
{ "reason": "provision_failed", "message": "No such image: orch-sandbox:local" }
```

## Runner ↔ server WebSocket

The runner connects to `ws(s)://<server>/api/runner` with
`Authorization: Bearer <runner token>` (one token per sandbox). Text frames,
one JSON message each, discriminated by `type`.

### Runner → server

`hello`: first frame after connecting. `lastSeq` is the highest seq the
runner holds for each session (0 if none yet).

```json
{
  "type": "hello",
  "protocolVersion": 1,
  "sandboxId": "3b4f…0001",
  "runnerVersion": "0.0.0",
  "sessions": [{ "sessionId": "0190…2e5f", "lastSeq": 42 }]
}
```

`events`: 1 to 500 consecutive events of one session, in seq order. Runners
plan frames by encoded size (about 1 MiB, see `planEventFrames`); the server
refuses frames over 8 MiB. Before an event is written, the runner shortens
every string of a driver event above 16 Mi characters (marked
`[truncated by the runner]`, and `truncated: true` where the payload has that
flag), and more if the serialised event would still exceed what chunks can
carry (about 128 MiB of UTF-8). Cuts never split a surrogate pair. A `tool.result` must not carry a `blobKey`: only the
server creates blob references (a runner-supplied one closes the connection
with `protocol_error`).

```json
{
  "type": "events",
  "sessionId": "0190…2e5f",
  "events": [
    {
      "seq": 43,
      "type": "assistant.delta",
      "payload": { "turnId": "t-1", "messageId": "m-1", "text": "Done." },
      "ts": "2026-12-10T22:00:01.000Z"
    }
  ]
}
```

`event.chunk`: one part of a single event too large for one frame. Parts
`index` 0 to `count - 1` of the event's JSON text are sent in order, with no
other frame of that session in between; the server joins them and ingests the
event like any other. A part out of order closes the connection.

```json
{
  "type": "event.chunk",
  "sessionId": "0190…2e5f",
  "seq": 44,
  "index": 0,
  "count": 12,
  "data": "{\"seq\":44,\"type\":\"tool.result\",…"
}
```

`command.ack`: the runner persisted the command id and will act on it (or had
already). `command.reject`: the command cannot be applied (for example unknown
session); it is not resent.

```json
{ "type": "command.ack", "commandId": "6f1c…" }
{ "type": "command.reject", "commandId": "6f1c…", "message": "Unknown session" }
```

### Server → runner

`welcome`: answer to `hello`. `acked` gives the highest stored seq per session
attached to the sandbox: the runner resends everything after it. `closed`
lists sessions the server considers terminal: the runner drops them.

```json
{
  "type": "welcome",
  "protocolVersion": 1,
  "sandboxId": "3b4f…0001",
  "acked": [{ "sessionId": "0190…2e5f", "lastSeq": 40 }],
  "closed": []
}
```

`ack`: every event with `seq <= upToSeq` is stored (cumulative).

```json
{ "type": "ack", "sessionId": "0190…2e5f", "upToSeq": 43 }
```

`command`: a runner command (below). Resent on every connection until acked.

`session.closed`: the server will not accept more events for the session.

```json
{ "type": "session.closed", "sessionId": "0190…2e5f", "reason": "session is stopped" }
```

`error`: a protocol error; the server closes the socket after it.

```json
{ "type": "error", "code": "unauthorized", "message": "Invalid runner token" }
```

### Runner commands

Every command has `commandId`, `sessionId` and `kind`.

| Kind                 | Extra fields                           | Effect                                                                                 |
| -------------------- | -------------------------------------- | -------------------------------------------------------------------------------------- |
| `session.attach`     | `name`, `driver`, `repoUrl`, `nextSeq` | Prepare workspace, start driver, emit `session.ready`. Use `nextSeq` as the first seq. |
| `session.prompt`     | `text`                                 | Emit `user.message`, run a turn. Queued if a turn is running.                          |
| `session.permission` | `requestId`, `decision`, `optionId`    | Resolve a pending permission request (see `choosePermissionOption`).                   |
| `session.cancel`     | (none)                                 | Cancel the running turn (`turn.completed` with `cancelled`).                           |
| `session.detach`     | `reason`                               | Cancel, close the driver, emit `session.detached`.                                     |

Permission answers follow one rule everywhere (`choosePermissionOption`): an
explicit `optionId` must exist and agree with `decision`, otherwise the answer
is a deny. With `optionId: null`, a one-time option (`allow_once` or
`reject_once`) is chosen when the request offers one, else the first option of
the decided kind.

```json
{ "type": "command", "command": { "kind": "session.attach", "commandId": "6f1c…", "sessionId": "0190…2e5f",
  "name": "Fix login bug", "driver": "fake", "repoUrl": null, "nextSeq": 2 } }
{ "type": "command", "command": { "kind": "session.prompt", "commandId": "7a2d…", "sessionId": "0190…2e5f", "text": "Add a health check" } }
{ "type": "command", "command": { "kind": "session.permission", "commandId": "8b3e…", "sessionId": "0190…2e5f", "requestId": "p-1", "decision": "deny", "optionId": null } }
{ "type": "command", "command": { "kind": "session.cancel", "commandId": "9c4f…", "sessionId": "0190…2e5f" } }
{ "type": "command", "command": { "kind": "session.detach", "commandId": "ad50…", "sessionId": "0190…2e5f", "reason": "stop_requested" } }
```

### Resend rules

1. The runner appends an event to its on-disk buffer before sending it. If
   the append fails, the runner stops that session's runtime instead of going
   on without the event.
2. The server inserts new events, commits, then sends `ack`. An identical
   resend of a stored event is ignored; a different event at a stored seq is
   refused with the error `seq_conflict` and the connection is closed.
3. After any reconnect, the runner resends every buffered event with
   `seq > welcome.acked[sessionId]`, in order, before new ones.
4. Only the current connection of a sandbox may write events or ack commands:
   when a new connection replaces an older one, messages still queued from
   the older one are dropped (one server instance).
5. Commands are resent on every connection until `command.ack` or
   `command.reject`; the runner ignores command ids it remembers having
   processed (the last 1,000 only). A command is not resent within one
   connection, so a lost wake-up can delay it until the next reconnection.

These rules give one ordered, duplicate-free history while the runner's disk
and volume are healthy. They do not recover events lost to a crash or a
forced stop (a `session.history_incomplete` marker records the possibility)
or to a lost or corrupt runner volume.

## REST API

All routes are under `/api`. JSON bodies; errors are
`{ "statusCode": 400, "error": "Bad Request", "message": "..." }`. All routes
except login and health require the session cookie.

| Method and path                                  | Body                                | Response                                                                      |
| ------------------------------------------------ | ----------------------------------- | ----------------------------------------------------------------------------- |
| `GET /api/health`                                |                                     | `{ "status": "ok" }`                                                          |
| `POST /api/auth/login`                           | `{ email, password }`               | `Me`, sets the cookie                                                         |
| `POST /api/auth/logout`                          |                                     | 204                                                                           |
| `GET /api/auth/me`                               |                                     | `Me`                                                                          |
| `GET /api/drivers`                               |                                     | `DriverInfo[]`: `{ id, available, reason }` per driver                        |
| `GET /api/sessions`                              |                                     | `SessionSummary[]`                                                            |
| `POST /api/sessions`                             | `{ name, repoUrl?, driver? }`       | 201 `SessionDetail`                                                           |
| `GET /api/sessions/:id`                          |                                     | `SessionDetail`                                                               |
| `GET /api/sessions/:id/events?after=0&limit=500` |                                     | `EventsPage`                                                                  |
| `GET /api/sessions/:id/stream`                   | `Last-Event-ID` header or `?after=` | SSE                                                                           |
| `POST /api/sessions/:id/prompts`                 | `{ text }`                          | 202 `{ commandId }`                                                           |
| `POST /api/sessions/:id/permissions/:requestId`  | `{ decision, optionId? }`           | 202 `{ commandId }`; 409 when `optionId` is unknown or contradicts `decision` |
| `POST /api/sessions/:id/cancel`                  |                                     | 202 `{ commandId }`                                                           |
| `POST /api/sessions/:id/stop`                    |                                     | 202 `SessionDetail`                                                           |
| `DELETE /api/sessions/:id`                       |                                     | 204 (stopped sessions only; removes the volume)                               |
| `GET /api/sandboxes/:id`                         |                                     | `SandboxSummary`                                                              |

Example `SessionDetail`:

```json
{
  "id": "0190…2e5f",
  "name": "Fix login bug",
  "status": "running",
  "driver": "fake",
  "repoUrl": null,
  "sandboxId": "3b4f…0001",
  "lastSeq": 12,
  "createdAt": "2026-12-10T22:00:00.000Z",
  "updatedAt": "2026-12-10T22:00:05.000Z",
  "sandbox": {
    "id": "3b4f…0001",
    "status": "running",
    "provider": "docker",
    "providerRef": "orch-sbx-3b4f6a1d0000",
    "runnerConnected": true,
    "statusReason": null,
    "createdAt": "…",
    "updatedAt": "…"
  }
}
```

## Server-sent events

`GET /api/sessions/:id/stream` streams `text/event-stream`:

```
event: status
data: {"id":"0190…2e5f","status":"running", … SessionDetail …}

id: 13
event: session-event
data: {"seq":13,"type":"assistant.delta","payload":{…},"ts":"…"}

: keep-alive
```

- `session-event` frames have `id: <seq>`. A client that reconnects with
  `Last-Event-ID: 13` (browsers do this automatically) or `?after=13` gets
  every event with `seq > 13`, then live events.
- `status` frames carry a `SessionDetail` snapshot, sent on connect and on
  every change; they have no id and are not replayed.
- A comment line is sent every 15 s to keep proxies from closing the stream.
