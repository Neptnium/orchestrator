# Protocol reference

The source of truth is `packages/protocol/src` (zod schemas); this document
mirrors it. Every frame and body is JSON. Identifiers named `*Id` that are
entity ids (`sessionId`, `sandboxId`, `commandId`) are UUIDs; ids chosen by a
runner or driver (`turnId`, `messageId`, `toolCallId`, `requestId`,
`optionId`, `planId`, `taskId`, `meterId`) are opaque non-empty strings.

Protocol version: `1` (`PROTOCOL_VERSION`).

## Compatibility rules

`session_events` is append-only, and the server and the runners in existing
sandboxes can run different versions, so the protocol only grows:

- A field added to an existing **event payload** is optional (absent means
  its documented default). It never gets a schema default: the server
  compares a resent event with the stored JSON as is (resend rule 2), and a
  default would make an event stored before the field existed differ from
  its parsed resend (a false `seq_conflict`).
- A field added to a **runner command or message** is optional too. A new
  command kind, or a new command field an older runner would mishandle, is
  sent only to runners that announce the matching capability in `hello`
  (see "Capabilities").
- A field added to a **REST request or response** has a schema default:
  older clients omit it, and a client parsing an older server's answer gets
  the default. Servers always send every field.
- Stored events are served as stored: consumers parse them with the
  protocol schemas and treat an absent optional field as its default.
- A new event type is deployed to the server before any runner writes it
  (a server refuses types it does not know).

`packages/protocol/test/fixtures` keeps events, commands and bodies in their
earlier shape; `compat.test.ts` checks that they keep parsing, and that
parsing an earlier event adds nothing to it.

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
| `session.configured`         | runner | unchanged                              |
| `agent.models`               | runner | unchanged                              |
| `workspace.cloning`          | runner | unchanged                              |
| `workspace.ready`            | runner | unchanged                              |
| `user.message`               | runner | unchanged                              |
| `prompt.cancelled`           | runner | unchanged                              |
| `turn.started`               | runner | running                                |
| `assistant.delta`            | runner | unchanged                              |
| `reasoning.delta`            | runner | unchanged                              |
| `tool.call`                  | runner | unchanged                              |
| `tool.result`                | runner | unchanged                              |
| `tool.updated`               | runner | unchanged                              |
| `plan.updated`               | runner | unchanged                              |
| `task.started`               | runner | unchanged                              |
| `task.updated`               | runner | unchanged                              |
| `task.ended`                 | runner | unchanged                              |
| `files.changed`              | runner | unchanged                              |
| `usage.updated`              | runner | unchanged                              |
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

The writer of an event also assigns its `seq`: the server for server events
(it writes only while no runner owns the session), the runner for the
others, as for every runner event. The activity state the sidebar shows is
projected alongside the status, see "Session metadata".

### Payload examples

`session.created`: the session exists and has a sandbox. Always seq 1.

```json
{
  "name": "Fix login bug",
  "repoUrl": "https://github.com/octocat/Hello-World.git",
  "driver": "fake",
  "sandboxId": "3b4f6a1d-0000-4000-8000-000000000001",
  "model": "opus",
  "effort": null,
  "approvalMode": "auto"
}
```

`model`, `effort` and `approvalMode` are optional (added with the composer):
the agent settings asked at creation. Absent or `null` model or effort: the
driver's default; absent approval mode: `approve_for_me`. Events written
before they existed have none of them.

`session.configured` (runner, seq from the runner): the runner applied a
`session.configure` command. The payload is the whole configuration from
now on. The approval mode applies to permission requests raised after this
event (a request already waiting stays waiting); model and effort apply
from the next `turn.started` (a running turn keeps its own). A driver that
then cannot use the model reports a non-fatal `agent.error` with code
`model_unavailable` and keeps its previous model.

```json
{ "commandId": "8b3e…", "model": "opus", "effort": "xhigh", "approvalMode": "auto" }
```

`agent.models` (runner, seq from the runner): the models the driver really
offers, written after `session.ready` and again whenever the list changes.
The server keeps the last report per driver; `GET /api/drivers` lists it
instead of its static fallback (`modelsSource: "reported"`).
`currentModelId` is the model the session runs now (its choice, or what
the default resolved to), or `null` when the driver does not say.

```json
{
  "driver": "claude-code",
  "models": [
    {
      "id": "opus",
      "label": "Opus 5.5",
      "isDefault": true,
      "supportedEfforts": ["low", "medium", "high", "xhigh"]
    },
    { "id": "sonnet", "label": "Sonnet 5.5", "isDefault": false, "supportedEfforts": [] }
  ],
  "currentModelId": "opus"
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
the `POST /api/sessions/:id/prompts` response. The prompt is now **queued**
(see "Prompt queue"). `attachments` (optional, added with the composer) are
the files attached to the prompt, copied from the command; absent: none.

```json
{ "commandId": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f", "text": "Add a health check" }
{ "commandId": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f", "text": "Plot this trace",
  "attachments": [ { "id": "5d1e…", "name": "trace.csv", "mediaType": "text/csv", "size": 2048 } ] }
```

`prompt.cancelled` (runner, seq from the runner): a queued prompt was
dropped before its turn started: on the user's request (`user`, after a
`session.cancel_prompt` command) or because the session was detached with
prompts still queued (`detached`, written before `session.detached`).

```json
{ "commandId": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f", "reason": "user" }
```

`turn.started` / `turn.completed`: a turn's boundaries. `stopReason` is one of
`end_turn`, `cancelled`, `max_tokens`, `refusal`, `error`; `usage` may be
`null`. `turn.started` takes the prompt out of the queue; its `commandId`
(optional, added with the composer) names the prompt. Events written before
it existed have none: prompts then started in `user.message` order.

```json
{ "turnId": "t-1", "commandId": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f" }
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

Optional detail fields (added with the rich timeline; absent: none or not
known): `tool.call` takes `command` (the shell command of an `execute`
tool), `description` (the agent's short description of the call, such as
Claude Code's Bash `description`) and `paths` (`{ path, line }`, the files
the call touches as the agent reported them, absolute or relative to the
workdir; at most 100). `tool.result` takes `exitCode` (of a command) and
`files` (`{ path, added, removed }`, lines the tool wrote per file, `null`
when unknown; at most 100). `name` is the agent's own tool name (`Write`,
`Bash`, `commandExecution`).

```json
{ "turnId": "t-1", "toolCallId": "c-2", "name": "Bash", "title": "ao session ls --project cctf-2", "kind": "execute",
  "input": { "command": "ao session ls --project cctf-2", "description": "List sessions" },
  "command": "ao session ls --project cctf-2", "description": "List sessions" }
{ "turnId": "t-1", "toolCallId": "c-2", "status": "completed", "output": "SESSION  BRANCH …", "truncated": false, "blobKey": null, "exitCode": 0 }
```

`tool.updated` (runner): a running tool's display changed. Absent fields
keep their value, a present one replaces it: `title`, `input`, `command`,
`description`, `paths`. The kind never changes (approval modes decide by
the kind of the `tool.call`). Claude Code's first `tool.call` for a file
write carries the adapter's placeholder title ("Preparing file…"); the
real one arrives in a later ACP `tool_call_update`, written as:

```json
{
  "turnId": "t-1",
  "toolCallId": "c-1",
  "title": "Write r5.md",
  "paths": [{ "path": "/tmp/cctf-iot.zEx8/r5.md", "line": null }]
}
```

`plan.updated` (runner): the agent's plan, whole. It replaces the plan
with the same `planId`; empty `entries` remove it. Step `status` is
`pending`, `in_progress` or `completed`; `priority` (`high`, `medium`,
`low`) is `null` when the driver reports none; `explanation` is Codex's
note about the plan, or `null`. `turnId` is `null` for an update outside a
turn. A driver with a single unnamed plan uses `planId` `plan`
(`DEFAULT_PLAN_ID`).

```json
{
  "turnId": "t-1",
  "planId": "plan",
  "explanation": null,
  "entries": [
    { "content": "Scaffold challenge directory", "status": "completed", "priority": "medium" },
    { "content": "Build the container image", "status": "in_progress", "priority": "medium" }
  ]
}
```

`task.started` / `task.updated` / `task.ended` (runner): a task the agent
left running in the background (see "Background tasks"). `kind` is
`shell`, `agent`, `monitor`, `workflow` or `other`; `command` is set for a
`shell` task. `task.updated` changes `title` or `summary` (the latest
progress line; `null` clears it). `task.ended.status` is `completed`,
`failed`, `stopped` or `lost` (the runner can no longer follow it);
`commandId` names the `session.stop_task` that stopped it, or is `null`.

```json
{ "taskId": "bg-1", "turnId": "t-1", "toolCallId": "c-3", "kind": "shell", "title": "Wait until every PR #95 check reaches a final state", "command": "gh pr checks 95 --watch", "canStop": true }
{ "taskId": "bg-1", "summary": "3 of 5 checks done" }
{ "taskId": "bg-1", "status": "stopped", "exitCode": null, "summary": null, "commandId": "9e6b…" }
```

`files.changed` (runner): the files the turn changed (see "Files changed"),
written just before `turn.completed` when at least one file changed.
`change` is `added`, `modified`, `deleted` or `renamed` (`previousPath` set);
line counts are `null` for binary files. At most 500 files are listed;
`totalFiles`, `linesAdded` and `linesRemoved` count all of them.

```json
{
  "turnId": "t-1",
  "totalFiles": 2,
  "linesAdded": 4,
  "linesRemoved": 1,
  "files": [
    {
      "path": "osint_multi_speed-trap_qr/challenge.toml",
      "change": "modified",
      "previousPath": null,
      "added": 3,
      "removed": 0
    },
    {
      "path": "osint_multi_speed-trap_qr/README.2.md",
      "change": "modified",
      "previousPath": null,
      "added": 1,
      "removed": 1
    }
  ]
}
```

`usage.updated` (runner): the agent account's usage as the driver reports
it, whole (see "Usage meters"), written whenever it differs from the last
one written for the session. Every value is explicit: `null` means the
driver did not report it.

```json
{
  "driver": "claude-code",
  "accountLabel": "you@example.com",
  "planLabel": "Claude Max",
  "meters": [
    {
      "meterId": "seven_day",
      "label": "Weekly limit",
      "model": null,
      "windowSeconds": 604800,
      "usedPercent": 10,
      "resetsAt": "2026-12-18T19:00:00.000Z",
      "status": "ok"
    },
    {
      "meterId": "seven_day_fable",
      "label": "Fable weekly",
      "model": "Fable",
      "windowSeconds": 604800,
      "usedPercent": 5,
      "resetsAt": "2026-12-18T19:00:00.000Z",
      "status": null
    }
  ]
}
```

`permission.requested` / `permission.resolved`: the turn blocks until the user
answers. Option `kind` is one of `allow_once`, `allow_always`, `reject_once`,
`reject_always`. `source` is `user`, `approval_mode` (allowed by the
session's approval mode at once, see "Approval modes"; added with the
composer) or `cancelled` (turn cancelled or session stopped while waiting).
A request resolved by the approval mode is still written, followed at once
by its `permission.resolved`, so the history shows what ran without asking.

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
permission request in that case is denied). `attachment_unavailable` (an
attachment of the prompt could not be downloaded or failed its check; the
turn ends with `error` without running the agent, see "Attachments"). A fatal error stops the
driver and later prompts fail with `driver_unavailable`; it does not change
the session status. Known secret values in the free-form content of any
event (text, titles, outputs, tool inputs with their property names) are
replaced by `[redacted]` (runner and server); enum values and identifiers
are never rewritten. A string with a maximum length (attachment names,
model ids and labels) is cut back to that length after redaction, since
`[redacted]` can be longer than the secret, so a redacted event always stays
valid. An attachment media type that contains a secret becomes
`application/octet-stream` (`REDACTED_MEDIA_TYPE`). Timestamps and SHA-256
digests are kept as they are. A workspace path is never rewritten (it would
no longer name its file): a `files.changed` entry whose path or previous
path holds a secret is left out, and only the totals still count it.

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
  "sessions": [{ "sessionId": "0190…2e5f", "lastSeq": 42 }],
  "capabilities": ["session.configure", "session.cancel_prompt"]
}
```

`capabilities` (optional) lists the features the runner supports, see
"Capabilities"; absent: none. Unknown values are ignored.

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

`workspace.response`: the answer to a `workspace.request` (see "Workspace
RPC"), echoing its `requestId`: `result` is `{ status: "ok", response }`
or `{ status: "error", error: { code, message } }`.

```json
{
  "type": "workspace.response",
  "requestId": "5d1e…",
  "sessionId": "0190…2e5f",
  "result": {
    "status": "ok",
    "response": {
      "op": "list",
      "path": "",
      "truncated": false,
      "entries": [{ "name": "IDEAS.md", "type": "file", "size": 812, "git": "new" }]
    }
  }
}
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

`workspace.request`: asks for a directory listing, a file or the git
summary of a session's workspace (see "Workspace RPC"). Sent only to a
runner that announced `workspace.rpc`; never stored nor resent.

```json
{
  "type": "workspace.request",
  "requestId": "5d1e…",
  "sessionId": "0190…2e5f",
  "request": { "op": "read", "path": "README.md", "maxBytes": 524288 }
}
```

### Runner commands

Every command has `commandId`, `sessionId` and `kind`.

| Kind                    | Extra fields                                                                       | Effect                                                                                                                                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session.attach`        | `name`, `driver`, `repoUrl`, `nextSeq`; optional `model`, `effort`, `approvalMode` | Prepare workspace, start driver with these settings, emit `session.ready`. Use `nextSeq` as the first seq.                                                                                   |
| `session.prompt`        | `text`; optional `attachments`                                                     | Emit `user.message` (the prompt is queued), run its turn when the previous ones ended.                                                                                                       |
| `session.permission`    | `requestId`, `decision`, `optionId`                                                | Resolve a pending permission request (see `choosePermissionOption`).                                                                                                                         |
| `session.cancel`        | (none)                                                                             | Cancel the running turn only. Queued prompts stay queued and the next one starts after the turn ends.                                                                                        |
| `session.cancel_prompt` | `promptCommandId`                                                                  | Drop a queued prompt (`prompt.cancelled`, reason `user`). Rejected when its turn started or it is unknown.                                                                                   |
| `session.configure`     | optional `model`, `effort`, `approvalMode`                                         | Change the agent settings (absent: unchanged, `null`: default), emit `session.configured`.                                                                                                   |
| `session.detach`        | `reason`                                                                           | Abort startup or cancel the turn, drop queued prompts (`prompt.cancelled`, reason `detached`, from runners with `session.cancel_prompt`), close the driver and emit `session.detached` last. |
| `session.stop_task`     | `taskId`                                                                           | Stop a running background task (`task.ended`, status `stopped`, naming the command). Rejected when unknown, ended or not stoppable.                                                          |

When a `session.cancel` exceeds the runner's cancellation grace period,
the runner reports fatal `agent.error` (`driver_cancel_timeout`), closes
the driver and then emits `turn.completed` with `error`. The session's
activity is `failed`. Later prompts report `driver_unavailable` until
restart recovery starts the driver again. See the [runner configuration](../apps/runner/README.md#configuration)
for startup and shutdown deadlines. Detach uses a separate, shorter default
grace because the runner closes the driver after detaching.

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
{ "type": "command", "command": { "kind": "session.cancel_prompt", "commandId": "9d5a…", "sessionId": "0190…2e5f", "promptCommandId": "7a2d…" } }
{ "type": "command", "command": { "kind": "session.configure", "commandId": "9e6b…", "sessionId": "0190…2e5f", "effort": "xhigh" } }
{ "type": "command", "command": { "kind": "session.detach", "commandId": "ad50…", "sessionId": "0190…2e5f", "reason": "stop_requested" } }
{ "type": "command", "command": { "kind": "session.stop_task", "commandId": "9e6b…", "sessionId": "0190…2e5f", "taskId": "bg-1" } }
```

### Capabilities

A runner lists what it supports in `hello.capabilities`
(`RUNNER_CAPABILITIES`). The server sends a command an older runner would
not understand only to a runner that announced its capability (an older
runner fails to parse an unknown command kind, and the command would be
resent on every connection):

| Capability              | Means the runner                                                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `session.configure`     | handles `session.configure`, writes `session.configured`, and starts with the agent settings of `session.attach` |
| `session.cancel_prompt` | handles `session.cancel_prompt` and writes `prompt.cancelled`                                                    |
| `prompt.attachments`    | handles `attachments` on `session.prompt`, downloading and checking their bytes (see "Attachments")              |
| `approval_modes`        | applies the session's approval mode to permission requests (`decideApproval`)                                    |
| `agent.models`          | writes `agent.models`                                                                                            |
| `plan.updated`          | writes `plan.updated`                                                                                            |
| `tool.updated`          | writes `tool.updated`, and the detail fields of `tool.call` and `tool.result` its driver knows                   |
| `tasks`                 | writes `task.started`, `task.updated`, `task.ended`, and handles `session.stop_task`                             |
| `files.changed`         | writes `files.changed` at the end of turns                                                                       |
| `usage.updated`         | writes `usage.updated` when its driver reports usage                                                             |
| `workspace.rpc`         | answers `workspace.request`                                                                                      |

The current runner announces none, and rejects (`command.reject`)
`session.configure`, `session.cancel_prompt` and `session.stop_task` if it
receives them, so a stray one is not resent forever. Event-only
capabilities tell the UI whether a missing event means "not yet" or "this
runner never writes it" (for example: usage unknown).

### Resend rules

1. The runner appends an event to its on-disk buffer before sending it. If
   the append fails, the runner stops that session's runtime instead of going
   on without the event.
2. The server inserts new events, commits, then sends `ack`. An identical
   resend of a stored event is ignored; a different event at a stored seq is
   refused with the error `seq_conflict` and the connection is closed.
3. After any reconnect, the runner resends every buffered event with
   `seq > welcome.acked[sessionId]`, in order, before new ones. The sender
   reads the event log incrementally and pauses event frames whenever the
   WebSocket has at least 4 MiB buffered. A frame queued below that threshold
   can carry it over by up to one frame. The sender resumes as the socket
   drains, independently of event acks. An event interrupted mid-chunk is
   resent starting at chunk index 0 if it is above the welcome watermark.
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

Login returns `429 Too Many Requests` with `Retry-After: 60` after five
admitted attempts per case-insensitive email in a fixed 60-second window.
The quota applies before password verification, including for unknown emails.
A server with four password checks in flight returns `429` with
`Retry-After: 1` and leaves the email quota available for a retry.

Bodies extended with the projects, board and composer contracts (servers
of this version accept the new fields and ignore them until the PR named in
"Planned routes" implements them):

- `POST /api/sessions` (`CreateSessionRequest`) also takes `projectId`,
  `role` (default `worker`), `title`, `parentSessionId`, `model`, `effort`
  (null: default) and `approvalMode` (default `approve_for_me`).
- `POST /api/sessions/:id/prompts` (`PromptRequest`) also takes
  `attachmentIds` (default `[]`, at most 10, no duplicates).
- `GET /api/drivers` (`DriverInfo`) also returns `models` and
  `modelsSource` (see "Driver catalog"); today `[]` and `static`.
- `SessionSummary` and `SessionDetail` also return the session metadata
  (see "Session metadata"); today with their defaults, the activity derived
  from the status alone and `lastActivityAt` equal to `updatedAt`.

### Planned routes

Contracts defined in `packages/protocol`; each is implemented by a later
pull request.

| Method and path                                          | Body                                 | Response                                                      |
| -------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------- |
| `GET /api/projects`                                      |                                      | `Project[]` (`ProjectListSchema`), by name                    |
| `POST /api/projects`                                     | `CreateProjectRequest`               | 201 `Project`                                                 |
| `GET /api/projects/:id`                                  |                                      | `Project`                                                     |
| `PATCH /api/projects/:id`                                | `UpdateProjectRequest`               | `Project`                                                     |
| `GET /api/projects/:id/board`                            |                                      | `Board` (`buildBoard`)                                        |
| `GET /api/projects/:scope/stream`                        |                                      | SSE, see "Project stream"; `:scope` is a project id or `none` |
| `GET /api/sessions?projectId=&archived=`                 | query: `SessionListQuery`            | `SessionSummary[]`                                            |
| `PATCH /api/sessions/:id`                                | `UpdateSessionRequest`               | `SessionDetail`                                               |
| `POST /api/sessions/:id/config`                          | `SessionConfigRequest`               | 202 `{ commandId }` (`session.configure`)                     |
| `DELETE /api/sessions/:id/prompts/:commandId`            |                                      | 202 `{ commandId }`; 409 when the prompt is not queued        |
| `POST /api/attachments`                                  | the file's bytes (see "Attachments") | 201 `AttachmentRef`                                           |
| `GET /api/sessions/:id/workspace/tree?path=`             | query: `WorkspaceTreeQuery`          | `WorkspaceListing`, see "Workspace RPC"                       |
| `GET /api/sessions/:id/workspace/file?path=`             | query: `WorkspaceFileQuery`          | `WorkspaceFile`                                               |
| `GET /api/sessions/:id/workspace/git`                    |                                      | `WorkspaceGitSummary`                                         |
| `POST /api/sessions/:id/tasks/:taskId/stop`              |                                      | 202 `{ commandId }` (`session.stop_task`); 409, see below     |
| `GET /api/usage`                                         |                                      | `UsageReport[]`: the last `usage.updated` per driver          |
| `GET /api/runner/sessions/:id/attachments/:attachmentId` | runner token (see "Attachments")     | the attachment's bytes, for runners only                      |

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
  "projectId": null,
  "role": "worker",
  "title": null,
  "branch": null,
  "parentSessionId": null,
  "pinnedAt": null,
  "archivedAt": null,
  "model": null,
  "effort": null,
  "approvalMode": "approve_for_me",
  "activity": "working",
  "lastActivityAt": "2026-12-10T22:00:05.000Z",
  "pullRequest": null,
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
- The server reads one page of up to 500 events from Postgres at a time.
  When the response buffer fills, the server waits for it to drain before
  writing another frame or reading another page. After 30 s without drain,
  it closes the connection so the client can reconnect from its last event id.
- `status` frames carry a `SessionDetail` snapshot on connect and after
  changes. Updates are coalesced during bursts and while the response is
  blocked. Status frames have no id and are not replayed.
- A comment line is sent every 15 s when the stream is idle to keep proxies
  from closing it.
- The server revalidates the login session before each page of events and
  status snapshot, and once a second while idle. It ends the response within
  two seconds of revocation or expiry under normal event-loop scheduling.
  A reconnect with the revoked or expired cookie returns 401.

## Projects

A project is a repository and its settings (`packages/protocol/src/projects.ts`).
Sessions belong to a project, or to none (project-less chats).

```json
{
  "id": "7c1d…",
  "name": "cctf-2",
  "repoUrl": "https://github.com/octocat/Hello-World.git",
  "defaultBranch": "main",
  "branchPrefix": "orch",
  "color": "#7b61ff",
  "initial": "c",
  "settings": {},
  "createdAt": "2026-12-10T22:00:00.000Z",
  "updatedAt": "2026-12-10T22:00:00.000Z",
  "archivedAt": null
}
```

- `CreateProjectRequest`: `name` and `repoUrl` (public `https`, as for
  sessions) are required. Without `defaultBranch` the server reads the
  repository's `HEAD` and uses `main` when it cannot. `branchPrefix`
  defaults to `orch` (`DEFAULT_BRANCH_PREFIX`); `color` and `initial`
  default to `defaultProjectColor(name)` and `projectInitial(name)`.
- `UpdateProjectRequest`: any of `name`, `defaultBranch`, `branchPrefix`,
  `color`, `initial`, `archived` (sets or clears `archivedAt`), at least
  one. The repository never changes: create another project.
- Worker branches are `<branchPrefix>/<slug>/root` (`workerBranchName`),
  where the slug comes from the session name (`sessionSlug`: `Fix login
(v2)` gives `fix-login-v2`). The server makes the slug unique in the
  project (`elf-run`, `elf-run-2`). `root` leaves room for sibling branches
  of the same worker.
- `settings` is the extension point for the agents per role, scripts,
  environment and cues: a later protocol change adds them as optional
  fields, so a stored `{}` keeps parsing.
- A project scope (`ProjectScopeSchema`) is a project id or `none` (the
  project-less sessions), in `GET /api/sessions?projectId=` and the project
  stream path.

## Session metadata

Fields of `SessionSummary` added for the sidebar, the board and the
composer. Every one has a default, so an older server's answer still
parses.

| Field             | Default          | Meaning                                                                                      |
| ----------------- | ---------------- | -------------------------------------------------------------------------------------------- |
| `projectId`       | `null`           | Project, or null for a project-less chat                                                     |
| `role`            | `worker`         | `worker`, `orchestrator` or `reviewer`                                                       |
| `title`           | `null`           | Display title; null shows `name` (`sessionDisplayTitle`). `name` stays short: it is the slug |
| `branch`          | `null`           | Worker branch, once the server created it                                                    |
| `parentSessionId` | `null`           | The orchestrator session that spawned this one                                               |
| `pinnedAt`        | `null`           | Set by `PATCH { pinned: true }`                                                              |
| `archivedAt`      | `null`           | Set by `PATCH { archived: true }`; archiving does not stop the session                       |
| `model`           | `null`           | Model id; null is the driver's default                                                       |
| `effort`          | `null`           | `low`, `medium`, `high`, `xhigh`; null is "Default"                                          |
| `approvalMode`    | `approve_for_me` | See "Approval modes"                                                                         |
| `activity`        | `idle`           | Sidebar state, below                                                                         |
| `lastActivityAt`  | `null`           | `ts` of the last event, or time of the last status change; null only from older servers      |
| `pullRequest`     | `null`           | `SessionPullRequest`, see "Board"                                                            |

`model`, `effort` and `approvalMode` are a projection of `session.created`
and `session.configured`, so the session shows a change once the runner
applied it.

### Activity

`activity` is projected like the status (`nextSessionActivity`), in the same
transaction as the event; a status set without an event (`stopping`, on a
stop request) applies with `event: null`. `foldSessionActivity` replays a
whole log, for backfills.

| Status               | Activity                                                                                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provisioning`       | `starting`; `failed` after a fatal `agent.error` (the driver could not start, so no `session.ready` follows), kept while still provisioning                |
| `running`            | `working`                                                                                                                                                  |
| `waiting_permission` | `needs_input`                                                                                                                                              |
| `ready`              | `failed` after a fatal `agent.error` or a `turn.completed` with `error`, until the next turn starts; `idle` after any other `turn.completed` and otherwise |
| `stopping`           | `stopping`                                                                                                                                                 |
| `stopped`            | `stopped`                                                                                                                                                  |
| `crashed`, `failed`  | `failed`                                                                                                                                                   |

The sidebar's green "ready" check is not an activity: it is the board state
of a worker whose pull request is ready (approved, checks passing, merged).
A sidebar row shows the board state of a worker on the board, and the
activity otherwise.

## Board

`packages/protocol/src/board.ts`. Four columns: `building`, `validating`,
`in_review`, `ready`. Only workers that are not archived are on the board:
orchestrator and reviewer sessions have their own views, archived sessions
are listed under "Archived sessions", project-less sessions have no board.
Stopped workers stay, so their pull requests stay visible.

The pull request inputs are minimal enums the full GitHub DTOs will reuse:

| Field               | Values                                                                                |
| ------------------- | ------------------------------------------------------------------------------------- |
| `state`             | `draft`, `open`, `closed` (unmerged), `merged`                                        |
| `checks`            | `none`, `pending`, `passing`, `failing`                                               |
| `review`            | `none` (no review needed), `required`, `approved`, `changes_requested`                |
| `mergeable`         | `unknown`, `mergeable`, `conflicting`                                                 |
| `autoFixInProgress` | an automatic fix (failing checks, conflicts or review comments) runs; default `false` |

The server maps the provider's review decision and the project's settings
to `review`: `none` only when the project needs no review.

**Stage** (`boardStageOf`), from the pull request alone: none, draft or
closed: `building`; merged: `ready`; open: `validating` when checks fail or
it conflicts, else `in_review` while checks run or a review is required or
asked changes, else `ready`.

**State** (`deriveBoardPlacement`), the first that applies:

1. `needs_input`: a permission request waits;
2. `failed`: the session or its last turn failed;
3. an automatic fix on an open or draft pull request: `fixing_ci` (checks
   failing), `fixing_conflicts`, `fixing_review` (changes requested), or
   `working` when the pull request shows none of them;
4. `working`, `starting`;
5. the pull request's own state (`pullRequestBoardState`): `merged`,
   `closed`, and when open: `checks_failed`, `not_mergeable`,
   `checks_running`, `changes_requested`, `awaiting_review`, `approved`, or
   with no review needed `checks_passing` (checks passed) or
   `ready_to_merge` (no checks);
6. `stopped` (stopping or stopped), else `idle`.

`BOARD_STATE_INFO` gives each state its label ("Fixing CI failures",
"Needs your input"…), colour family (`progress` blue, `fixing` pink,
`attention` orange, `success` green, `danger` red, `neutral` grey) and
whether it spins.

`GET /api/projects/:id/board` returns a `Board`, built by `buildBoard` from
the project's sessions (the web app rebuilds it the same way from the
project stream). Cards in a column are sorted by session creation time, so
they do not jump while sessions work.

```json
{
  "projectId": "7c1d…",
  "columns": [
    {
      "stage": "building",
      "cards": [
        {
          "sessionId": "0190…2e5f",
          "title": "OSINT easy : footing de l'elfe en GPX (elf-run)",
          "driver": "claude-code",
          "branch": "orch/elf-run/root",
          "pullRequest": null,
          "stage": "building",
          "state": "working",
          "updatedAt": "2026-12-10T22:00:05.000Z"
        }
      ]
    },
    { "stage": "validating", "cards": [] },
    { "stage": "in_review", "cards": [] },
    { "stage": "ready", "cards": [] }
  ]
}
```

## Project stream

`GET /api/projects/:scope/stream` (`text/event-stream`) keeps the sidebar and
the board live for one project, or for the project-less sessions with
`:scope` = `none`. The server-side EventBus still carries signals only
(`session.changed`, and a new `project.changed` with `{ projectId }`): on a
signal the server re-reads the rows from Postgres and sends the data.
Frames have no id and are never replayed: a reconnecting client gets a new
`snapshot`.

| Event             | Data                                                  | Sent                                                                                         |
| ----------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `snapshot`        | `{ project \| null, sessions, archivedSessionCount }` | first, on every connection; `sessions` are the scope's sessions that are not archived        |
| `project`         | `Project`                                             | the project changed                                                                          |
| `session`         | `{ session: SessionSummary, archivedSessionCount }`   | a session of the scope was created or changed; upsert by id, an archived one leaves the list |
| `session-removed` | `{ sessionId, archivedSessionCount }`                 | a session was deleted                                                                        |

The server sends at most one `session` frame per session per second
(`PROJECT_STREAM_COALESCE_MS`, keeping the last state), so a session
streaming events stays cheap and `lastActivityAt` may lag by up to a second.
A comment line every 15 s keeps proxies from closing the stream. The
sidebar opens the stream of the selected project and of `none` only (each
stream holds a connection).

## Composer

### Driver catalog

`DriverInfo.models` lists `AgentModel`s: `id` (passed to the driver),
`label`, `isDefault` (the model a `null` choice uses) and
`supportedEfforts`. Efforts are `low`, `medium`, `high`, `xhigh`; "Default"
is `null` everywhere. Until a runner reported the real list (`agent.models`)
the server returns its static fallback (`modelsSource: "static"`, possibly
empty); after, the last reported list (`"reported"`).

### Approval modes

How the runner treats a permission request (`decideApproval`, run in the
runner with the session's mode). It decides by the kind of the `tool.call`
the request names (`toolCallId`); a request without one, or naming a call
the runner has not seen, has no kind.

| Mode             | Composer label, description                | Allowed without asking                        |
| ---------------- | ------------------------------------------ | --------------------------------------------- |
| `approve_for_me` | Approve for me, "Asks before risky tools"  | `read`, `search`, `think`                     |
| `auto`           | Auto, "Runs safe tools, asks for the rest" | also `edit`, `move` (workspace, git can undo) |
| `auto_approve`   | Auto-approve, "Never asks"                 | every kind, and requests without a kind       |

An allowed request goes through `choosePermissionOption` with its
`allow_once` option, so a mode never grants more than the one action; a
request without an `allow_once` option is asked whatever the mode, since a
lasting grant would outlive a later, stricter mode. A mode never denies by
itself. Allowed requests are recorded as `permission.requested` followed
at once by `permission.resolved` with source `approval_mode`.

### Changing settings on a running session

`POST /api/sessions/:id/config` with any of `model`, `effort`,
`approvalMode` (absent: unchanged; `null` model or effort: default) queues a
`session.configure` command; the runner answers with `session.configured`.
The driver cannot change on a running session.

### Prompt queue

A prompt is queued from its `user.message` until the `turn.started` naming
it (`commandId`), or until a `prompt.cancelled`. Older logs without
`turn.started.commandId` start prompts in `user.message` order.
`session.detached` and terminal events empty the queue. `queuedPrompts`
computes the queue from the events; the composer shows it, and while a turn
runs its placeholder reads "Next message you send will be queued".
`DELETE /api/sessions/:id/prompts/:commandId` drops a queued prompt
(`session.cancel_prompt`).

### Cancelling the current turn

`POST /api/sessions/:id/cancel` (existing, `session.cancel`) cancels the
running turn without stopping the session: `turn.completed` with
`cancelled`, any waiting permission request resolved with source
`cancelled`. Queued prompts stay queued, and the next one starts. The
composer's stop button uses it.

### Attachments

`AttachmentRef` is `{ id, name, mediaType, size, sha256 }`: `id` assigned by
the server, `name` for display only (no path), `mediaType` a lowercase
`type/subtype` without parameters, `size` in bytes (at most 25 MiB, 10
files per prompt), `sha256` the lowercase hexadecimal SHA-256 of the bytes,
computed by the server at upload (optional in the schema only so that
references written before it keep parsing; a server that stores
attachments always sets it). Upload is `POST /api/attachments` with the file's bytes
(the bytes go to the BlobStore; the server derives name and media type from
the request and normalizes them). A prompt names uploaded files by id
(`attachmentIds`); the server checks they belong to the user and copies the
references into `session.prompt.attachments`, which the runner copies into
`user.message.attachments`. A media type that contains a known secret is
replaced by `application/octet-stream`, and a redacted name is cut back to
255 characters (see "Payload examples", `agent.error`), so the event stays
valid. Event redaction keeps `sha256` as it is.

#### Downloading the bytes (runner)

A runner fetches the bytes of an attachment over HTTP, authenticated with
its runner token, not over the WebSocket:

```
GET /api/runner/sessions/:sessionId/attachments/:attachmentId     (runnerAttachmentPath)
Authorization: Bearer <runner token>
```

- **Ownership.** The server answers only when the token's sandbox is the
  session's sandbox and one of the session's `session.prompt` commands
  (`runner_commands`) lists the attachment in its `attachments`. Anything
  else answers `not_found`, whatever the reason, so a runner learns nothing
  about other sandboxes; a session that ended answers `session_closed`. The
  token travels only in the header, never in the URL.
- **Response.** `200` with the bytes as `application/octet-stream`, and a
  `Content-Length` equal to the reference's `size`. Errors are `AttachmentDownloadError` bodies (the API error plus
  `code`, status from `ATTACHMENT_DOWNLOAD_HTTP_STATUS`): `unauthorized`
  401, `not_found` 404, `session_closed` 410, `internal` 500.
- **Integrity and limits.** The runner reads at most the reference's `size`
  (at most 25 MiB, so at most 250 MiB per prompt,
  `MAX_PROMPT_ATTACHMENT_BYTES`), hashes while reading, and keeps the bytes
  only when `checkAttachmentDownload` answers `ok` (same size, same
  digest); a reference without `sha256` is not used. It runs at most 3
  downloads at once (`MAX_CONCURRENT_ATTACHMENT_DOWNLOADS`), gives each 5
  minutes (`ATTACHMENT_DOWNLOAD_TIMEOUT_MS`), and tries one at most 3 times
  (`MAX_ATTACHMENT_DOWNLOAD_ATTEMPTS`, with backoff) after a network error,
  a timeout, a 500 or a failed check; 401, 404 and 410 are final.
- **When.** After acking the prompt and writing its `user.message`, before
  its turn runs. When an attachment cannot be obtained, the turn still
  starts (so the prompt leaves the queue), the runner writes a non-fatal
  `agent.error` with code `attachment_unavailable` naming the file, and the
  turn ends with `error` without running the agent.
- **Where.** The runner keeps the bytes outside the workspace (under its
  session directory on the volume, so they are never committed by
  accident) and hands them to the driver: ACP `image` or `resource` content
  blocks for Claude Code, file paths (`localImage` for images) for Codex.
- **Capability.** `prompt.attachments`: a runner announcing it handles
  `attachments` on `session.prompt` and downloads them this way. The server
  sends attachments only to such runners, so no new capability is needed.

Why HTTP rather than WebSocket requests: up to 250 MiB per prompt would be
about 330 MiB of base64 in frames on the socket that carries events and
acks (head-of-line blocking, and frames ignore the socket's backpressure,
F09); an HTTP response streams the bytes with flow control, and the runner
already dials out to the server with its token.

## Rich timeline

Contracts for the chat blocks of the design (`docs/design/v2/SPEC.md`,
"Chat blocks"). All are runner events, written by runners that announce the
matching capability; logs written before them simply have none.

### Tool call labels

The collapsed line of a tool call ("Wrote r5.md", "Ran sp", "Listed
sessions") is computed by the web from the call, not stored. The ACP tool
kinds stay the taxonomy (approval modes depend on them); the details are
`title` (latest `tool.updated` wins), `description`, `command`, `paths`
and the result's `files` and `exitCode`. Suggested rule: an `execute` call
shows its `description` when there is one, else "Ran" and its `command`;
`edit` "Wrote" and the file name of its first path (with `+added −removed`
from `files`); `read` "Read", `delete` "Deleted", `move` "Moved" with the
file name; `search`, `fetch`, `think` and `other` show the title. The
expanded command block shows `command` and `output`.

### Plan card

`plan.updated` carries the whole plan. Sources: ACP `plan` (whole
checklist) and `plan_update` / `plan_removed` (with a plan id, only for a
client that announces plan operations), Claude Code's TodoWrite and Task
tools behind them; Codex `turn/plan/updated` (steps `pending`,
`inProgress`, `completed`, an optional `explanation`, no priority).
Suggested fold: one card per `planId` and turn, at the position of the
turn's first update of that plan, showing the entries of its latest one;
`planProgress` gives the header's "2/5".

### Background tasks

A task runs from `task.started` to `task.ended`; `session.detached` and the
terminal events end every task. `runningTasks(events)` lists the running
ones for the strip above the composer (title, duration since
`task.started.ts`, a "Stop task" button when `canStop`). The button posts
`POST /api/sessions/:id/tasks/:taskId/stop`, which queues
`session.stop_task` and answers 202 `{ commandId }`; it answers 409 when the
task is not running or the session's runner did not announce `tasks`. The
runner then writes `task.ended` with status `stopped` and that `commandId`.

A task's output is not written to the log: a long-running command (a dev
server, a watcher) would grow the append-only log without bound. Progress
is the one-line `summary`; the agent's own reads of the output are ordinary
tool calls.

Driver sources: the Claude adapter reports tasks as `async_task_spawned`,
`async_task_progress` and `async_task_state_update` session updates
(states `running`, `completed`, `failed`, `stopped`) to a client that
announces the `asyncTasks` extension capability, and stops one with
`_session/async_task/stop`. Codex lists background terminals with
`thread/backgroundTerminals/list` and stops one with
`thread/backgroundTerminals/terminate` (experimental API).

### Files changed

At `turn.started` and again after the driver's last event of the turn, the
runner snapshots the workspace into a tree object through a temporary index
(`GIT_INDEX_FILE` set to a file outside the repository, `git add -A`,
`git write-tree`): tracked and untracked files, ignored files excluded. It
then diffs the two trees (`git diff --numstat -M` and `--name-status`) and
writes `files.changed` before `turn.completed`, whatever the stop reason, if
at least one file changed. The repository's own index, HEAD, refs and
working tree are never touched (the snapshot only adds objects). So the
event shows exactly what the turn changed, committed or not, and not what
was already changed before it. A workspace that is not a git repository
gets no `files.changed`. A path the schema cannot carry (it contains a
backslash), or one that holds a known secret value (event redaction), is
left out of `files` but counted in the totals.

### Durations

No duration is stored: event timestamps are enough.

| Display                 | Computation                                                          |
| ----------------------- | -------------------------------------------------------------------- |
| "Worked for 52s"        | `turn.completed.ts − turn.started.ts` of the same `turnId`           |
| "Thinking · 7m" (live)  | `now − turn.started.ts` while the turn is active and no text streams |
| Tool call duration      | `tool.result.ts − tool.call.ts`                                      |
| Background task (strip) | `(task.ended.ts, or now while running) − task.started.ts`            |

`ts` is the runner's clock, which is the host's clock (as the server's).
Only the live counters compare it with the browser's clock, so a browser
clock error shifts them by that much; a negative result shows as 0.

## Workspace RPC

The files panel reads a session's workspace through the runner, over the
runner WebSocket: `workspace.request` (server → runner) and
`workspace.response` (runner → server), correlated by `requestId` (a UUID
the server chooses). They are not events, never stored and never resent.
The runner must announce `workspace.rpc`. The workspace root is the
session's `workdir` (`session.ready`).

**Paths.** A `WorkspacePath` is `""` (the root) or relative POSIX segments
joined by single `/`: no leading or trailing `/`, no empty, `.` or `..`
segment, no `.git` segment, no backslash or NUL, segments of at most 255
and paths of at most 4,096 characters. The schema rejects anything else
instead of normalizing it, so a path that leaves the workspace cannot be
expressed, and equal paths name the same entry. The runner also refuses to
follow a symbolic link that leads out of the workspace
(`outside_workspace`), and never lists `.git`. `toWorkspacePath(path,
workdir)` maps a tool call's absolute or relative path to a workspace path
(or `null`), to link file chips to the panel.

| `op`          | Request            | Response                                                                                                                                                                                                                     |
| ------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`        | `path`             | `{ path, entries, truncated }`: entries `{ name, type, size, git }`, directories first then by name, at most 1,000 (`truncated: true` beyond)                                                                                |
| `read`        | `path`, `maxBytes` | `{ path, size, kind, content, truncated, git }`: `kind` `text` (UTF-8 without NUL in the first 8,000 bytes) with `content` cut at a character boundary within `maxBytes` (at most 512 KiB), or `binary` with `content: null` |
| `git_summary` | (none)             | `{ isRepository, branch, headCommit, upstream, ahead, behind, changes: { modified, new, deleted, conflicted }, changedFiles }`                                                                                               |

Entry `type` is `file`, `directory`, `symlink` (not followed) or `other`.
`git` is `clean`, `modified`, `new` (untracked or added), `conflicted` or
`ignored`, or `null` when Git marks are unavailable. A failed or slow Git
inspection leaves the tree and file preview available with null marks. The
runner gives optional marks up to two seconds within the request deadline.
A directory is `ignored`, `new`
(nothing in it tracked), `modified` (something below it changed) or
`clean`. `ahead` and `behind` are `null` without an upstream; `branch` is
`null` on a detached HEAD; `changedFiles` is the sum of `changes`.

**Errors.** `{ status: "error", error: { code, message } }`. The REST routes
answer the usual error body plus `code` (`WorkspaceApiError`) with the
status of `WORKSPACE_ERROR_HTTP_STATUS`:

| Code                    | From   | HTTP | Meaning                                                             |
| ----------------------- | ------ | ---- | ------------------------------------------------------------------- |
| `invalid_request`       | runner | 400  | the runner cannot handle the request                                |
| `not_found`             | runner | 404  | no such entry                                                       |
| `not_a_directory`       | runner | 409  | `list` on something else                                            |
| `not_a_file`            | runner | 409  | `read` on something else                                            |
| `outside_workspace`     | runner | 403  | a symbolic link leads out of the workspace                          |
| `workspace_unavailable` | runner | 409  | session not attached, workspace not ready, or detached              |
| `internal`              | both   | 500  | anything else (also a response whose `op` differs from the request) |
| `unsupported`           | server | 501  | the runner did not announce `workspace.rpc`                         |
| `runner_unavailable`    | server | 503  | no runner connection on this server instance                        |
| `timeout`               | server | 504  | no answer within 10 s (`WORKSPACE_RPC_TIMEOUT_MS`)                  |
| `busy`                  | server | 429  | already 8 requests waiting on this runner connection                |

**Limits and routing.** The server waits 10 s for a response, then answers
`timeout` and drops a late response; requests waiting on a connection that
closes fail with `runner_unavailable`. The REST call is served by the
server instance that holds the runner's socket; with several instances,
forwarding it is future work (not over the EventBus, which carries signals
only). As in events, a path or name is never rewritten: the runner leaves
out of a listing an entry whose name holds a known secret value, answers
`not_found` for a request whose path holds one, and replaces known secret
values in `content` and messages, like any frame.

## Usage meters

`usage.updated` carries the account's usage as the driver reports it
(`packages/protocol/src/usage.ts`). A meter is one rate-limit window of the
account, or of one model (`model`, "Weekly · Fable"): `windowSeconds`,
`usedPercent` (may exceed 100), `resetsAt`, the driver's `status` (`ok`,
`warning`, `exceeded`) and its `label`. Every value is `null` when the
driver did not report it, and the UI then shows "unknown", never a guess.
`usageWindowLabel(windowSeconds)` names the window ("Weekly", "5-hour").
`accountLabel` is the account as the driver names it (an email address when
reported), `planLabel` its plan.

Driver sources: the Claude adapter answers `quota/status` and pushes
`quota/status_update` (pools of meters with `usedPercent`, `window` as an
ISO 8601 duration, `resetsAt`, `status`; a weekly meter per model) and
reports the account through `auth/status`; Codex answers
`account/rateLimits/read` and pushes `account/rateLimits/updated`
(`primary` and `secondary` windows with `usedPercent`,
`windowDurationMins`, `resetsAt` in Unix seconds, per limit id with the
model it applies to) and reports the account through `account/read`.

`usageMeterView(meter, now)` gives everything the meter draws:

- `fillPercent`: the used percentage, at most 100;
- `nowPercent`: the "now" tick, the elapsed share of the window
  (`windowSeconds` before `resetsAt`), clamped to 0..100;
- `tone` and `color`: red at 90 % or more (`critical`), else orange when
  used > elapsed (`ahead_of_pace`), else blue (`under_pace`); blue without
  a tick (`unpaced`) when the window length or reset time is unknown;
  nothing (`unknown`) without a used percentage, and nothing (`expired`)
  once `resetsAt` has passed, since the reading then describes a window
  that is over;
- `period`: "day 6 of 7" (or "hour 3 of 5" for windows that are not whole
  days);
- `limitReachedAt`: when usage reaches 100 % at its average pace since the
  window started, if that is before the reset ("At this pace you hit the
  limit on Thursday").
