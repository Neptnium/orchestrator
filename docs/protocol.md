# Protocol reference

The source of truth is `packages/protocol/src` (zod schemas); this document
mirrors it. Every frame and body is JSON, except the pictures of the live
browser, which are binary frames with a JSON header (see "Live browser").
Identifiers named `*Id` that are entity ids (`sessionId`, `sandboxId`,
`commandId`, `reviewId`, `workerSessionId`, `streamId`) are UUIDs; ids
chosen by a runner or driver (`turnId`, `messageId`, `toolCallId`,
`requestId`, `optionId`, `planId`, `taskId`, `meterId`) are opaque non-empty
strings. The `requestId` that correlates a request with its answer outside
the event log (workspace RPC, git credential, orchestrator tools, browser
RPC, runner environment, artifact upload) is a UUID, also where an event
records it (`worker.spawned`). A script's `runId` is chosen by the runner,
like a `taskId`.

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
parsing an earlier event adds nothing to it. Every event type has a stored
example there (`stored-events-v1.json`, `composer-events-v1.json`,
`timeline-v1.json`, `git-reviews-v1.json`, `orchestrator-browser-v1.json`,
`settings-artifacts-v1.json`).
The last one also holds one binary browser frame, byte for byte.

A payload must also stay valid after redaction (see `agent.error` below).
So a string with a format (a URL, a strict branch name) does not go into an
event payload unless the redactor keeps it as an identifier: branch names in
events are plain bounded text, commit ids are identifiers, and no payload
carries a checked URL: the address of the page a browser shows
(`browser.navigated`) is plain bounded text.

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
  is stored as `created_at`. An event stamped more than 300 seconds ahead of
  the server's clock fails its session as the history budget does (see `error` below): the
  events before it are stored, then `session.failed` (`protocol_error`).
- **Writer** says who may write the type. The server writes only while no
  runner owns the session (before attach, after a terminal event); see
  ARCHITECTURE.md.

| Type                         | Writer | Status after (see `nextSessionStatus`) |
| ---------------------------- | ------ | -------------------------------------- |
| `session.created`            | server | provisioning                           |
| `session.restarted`          | server | provisioning after a terminal status   |
| `session.ready`              | runner | ready                                  |
| `session.configured`         | runner | unchanged                              |
| `agent.models`               | runner | unchanged                              |
| `workspace.cloning`          | runner | unchanged                              |
| `workspace.ready`            | runner | unchanged                              |
| `user.message`               | runner | unchanged                              |
| `prompt.cancelled`           | runner | unchanged                              |
| `prompt.edited`              | runner | unchanged                              |
| `prompts.reordered`          | runner | unchanged                              |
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
| `branch.created`             | runner | unchanged                              |
| `branch.pushed`              | runner | unchanged                              |
| `pull_request.requested`     | runner | unchanged                              |
| `pull_request.linked`        | runner | unchanged                              |
| `pull_request.failed`        | runner | unchanged                              |
| `review.submitted`           | runner | unchanged                              |
| `worker.spawned`             | runner | unchanged                              |
| `browser.opened`             | runner | unchanged                              |
| `browser.navigated`          | runner | unchanged                              |
| `browser.agent_browsing`     | runner | unchanged                              |
| `browser.closed`             | runner | unchanged                              |
| `network.denied`             | runner | unchanged                              |
| `action.refused`             | runner | unchanged                              |
| `script.started`             | runner | unchanged                              |
| `script.finished`            | runner | unchanged                              |
| `artifact.created`           | runner | unchanged                              |
| `permission.requested`       | runner | waiting_permission                     |
| `permission.resolved`        | runner | running when no requests remain        |
| `turn.completed`             | runner | ready                                  |
| `agent.error`                | runner | unchanged                              |
| `session.detached`           | runner | stopping                               |
| `session.history_incomplete` | server | unchanged                              |
| `session.recovering`         | server | provisioning                           |
| `session.stopped`            | server | stopped (terminal)                     |
| `session.crashed`            | server | crashed (terminal)                     |
| `session.failed`             | server | failed (terminal)                      |

Only a server-written `session.restarted` can leave a terminal status.
While `stopping`, only a terminal event changes the status.

Permission state is folded by `(turnId, requestId)`. A matching resolution
removes just that request. The session keeps `waiting_permission` and
`needs_input` while requests remain open. The turn boundary clears its
pending requests.

The writer of an event also assigns its `seq`: the server for server events
(it writes only while no runner owns the session), the runner for the
others, as for every runner event. The activity state the sidebar shows is
projected alongside the status, see "Session metadata".

The server never appends to the log of a session a runner owns, so what it
decides during a session reaches the log through the runner: the server
stores a command, the runner writes the event and numbers it. That is how a
prompt has always worked (`session.prompt` gives `user.message`), and how the
pull request and review events work (see "Branches, pushes and pull
requests"). The orchestrator's events follow the same rule (see
"Orchestrator agent"). What the server learns about a session that ended is
kept in its own rows. An explicit orchestrator restart appends
`session.restarted` to open the next sandbox run.

### Stop and driver failure

A stop request records the existing `session.detach` command. The API
returns the current projection, and input is refused once the request is
queued. `session.detached`, the runner's last event, changes the projected
status and activity to `stopping`. Cleanup then records `session.stopped`.
When the detach deadline expires, the server writes
`session.history_incomplete` and the terminal outcome directly.

A newly ingested fatal `agent.error` queues the same detach command with
reason `driver_failed`. The runner can finish writing its turn and queued
prompt cancellations before handing the sequence back. After drain or the
deadline, the server appends `session.failed` with reason `driver_failed` and
the recorded error message. The first detach request fixes the cleanup
outcome. Older runners already copy the command's free-form reason to
`session.detached`, so delivery needs no capability. All stored event
payloads retain their original meaning, including fatal errors recorded
before the server began scheduling this cleanup.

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
before they existed have none of them. Optional `agentOptions` (see "Agent
options") lists the options that are on; absent: none.

`session.configured` (runner, seq from the runner): the runner applied a
`session.configure` command. The payload is the whole configuration from
now on. The approval mode applies to permission requests raised after this
event (a request already waiting stays waiting); model and effort apply
from the next `turn.started` (a running turn keeps its own). A driver that
then cannot use the model reports a non-fatal `agent.error` with code
`model_unavailable` and keeps its previous model. `agentOptions` (only the
options that are on) applies like the model; absent means none (runners
without `agent_options` never write it). An option the agent does not take
(when it starts with a new session's options, or at a later change) is
dropped: the runner reports a non-fatal `agent.error` with code
`agent_option_refused` that names it, and applies the rest of the selection,
so the model and the effort are not lost to it. The Claude driver reports
the same code when Claude Code later turns fast mode off on its own. After
such a refusal the runner writes the settings the driver runs with as
another `session.configured`, whose `commandId` is its own (no command asked
for it); a command accepted meanwhile is kept and applied at the next turn.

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
the checked-out commit, or `null` for an empty workspace. If cloning fails,
the runner emits a fatal `clone_failed` event and never reports the workspace
or session ready.

```json
{ "repoUrl": "https://github.com/octocat/Hello-World.git" }
{ "path": "/data/workspace/Hello-World", "repoUrl": "https://github.com/octocat/Hello-World.git", "commit": "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d" }
```

`user.message`: the runner accepted a prompt command. `commandId` links it to
the `POST /api/sessions/:id/prompts` response. The prompt is now **queued**
(see "Prompt queue"). `attachments` (optional, added with the composer) are
the files attached to the prompt, copied from the command; absent: none.
`authorId` is the optional account id copied from the prompt command. The
server takes it from the signed-in account, personal token owner, automation
run account, or originating orchestrator session owner. Review requests and
system prompts keep their `source` and omit `authorId`. For older typed
prompts without an author, the conversation displays the session owner.
`source` (optional, added with session automation) says where the prompt
comes from when the user did not type it, copied from the command; absent:
the user typed it (see "Prompt sources"). A message of an orchestrator to a
worker, and the notice that tells an orchestrator that a worker waits, are
prompts with a source too.

```json
{ "commandId": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f", "text": "Add a health check" }
{ "commandId": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f", "text": "Plot this trace",
  "attachments": [ { "id": "5d1e…", "name": "trace.csv", "mediaType": "text/csv", "size": 2048 } ] }
{ "commandId": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f", "text": "The checks of pull request #95 failed on 0a1b2c3: build. Fix them and push.",
  "source": { "kind": "ci_failure", "pullRequestNumber": 95, "headCommit": "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567", "attempt": 1, "checks": ["build"] } }
{ "commandId": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2f12", "text": "Oui : limite le flag de la vitesse à 3 essais.",
  "source": { "kind": "orchestrator", "sessionId": "0190…2e70" } }
{ "commandId": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2f02", "text": "The worker \"speed-trap\" waits for your answer to a permission request.",
  "source": { "kind": "worker_waiting", "sessionId": "0190…2e71", "title": "speed-trap", "reason": "needs_input", "notificationId": "9e6b…0001" } }
```

`prompt.cancelled` (runner, seq from the runner): a queued prompt was
dropped before its turn started: on the user's request (`user`, after a
`session.cancel_prompt` command) or because the session was detached with
prompts still queued (`detached`, written before `session.detached`). A handoff
cancels any queued prompts with reason `handoff` before confirming its pause.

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
Long outputs are truncated in the event (`truncated: true`). When offloaded,
the full ingested output streams from the blob referenced by `blobKey`. When
a blob quota prevents offloading, the server stores and acknowledges the
event with its inline preview, `truncated: true` and `blobKey: null`.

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

`branch.created` (runner): written once, when the runner first checked out
the session's branch (the `branch` of `session.attach`): created from
`baseBranch` at `baseCommit`, or taken from the remote when it already had
the branch (`baseCommit` is then its head). `baseBranch` is `null` for the
repository's default branch, `baseCommit` in a repository without commits.

```json
{
  "branch": "orch/speed-trap/root",
  "baseBranch": "main",
  "baseCommit": "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d"
}
```

`branch.pushed` (runner): the session's branch moved on the remote after a
push from the sandbox. `previousCommit` is `null` for the first push;
`forced` is true when the previous commit is not an ancestor of the new
head. `commitCount` counts the commits the push added; `commits` lists the
newest of them, newest first, at most 50 (`MAX_PUSHED_COMMITS`), each with
the first line of its message cut to 200 characters (`commitSubject`), its
author date (`null` when unknown) and `replaces`.

`replaces` is the evidence that a forced push rewrote a commit: the id of a
commit the push removed from the branch (reachable from `previousCommit`,
not from `headCommit`) that carried the same change as this one: the same
diff, line for line, whitespace included. The runner tells with
`git patch-id --verbatim` (`PUSHED_COMMIT_PATCH_ID_ARGS`): equal ids for the
two diffs, whatever the message, the parent, the dates, the blob ids and the
line numbers. So a rebase names one for each commit it moved and an amend
that changes the content names none. `--verbatim` is required: without it
(the default, also with `--stable`) git strips whitespace, and a commit
would be paired with one that only differs by indentation, which changes
what a Python or YAML file does; the Activity section would then hide that
commit. It needs git 2.39 or later (the sandbox image has it); a runner
whose git lacks it sets no `replaces`, so commits may be listed twice after
a rebase but never hidden. `replaces` is `null` for a new commit, when the
runner cannot tell, and always in a push that is not forced; no two commits
replace the same one, and none replaces a commit the push lists. Nothing
else says that two commits are the same change: not their subject, not
their author date.

```json
{
  "branch": "orch/speed-trap/root",
  "headCommit": "065ae1e0b01f91b314f59955a4e4d4e80d8edf22",
  "previousCommit": "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
  "forced": false,
  "commitCount": 1,
  "commits": [
    {
      "sha": "065ae1e0b01f91b314f59955a4e4d4e80d8edf22",
      "subject": "fix(osint_multi_speed-trap_qr): limit the speed flag to 3 attempts",
      "authoredAt": "2026-12-10T20:13:00.000Z",
      "replaces": null
    }
  ]
}
```

`pull_request.requested` (runner): the agent asks to open a pull request for
the session's branch. `requestId` is chosen by the runner, unique in the
session; `turnId` and `toolCallId` are `null` outside a turn or a tool call.
There is no head and no base: the server uses the session's branch and the
project's default branch. Title at most 256 characters, body 65,536.

```json
{
  "requestId": "pr-1",
  "turnId": "t-1",
  "toolCallId": "c-9",
  "title": "feat(osint_multi_speed-trap_qr): add Speed Trap motion-blur challenge",
  "body": "Adds the challenge, its solver and the write-up.",
  "draft": false
}
```

`pull_request.linked` (runner, on a `session.link_pull_request` command): a
pull request is now linked to the session. `origin` is `agent` (opened on
the `pull_request.requested` that `requestId` names), `user` (opened on the
user's request) or `detected` (it already existed on the git host).
`pull_request.failed` (runner, on a `session.fail_pull_request` command): the
pull request the agent asked for could not be opened; `code` is one of the
pull request error codes (see "Opening a pull request").

```json
{ "commandId": "0190…2e02", "requestId": "pr-1", "origin": "agent", "number": 95,
  "title": "feat(osint_multi_speed-trap_qr): add Speed Trap motion-blur challenge",
  "draft": false, "headRef": "orch/speed-trap/root", "baseRef": "main" }
{ "commandId": "0190…2e06", "requestId": "pr-2", "code": "rate_limited",
  "message": "The git host limits requests; try again later." }
```

`review.submitted` (runner of a reviewer session): the agent submitted the
result of a review, during the turn of the prompt whose source is
`review_request`; `reviewId` comes from that source. `verdict` is `approved`
or `changes_requested`; a comment has a `path` (relative to the repository
root, a workspace path), a `line` (`null` for the whole file), a `body` and
a `severity` (`blocking`, `suggestion`, `nit`). An approval has no
`blocking` comment. At most 100 comments of 4,000 characters, summary
10,000. See "Review".

```json
{
  "reviewId": "5d1e6a1d-0000-4000-8000-000000000009",
  "turnId": "t-1",
  "verdict": "changes_requested",
  "summary": "The challenge works; two things to fix before merging.",
  "comments": [
    {
      "path": "osint_multi_speed-trap_qr/README.2.md",
      "line": 14,
      "body": "The flag format line still says 5 attempts; the challenge allows 3.",
      "severity": "blocking"
    }
  ]
}
```

`worker.spawned` (runner of an orchestrator session): the server created the
worker the agent asked for with `orch-worker create` (see "Orchestrator
agent"). `requestId` is the id of that `orchestrator.request`; `turnId` and
`toolCallId` are `null` outside a turn or when the runner cannot tell the
tool call. `title` is the worker's title then (1 to 200 characters);
`model` and `effort` are `null` for the driver's defaults; `approvalMode` is
what the server gave the worker; `branch` is `null` when it has none. The
event records the creation; the worker's state now is read from its
session.

```json
{
  "requestId": "5d1e6a1d-0000-4000-8000-0000000000a1",
  "turnId": "t-1",
  "toolCallId": "c-1",
  "workerSessionId": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e71",
  "title": "OSINT multi : radar et plaque floutée (speed-trap)",
  "driver": "claude-code",
  "model": "opus",
  "effort": "xhigh",
  "approvalMode": "auto",
  "branch": "orch/speed-trap/root"
}
```

`browser.opened` / `browser.navigated` / `browser.agent_browsing` /
`browser.closed` (runner): the state of the session's browser (see "Live
browser"). `viewport` is in CSS pixels. `url` is plain text of 1 to 2,048
characters, not a checked URL, and `title` at most 512 characters, empty
when the page has none; the runner cuts longer ones. `source` is `user` for
a command of the Browser panel and `agent` for anything else. `reason` is
`agent` (its tool closed the browser), `idle` (the runner closed it after a
time without use) or `crashed`.

```json
{ "viewport": { "width": 1280, "height": 800 } }
{ "url": "http://localhost:8080/challenges/speed-trap", "title": "cctf-2 · Challenges", "canGoBack": false, "canGoForward": false, "source": "agent" }
{ "active": true, "turnId": "t-1" }
{ "reason": "idle" }
```

`action.refused` (runner): in the `auto` approval mode, the agent's own
judgement (Claude Code's auto mode classifier) refused an action it judged
dangerous instead of asking: `turnId`, `toolCallId` (the `tool.call`, which
also ends failed), `reason` (the classifier's explanation, at most 2,000
characters, or null). The runner writes it only from the adapter's
structured denial (`tool_call_update` failed with
`_meta.claudeCode.toolResponse.decisionReasonType` `classifier`), never by
reading text, and only in a turn where Claude Code's auto mode decides. The
server records the audit event `session.action_refused` (actor: the
session's runner; target: the session; metadata: the tool's name, kind and
title, and the reason), logs a warning with the session and turn (no command
text), and raises an `action_blocked` notification (below), once per newly
stored event (a re-delivered one is skipped). An older client skips an event
type it does not know: the live stream ignores it, and `EventsPageSchema`
leaves it out of a page. A server of the previous version would refuse the
batch: this release requires every server of the previous version to be
stopped before the new one starts (docs/upgrade.md). A runner of the
previous version (a sandbox woken after the upgrade) never writes it: it
keeps Claude Code in Manual and applies `decideApproval` in Auto.

`permission.requested` may carry `agentDecides: true`: the agent's own
judgement asks (Claude Code's auto mode, in `auto`), so the person answers,
never the fixed rule, and the server notifies it (`needs_input`) whatever
the fixed rule would allow.

`network.denied` (runner): the egress proxy refused a connection of the
sandbox in restricted egress mode, as the server told the runner with
`session.network_denied` (see "Network egress"). `host` is normalized
(lowercase, IDNA, an IPv6 address without brackets), 1 to 255 characters;
`port` 1 to 65,535. At most one per sandbox, host and port a minute.

```json
{ "host": "pypi.org", "port": 443 }
```

`script.started` / `script.finished` (runner): a script run, see
"Scripts": a Setup step, a Cleanup step or a command cue (`origin`). `runId`
pairs the two. `title` is 1 to 200 characters, `command` 1 to 4,000,
`timeLimitMinutes` 1 to 120; a step's `stepIndex` is below its `stepCount`.
`outcome` is `succeeded` (exit code 0), `failed` (another code, or `null`
when it could not start), `timed_out`, `stopped` or `interrupted`.
`output` is standard output and error interleaved; as for `tool.result`, a
long one is cut by the server, which keeps the whole text in the blob store
(`truncated: true`, `blobKey`); the server rejects an event from a runner
whose `blobKey` is non-null.
Every field is required.

```json
{ "runId": "setup-1", "origin": { "kind": "setup", "stepIndex": 0, "stepCount": 2 }, "title": "Step 1",
  "command": "pnpm install --frozen-lockfile", "timeLimitMinutes": 30 }
{ "runId": "setup-1", "outcome": "succeeded", "exitCode": 0, "durationMs": 8123,
  "output": "Done in 8.1s\n", "truncated": false, "blobKey": null }
{ "runId": "cue-1", "origin": { "kind": "cue", "commandId": "0190…2ec3", "cueId": "0190…2ec1" }, "title": "Run checks",
  "command": "python3 tools/gzctf.py check", "timeLimitMinutes": 30 }
```

`artifact.created` (runner): the agent saved a file as an artifact and its
upload succeeded (see "Artifacts"). `artifact` is the reference the upload
answered; `turnId` and `toolCallId` are `null` when the runner cannot tell.
The server verifies the reference against the session’s stored upload before
appending this event.

```json
{
  "artifact": {
    "id": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ef1",
    "name": "triage.md",
    "mediaType": "text/markdown",
    "size": 1834,
    "sha256": "9f2c4e1b7a6d5c3b2a19f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a3"
  },
  "turnId": "t-1",
  "toolCallId": "call-7"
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

`agent.error`: an error from the agent or runner. `agent_auth_expired` indicates
a rejected credential, including an expired or revoked login.
`agent_auth_missing` indicates that the CLI has no usable sign-in. These turn
errors are nonfatal. A live runner reopens the driver with fresh credentials
before the next prompt. Other prompt failures reported by the ACP, Claude Code,
and Codex drivers use `code: null`. The fake driver emits `agent_auth_expired`
when its prompt is `[fake:auth-expired]`. `fatal: true` means the
driver cannot continue. Codes in use: `clone_failed` (the repository could not
be cloned, fatal), `driver_unavailable`
(unknown or not yet implemented driver, fatal), `driver_start_failed` (fatal),
`driver_error` (a turn failed), `runner_restarted` (the runner process restarted during a turn),
`permission_mode_unavailable` (Claude Code could not be put in its Manual
permission mode at start, fatal) and `permission_mode_changed` (Claude Code
left Manual mode later; the driver is stopped, fatal). `event_too_large` (a driver event could not fit the
delivery limit even with every string shortened; it was dropped, and a
permission request in that case is denied). `attachment_unavailable` (an
attachment of the prompt could not be downloaded or failed its check; the
turn ends with `error` without running the agent, see "Attachments").
`setup_failed` (a Setup step failed or timed out; the agent never starts,
fatal, see "Scripts"), `environment_unavailable` (the project's
environment could not be fetched; neither the setup nor the agent starts,
fatal, see "Environment"), `agent_credential_missing` (the server has no
credential for the session's driver; the agent does not start, fatal, see
"Agent credential") and `agent_credential_unavailable` (the agent
credential could not be fetched or opened; the agent does not start,
fatal). A fatal error stops the driver and triggers the
detach and failure sequence described in "Stop and driver failure".
Known secret values in the free-form content of any
event (text, titles, outputs, tool inputs with their property names) are
replaced by `[redacted]` (runner and server); enum values and identifiers
are never rewritten. A string with a maximum length (attachment names,
model ids and labels) is cut back to that length after redaction, since
`[redacted]` can be longer than the secret, so a redacted event always stays
valid. An attachment media type that contains a secret becomes
`application/octet-stream` (`REDACTED_MEDIA_TYPE`). Timestamps and SHA-256
digests are kept as they are, and so are commit ids. A workspace path is
never rewritten (it would no longer name its file): a `files.changed` entry
whose path or previous path holds a secret is left out, and only the totals
still count it; a `review.submitted` comment whose path holds one is left
out the same way. A value with several shapes (a prompt's `source`) is
redacted by the shape it has: its `kind`, ids and commit ids stay, its texts
(check names, a base branch) are rewritten. Branch names in events are plain
text, so a redacted one (`orch/[redacted]/root`) stays valid. A git
credential is registered with the redactor of each process that holds it
(see "Git credentials"), so one that an agent prints is replaced like any
other known secret.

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
detach deadline (`forced_stop`), a crash (`crash`), or a lost runner buffer
without a usable workspace (`runner_buffer_lost`). The marker gives the last
committed seq before the terminal outcome.

```json
{
  "reason": "crash",
  "lastStoredSeq": 41,
  "message": "The sandbox crashed; events it had not sent yet are lost."
}
```

`session.recovering`: the server's sequence boundary after losing the runner
buffer with a prepared workspace still available. Its payload is
`{ lastStoredSeq, message }`. The session becomes `provisioning`. Clients
clear the previous active turn, permission requests, prompts, scripts, tasks
and browser. The replacement runner starts at the next seq and writes
`session.ready` when the new agent is available.

`session.stopped` / `session.crashed` / `session.failed`: terminal, server
written. Docker reports `volume_missing` if it confirms the volume of a
missing container is gone. Kubernetes handles a missing Pod as a disappeared
sandbox. On either provider, a connected runner that lost its buffer and
cannot verify its workspace uses failure reason `workspace_unavailable`.

```json
{ "reason": "user" }
{ "reason": "oom_killed", "exitCode": 137, "oomKilled": true, "message": "Sandbox container was killed: out of memory" }
{ "reason": "provision_failed", "message": "No such image: orch-sandbox:local" }
```

## Runner tokens

A sandbox's runner presents one bearer token, issued when the sandbox is
provisioned and passed in its environment (`ORCH_RUNNER_TOKEN`). The token is
opaque: the server stores its SHA-256 with what it was issued for, and the
wire never carries more than `Authorization: Bearer <runner token>`.

**Scopes** (`RUNNER_TOKEN_SCOPES`). Each use checks the one it needs:

| Scope              | Allows                                                                                                                                                                                                          |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `events`           | the WebSocket (`RUNNER_WS_PATH`): events, command acknowledgements and rejections, answers to the server's requests, orchestrator tools; and the session's environment, prompt attachments and artifact uploads |
| `agent_credential` | the agent credential (`runnerAgentCredentialPath`, see "Agent credential")                                                                                                                                      |
| `git`              | git credentials (`runnerGitCredentialPath`)                                                                                                                                                                     |

A sandbox runner gets `events`, `agent_credential` and `git`. A stored
grant may still list the removed `agent_host` scope: unknown scopes grant
nothing.

**Generation.** Each sandbox has a generation, stored by the server, and a
token is bound to the generation it was issued for. Provisioning starts a new
generation (and issues the token for it); so does the end of the sandbox:
stopped, crashed or failed. Deleting the sandbox deletes its tokens. From
then on the token is refused everywhere, also on a WebSocket opened before:

- its next text frame is refused, nothing in it is handled, and the server
  closes the connection with an `error` of that code (see "Server →
  runner"); a connection that sends nothing is closed at the next outbox
  read (2 s) or liveness pass (15 s), and no command is sent to it;
- events, acknowledgements and each command sent check the generation
  again with the token locked: the end of a sandbox waits for a write or a
  send in progress, and one that waited for it stores or sends nothing;
- every runner route refuses its next request.

Live browser pictures (binary frames) are relayed without that read: they
stop when the connection is closed.

**Refusals** (`RUNNER_AUTH_ERROR_CODES`), on the WebSocket and as the first
codes of every runner route's errors:

| Code                 | HTTP | Meaning                                                                                                                                   |
| -------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `unauthorized`       | 401  | no token, an unknown one (a deleted sandbox's tokens are unknown), one sent from another address than its sandbox's, or its sandbox ended |
| `token_superseded`   | 401  | the token was issued for an earlier generation of its sandbox                                                                             |
| `insufficient_scope` | 403  | the token is valid but lacks the scope this use needs                                                                                     |

None is worth retrying with the same token. The checks run in this order:
token, generation, sandbox status, address, scope.

The address is the direct socket peer. The sandbox provider checks the token
against the live Docker container or Kubernetes Pod and supplies its assigned
network addresses. Kubernetes runners connect through an internal Service
that preserves the source Pod IP. Both providers use the same runner token
and WebSocket protocol. See [Kubernetes sandboxes](kubernetes.md).

## Removed agent host mode

The `agent_host` execution mode ran the agent process in a separate service
and is removed: every session runs its agent in its sandbox. What older
peers and stored data say about it still parses:

- a runner may announce the `agent_host` capability; it is ignored;
- a stored or resent `session.attach` with `agentExecutionMode` parses
  without it, and the runner starts the session's own driver;
- a runner token scope `agent_host` grants nothing;
- the `agent_host.sandbox` and `agent_host.host` frames, and the
  `/api/runner/agent-host` endpoint, no longer exist: such a frame is an
  invalid message.

## Runner ↔ server WebSocket

The runner connects to `ws(s)://<server>/api/runner` with
`Authorization: Bearer <runner token>` (one token per sandbox, with the
`events` scope, see "Runner tokens"). Text frames,
one JSON message each, discriminated by `type`. The only binary frames are
browser frames, from the runner to the server, and only while the server
has a frame stream started (see "Live browser"): a server that never
started one treats a binary frame as a protocol error.

A token is accepted only while its sandbox is `starting`, `running` or
`stopping`, and only for its sandbox's current generation. A refused upgrade
is answered with the refusal's HTTP status (401 or 403) and a
`RunnerAuthError` body (the API error plus `code`). When the sandbox ends
(stopped, crashed, failed or deleted) or is provisioned again, the server
closes its connection with the error `token_superseded` (`unauthorized` for
a deleted sandbox): at once on that server instance, at the connection's
next frame on any instance, and otherwise within one outbox read or 15 s
liveness pass. It refuses the token from then on: at the upgrade and at
`hello`, before `welcome`.

### Sandbox image compatibility

The base and agents images declare the bundled runner's compatibility epoch
in the `orch.runner.epoch` image label. Both runner modes send the same
epoch in `X-Orch-Runner-Epoch`: on the WebSocket upgrade for sessions and
on the three runner HTTP routes for CLI sign-in. An absent value or a value
different from the server's epoch is incompatible. The epoch changes when
older images can no longer start reliably. It is independent of the wire
protocol version and of the optional capabilities negotiated in `hello`.

Docker checks the label of the selected image before creating the sandbox
and uses its immutable image ID. At server startup it inspects the two
configured references and writes one warning if either requires attention.
Kubernetes relies on the authenticated runner request. An incompatible
upgrade from a new sandbox ends its sessions with `session.failed`
(`provision_failed`). Sessions that already started can reconnect during
an upgrade. The existing runner-connect deadline covers attempts where
no runner can be authenticated.

Pre-sign-in images can mistake CLI sign-in for a regular session and dial
the WebSocket. A refusal with a starting sign-in's token from its verified
sandbox address ends that sign-in with `image_incompatible`; the upgrade
still returns 401, and the audit reason is
`sign_in_runner_on_events_channel`. A token from an unrelated address
cannot fail a sign-in or session.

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
  "capabilities": ["session.configure", "session.cancel_prompt", "session.recovery"],
  "recoveryWorkspaces": ["0190…2e5f"]
}
```

`capabilities` (optional) lists the features the runner supports, see
"Capabilities"; absent: none. Unknown values are ignored.

A runner with `session.recovery` omits unreadable or missing buffers from
`sessions` and sends `recoveryWorkspaces` with ids of verified prepared
workspaces, including any without a usable buffer. An empty array says that
no workspace can be verified. Omission retains the older handshake.

`runnerVersion` identifies the product build for diagnostics. Both peers
require the same integer `protocolVersion` in `hello` and `welcome`.
The server rejects a mismatch with `protocol_version` before `welcome`.
Keep the baseline frames and behavior compatible while the protocol number
stays the same. Add optional behavior behind a capability the runner
advertises or the server confirms in `welcome`, as appropriate. A runner
from an older image on the same protocol can reconnect, receive its stored
watermarks and replay outstanding events. See [Upgrading](upgrade.md) for
the policy when a release changes the wire protocol.

`events`: 1 to 500 consecutive events of one session, in seq order. Runners
plan frames by encoded size (about 1 MiB, see `planEventFrames`); the server
refuses frames over 8 MiB. Before an event is written, the runner shortens
every string of a driver event above 16 Mi characters (marked
`[truncated by the runner]`, and `truncated: true` where the payload has that
flag), and more if the serialised event would exceed the configured chunk
budget (32 MiB of UTF-8 by default). Cuts never split a surrogate pair. Only
the server creates blob references. A `tool.result` from a runner with a
`blobKey` closes the connection with `protocol_error`.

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
event like any other. The server closes the connection for an out-of-order
part or a breach of the per-event or server-wide chunk assembly budget (64
MiB across unfinished events by default). These budgets count the UTF-8 bytes
of the event JSON text carried in `data`.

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

`orchestrator.request`: a tool call of an orchestrator's agent (see
"Orchestrator agent"). `requestId` is a UUID the runner chooses, one per
tool call. Sent only for a session the server attached with the
`orchestrator` role.

```json
{
  "type": "orchestrator.request",
  "requestId": "5d1e…00a3",
  "sessionId": "0190…2e70",
  "request": {
    "op": "message_worker",
    "workerSessionId": "0190…2e71",
    "text": "Oui : limite le flag de la vitesse à 3 essais."
  }
}
```

`browser.response`: the answer to a `browser.request` (see "Live browser"),
echoing its `requestId`: `result` is `{ status: "ok" }` or
`{ status: "error", error: { code, message } }`.

```json
{
  "type": "browser.response",
  "requestId": "5d1e…00b1",
  "sessionId": "0190…2e72",
  "result": { "status": "ok" }
}
```

`resources.usage`: the sandbox's own cgroup v2 usage, every 10 seconds
(`RUNNER_RESOURCE_USAGE_INTERVAL_MS`), on a connection whose `welcome`
carried `resourceUsage: true`. `cpuCores` is the average number of cores
used since the previous sample (`usage_usec` of `cpu.stat`), `memoryBytes` is
`memory.current`, the limits are `memory.max` and `cpu.max` (quota over
period), null for `max`. A runner without a readable cgroup v2 hierarchy
sends nothing; an older runner never sends it, and the admin screen then
shows no live data. The server keeps only the latest sample per sandbox
(table `sandbox_resource_usage`), stamped with its own clock, and drops a
sample of a generation the sandbox has left. See "Admin sandboxes".

```json
{
  "type": "resources.usage",
  "cpuCores": 0.42,
  "memoryBytes": 3328599654,
  "memoryLimitBytes": 8589934592,
  "cpuLimitCores": 2
}
```

### Server → runner

`welcome`: answer to `hello`. `acked` gives the highest stored seq per session
attached to the sandbox: the runner resends everything after it. `closed`
lists sessions the server considers terminal: the runner drops them. When
recovering a buffer, `acked` includes the server's recovery marker. The
runner waits for a new `session.attach` with `recovery: true`, uses its
`nextSeq` as the first sequence and keeps the existing checkout without
rerunning Setup. When a committed branch record exists, the recovery attach
includes `recoveryBranch` with its base and last reported head so push
detection can continue in the existing checkout. An orchestrator's replacement
attach carries a fresh bounded `conversationContext` from Postgres when one
is available. Pending
commands from before recovery are rejected because
the runner's receipts and runtime state are missing. If the reattach has
been queued, a reconnect receives the same command until it is settled.
`resourceUsage: true` asks the runner to send `resources.usage` samples.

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
When the session exceeds its history budget (64 MiB by default), the
reason is `Session history byte budget exceeded.` The runner stops that
session and can continue to serve its other sessions on the same connection.

```json
{ "type": "session.closed", "sessionId": "0190…2e5f", "reason": "session is stopped" }
```

`error`: a protocol error. Connection-level errors close the socket. When
a batch exceeds the session history budget, or carries an event stamped too
far ahead of the server's clock, the server sends an `error` with code
`protocol_error`, then `session.closed` for the affected session, and keeps
the socket open for other sessions.

```json
{ "type": "error", "code": "unauthorized", "message": "Invalid runner token" }
```

A token that no longer holds closes the connection with `token_superseded`
or `unauthorized` (see "Runner tokens"); the frame that met the refusal is
not handled.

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

`orchestrator.response`: the answer to an `orchestrator.request`, echoing
its `requestId`: `result` is `{ status: "ok", response }` (the body of the
request's `op`) or `{ status: "error", error: { code, message } }`.

```json
{
  "type": "orchestrator.response",
  "requestId": "5d1e…00a6",
  "sessionId": "0190…2e70",
  "result": {
    "status": "error",
    "error": {
      "code": "limit_reached",
      "message": "This orchestrator already has 16 workers alive."
    }
  }
}
```

`browser.request`: a command of the Browser panel, or the start or stop of
the frame stream (see "Live browser"). Sent only to a runner that announced
`browser`; never stored nor resent.

```json
{
  "type": "browser.request",
  "requestId": "5d1e…00b1",
  "sessionId": "0190…2e72",
  "request": { "op": "navigate", "url": "http://localhost:8080/scoreboard" }
}
```

### Runner commands

Every command has `commandId`, `sessionId` and `kind`.

| Kind                        | Extra fields                                                                                               | Effect                                                                                                                                                                                       |
| --------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session.attach`            | `name`, `driver`, `repoUrl`, `nextSeq`; optional `model`, `effort`, `approvalMode`, `branch`, `baseBranch` | Prepare workspace, check out the session's branch, start driver with these settings, emit `session.ready`. Use `nextSeq` as the first seq.                                                   |
| `session.prompt`            | `text`; optional `attachments`, `source`, `authorId`                                                       | Emit `user.message` (the prompt is queued), run its turn when the previous ones ended.                                                                                                       |
| `session.permission`        | `requestId`, `decision`, `optionId`                                                                        | Resolve a pending permission request (see `choosePermissionOption`).                                                                                                                         |
| `session.cancel`            | (none)                                                                                                     | Cancel the running turn only. Queued prompts stay queued and the next one starts after the turn ends.                                                                                        |
| `session.cancel_prompt`     | `promptCommandId`                                                                                          | Drop a queued prompt (`prompt.cancelled`, reason `user`). Rejected when its turn started or it is unknown.                                                                                   |
| `session.edit_prompt`       | `promptCommandId`, `actorId`, `text`, optional `attachments`                                               | Edit a waiting prompt. Omitting files preserves them. Writes `prompt.edited`.                                                                                                                |
| `session.reorder_prompts`   | `actorId`, `promptCommandIds`                                                                              | Replace the complete queue order. Writes `prompts.reordered`.                                                                                                                                |
| `session.configure`         | optional `model`, `effort`, `approvalMode`, `agentOptions`                                                 | Change the agent settings (absent: unchanged, `null`: default), emit `session.configured`.                                                                                                   |
| `session.detach`            | `reason`                                                                                                   | Abort startup or cancel the turn, drop queued prompts (`prompt.cancelled`, reason `detached`, from runners with `session.cancel_prompt`), close the driver and emit `session.detached` last. |
| `session.stop_task`         | `taskId`                                                                                                   | Stop a running background task (`task.ended`, status `stopped`, naming the command). Rejected when unknown, ended or not stoppable.                                                          |
| `session.link_pull_request` | `requestId`, `origin`, `number`, `title`, `draft`, `headRef`, `baseRef`                                    | Emit `pull_request.linked` and answer the agent's waiting request `requestId` (null: none) with the pull request.                                                                            |
| `session.fail_pull_request` | `requestId`, `code`, `message`                                                                             | Emit `pull_request.failed` and answer the agent's waiting request with the error.                                                                                                            |
| `session.run_script`        | `cueId`, `title`, `command`, `timeLimitMinutes` (1 to 30)                                                  | Run a command cue in the workspace (`script.started`, `script.finished`). Rejected before the agent started or while another command cue runs.                                               |
| `session.stop_script`       | `scriptCommandId`                                                                                          | Stop the run of that `session.run_script` (`script.finished`, `stopped`). Rejected when unknown or finished.                                                                                 |
| `session.network_denied`    | `host`, `port`                                                                                             | Emit `network.denied`: the egress proxy refused a connection of the sandbox (see "Network egress"). Rejected once the session is detached.                                                   |

`session.attach.branch` is the session's branch (`workerBranchName`, the
strict `GitBranchNameSchema`); `baseBranch` the branch to start it from
(`GitRefNameSchema`, the rules of `git check-ref-format --branch`: a name
git could read as an option or a revision expression is refused); absent:
the repository's default branch. A runner without `git.branches` ignores
both and stays on the cloned branch.

`session.attach` also takes an optional `scripts`: the project's enabled
Setup and Cleanup steps when the session was created (`RunnerScripts`,
built with `toRunnerScripts`), sent only to a runner that announced
`scripts` (see "Scripts").

`session.attach` also takes an optional `role`, the session's role
(`worker`, `orchestrator`, `reviewer`); absent: `worker`. The server sends it
to every runner. A runner
that announced `orchestrator.tools` gives the agent of an `orchestrator`
session the orchestrator tools; an older runner ignores the field, and the
session is then a chat without tools. The role only says which tools to
offer: the server authorizes every tool request from its own rows.

The optional `session.attach.agentInstructions` holds the organization's
custom Markdown captured when the session first starts. Organization
administrators can read or replace it for future sessions with
`GET` or `PUT /api/organizations/:id/agent-instructions` using
`{ "markdown": "..." }`. The limit is 64 KiB of UTF-8 text. An empty
value clears the organization text. A runner combines the snapshot with
built-in instructions for the session role and writes the result in the
agent's session-local home before starting it (`.claude/CLAUDE.md` and
`.codex/AGENTS.md`). Each session keeps its snapshot across restarts.
An absent field means the runner uses the built-in instructions alone.

`session.attach.repositories` carries the frozen checkout list from the
session row. The same list is resent for recovery. A runner advertising
`git.repositories` prepares the primary first, then the remaining checkouts
under their saved folder names. In a shared sandbox, each session has a
directory of linked worktrees and the saved repository layout must match
the source session. A single-repository session uses its historical working
directory. A runner without this capability can still attach a single
repository and is refused for multiple repositories.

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
{ "type": "command", "command": { "kind": "session.attach", "commandId": "6f1c…", "sessionId": "0190…2e5f",
  "name": "speed-trap", "driver": "claude-code", "repoUrl": "https://github.com/example/cctf-2.git", "nextSeq": 2,
  "branch": "orch/speed-trap/root", "baseBranch": "main" } }
{ "type": "command", "command": { "kind": "session.prompt", "commandId": "7a2d…", "sessionId": "0190…2e5f",
  "text": "The checks of pull request #95 failed on 0a1b2c3: build. Fix them and push.",
  "source": { "kind": "ci_failure", "pullRequestNumber": 95, "headCommit": "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567", "attempt": 1, "checks": ["build"] } } }
{ "type": "command", "command": { "kind": "session.link_pull_request", "commandId": "0190…2e02", "sessionId": "0190…2e5f",
  "requestId": "pr-1", "origin": "agent", "number": 95, "title": "feat: add Speed Trap", "draft": false,
  "headRef": "orch/speed-trap/root", "baseRef": "main" } }
{ "type": "command", "command": { "kind": "session.fail_pull_request", "commandId": "0190…2e06", "sessionId": "0190…2e5f",
  "requestId": "pr-2", "code": "no_branch", "message": "The branch is not on the git host yet." } }
{ "type": "command", "command": { "kind": "session.run_script", "commandId": "0190…2ec3", "sessionId": "0190…2e81",
  "cueId": "0190…2ec1", "title": "Run checks", "command": "python3 tools/gzctf.py check", "timeLimitMinutes": 30 } }
{ "type": "command", "command": { "kind": "session.stop_script", "commandId": "0190…2ec4", "sessionId": "0190…2e81",
  "scriptCommandId": "0190…2ec3" } }
```

### Capabilities

A runner lists what it supports in `hello.capabilities`
(`RUNNER_CAPABILITIES`). The server sends a command an older runner would
not understand only to a runner that announced its capability (an older
runner fails to parse an unknown command kind, and the command would be
resent on every connection):

| Capability               | Means the runner                                                                                                  |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `session.configure`      | handles `session.configure`, writes `session.configured`, and starts with the agent settings of `session.attach`  |
| `session.cancel_prompt`  | handles `session.cancel_prompt` and writes `prompt.cancelled`                                                     |
| `prompt.attachments`     | handles `attachments` on `session.prompt`, downloading and checking their bytes (see "Attachments")               |
| `approval_modes`         | applies the session's approval mode to permission requests (`decideApproval`)                                     |
| `agent_options`          | takes `agentOptions` on `session.attach` and `session.configure` (see "Agent options")                            |
| `agent.models`           | writes `agent.models`                                                                                             |
| `plan.updated`           | writes `plan.updated`                                                                                             |
| `tool.updated`           | writes `tool.updated`, and the detail fields of `tool.call` and `tool.result` its driver knows                    |
| `tasks`                  | writes `task.started`, `task.updated`, `task.ended`, and handles `session.stop_task`                              |
| `files.changed`          | writes `files.changed` at the end of turns                                                                        |
| `usage.updated`          | writes `usage.updated` when its driver reports usage                                                              |
| `workspace.rpc`          | answers `workspace.request`                                                                                       |
| `git.credentials`        | gets git's credentials from the server, registers each for redaction and stores none (see "Git credentials")      |
| `git.branches`           | checks out the `branch` of `session.attach` from `baseBranch`, writes `branch.created` and `branch.pushed`        |
| `pull_requests`          | writes `pull_request.requested`, handles `session.link_pull_request` and `session.fail_pull_request`              |
| `prompt.source`          | copies the `source` of `session.prompt` into `user.message`, and always writes `turn.started.commandId`           |
| `reviews`                | in a reviewer session, checks out the commit of a `review_request` prompt and writes `review.submitted`           |
| `orchestrator.tools`     | gives an `orchestrator` session's agent its tools (`orchestrator.request`), writes `worker.spawned`               |
| `orchestrator.prompts`   | copies the prompt sources `orchestrator` and `worker_waiting` into `user.message`                                 |
| `worker.updates`         | sends worker reports and activity transitions, and accepts `worker_report` prompts                                |
| `browser`                | writes the `browser.*` events, answers `browser.request`, sends browser frames while a stream is started          |
| `redaction.stream`       | redacts across chunks, tool events and synthetic message IDs (`SecretStream`, see "Orchestrator agent")           |
| `scripts`                | runs the `scripts` of `session.attach`, handles `session.run_script` and `session.stop_script`, writes `script.*` |
| `environment`            | gets the project's environment from the server, registers each value for redaction, stores none                   |
| `project.mcp`            | requests project MCP declarations with the environment and supplies them at agent startup                         |
| `artifacts`              | gives the agent its artifact tool, uploads the files (see "Artifacts"), writes `artifact.created`                 |
| `automation.prompts`     | copies the prompt source `automation` into `user.message`                                                         |
| `command.receipts`       | persists command receipts until settlement and reconciles them on reconnect                                       |
| `session.recovery`       | reports surviving workspaces and handles a recovery attach after loss of the buffer                               |
| `agent_credential.fetch` | fetches the agent credential sealed to its sandbox's key before Setup, hands it to the agent process only         |
| `model_gateway`          | applies a credential's `modelGateway`: points the agent CLI at the server's model gateway with the gateway token  |
| `network.denied`         | handles `session.network_denied` and writes `network.denied`                                                      |
| `workspace.seed`         | a linked (`sharedWorkspace`) session clones its common checkout when it is missing, so a shared sandbox can reset |

The current runner announces `session.configure`, `session.cancel_prompt`,
`approval_modes`, `agent.models` and `workspace.rpc`, and `browser` when a
Chromium binary is installed in its sandbox. It rejects
(`command.reject`) the commands of the capabilities it does not announce
(`session.stop_task`, `session.link_pull_request`,
`session.fail_pull_request`) if it receives them, so a stray one is not
resent forever. Event-only capabilities tell the
UI whether a missing event means "not yet" or "this runner never writes it"
(for example: usage unknown).

What the server does without a capability: it attaches a session whose
repository needs a credential only to a runner with `git.credentials`; it
sends `source` only with `prompt.source`, and sends no automatic prompt (a
fix, review comments, a review request) to a runner without it, so the log
never shows as the user's a prompt the user did not write; it starts a
review only with a reviewer runner that announced `reviews`; and without
`pull_requests` the pull request it opened or found is still linked in its
own rows, only the timeline has no line for it. It sends a prompt whose
source is `orchestrator` or `worker_waiting` only to a runner that announced
`orchestrator.prompts`. Without it, `message_worker` answers `unsupported`
and no notice is sent to a waiting worker's parent. For a first prompt,
`create_worker` checks the selected runner before provisioning and the
server checks its announcement again before dispatch (see "Worker start").
It answers `unsupported` to a browser command or viewer when the session's
runner did not announce `browser`. It
returns the agent's own text of a worker to an orchestrator
(`read_worker_output`) only when the worker's runner announced
`redaction.stream`, and leaves it out otherwise.
It sends `scripts` on `session.attach` only to a runner that announced
`scripts`. It attaches a session whose project has an enabled Setup step
only to a runner that announced `scripts`, and one whose project has a set
environment variable only to a runner that announced `environment`, as it
does for `git.credentials`: a new sandbox always runs such a runner, and an
older one would start the agent without them. It attaches a `claude-code`
session in a sandbox it provisioned with a credential key only to a runner
that announced `agent_credential.fetch`: an older one only reads the token
from the container environment, which the server no longer sets there (see
"Agent credential"). It issues a model gateway credential only to a runner
that announced `model_gateway` (an older one would send the gateway token to
the vendor): for a session that would use the gateway, the credential route
answers `not_configured` and the session fails with a reason that says to
rebuild the agents image (see "Model gateway"). It answers `unsupported` (409) to a command
cue for a session whose runner did not announce `scripts`. It sends a
prompt whose source is `automation` only to a runner that announced
`automation.prompts`, as for `orchestrator.prompts`. An artifact is only
saved by a runner that announced `artifacts`: the server needs nothing from
an older one. It sends `session.network_denied` only to a runner that
announced `network.denied`, and settles one stored for an older runner
with an error, so it is not resent forever; the server's log line stays
the record of the refusal.

Two additions go from the runner to the server, so the rule is the other
way round: a runner sends them only once the server showed that it knows
them. A runner sends `orchestrator.request` only for a session whose
`session.attach` carried the `orchestrator` role, which an older server never
sends. It sends a binary frame only for a stream a `browser.request` started.
As for every event type, the server is deployed before any runner writes
`worker.spawned`, a `browser.*`, a `script.*` or an `artifact.created`
event. A runner calls the environment route and the artifact upload route
only once the server attached it with the capability's commands, which an
older server never sends.

### Runner suspension

The sandbox runner exits with status `75` after graceful suspension on
SIGTERM, SIGINT, or expiry of the orphan stop delay the server gives it (30
minutes with Docker, never on Kubernetes). The timer
runs until the first `welcome` and starts again on disconnection. A new
`welcome` cancels it. The runner closes its agent and preserves unacknowledged
events on the workspace volume for replay on wake. The server interprets
status `75` with a retained volume as sleeping. A second signal during
shutdown forces the runner to exit with status `1`.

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
   The server handles a connection's messages one at a time and stops
   reading its socket while the frames waiting for their turn reach its
   inbound budget (`ORCH_RUNNER_INBOUND_*`, see the server README), so a slow
   ingest backs up into the runner's socket instead of the server's memory.
4. Only the current connection of a sandbox may write events or ack commands:
   when a new connection replaces an older one, messages still queued from
   the older one are dropped. When the newer one reached another server
   instance, the older one is refused once the newer `hello` is recorded
   (its id is stored on the sandbox row, see ARCHITECTURE.md, "Event log and
   resend protocol") and closed with WebSocket code `4000`, without an
   `error` message: its runner already uses the newer one.
5. The server reads pending commands in outbox order on hello, on a bus
   signal, and every two seconds. For a runner with `command.receipts`, it
   retries a pending id on the same connection at most once every ten
   seconds. Retries wait when incoming frames are queued or the connection
   is paused. Older runners receive each pending id once per connection
   and keep their existing receipt-cache behavior. See "Command receipt
   settlement" below.

These rules give one ordered, duplicate-free history while the runner's disk
and volume are healthy. They do not recover events lost to a crash or a
forced stop (a `session.history_incomplete` marker records the possibility)
or to a lost or corrupt runner volume.

### Command receipt settlement

A runner advertising `command.receipts` atomically persists the processed
id with the command's recoverable state before sending `command.ack`. It
keeps that receipt across restarts and deduplicates redelivery until the
server confirms settlement.

A supporting server replies with optional `welcome.commandReceipts: true`
only when the runner announced the capability. After committing an ack, the
server sends `command.settled`. The message carries `sessionId` and a list
of settled `commandIds`. The runner can then remove those ids from its
receipt store.

On each connection with `welcome.commandReceipts: true`, the runner sends
`command.receipts` with its remaining `commandIds`, in batches of at most 500. The server sends `command.settled` only for ids in that sandbox whose
outbox rows are already acked or rejected. A pending id is still eligible
for ordinary redelivery. A receipt missing from the response stays on disk.
This recovers a confirmation lost after the server committed, including
across a restart of either process. A newer runner connected to an older
server keeps receipts until it can reconcile them with a supporting server.

## REST API

All routes are under `/api`. JSON bodies; errors are
`{ "statusCode": 400, "error": "Bad Request", "message": "..." }`. All routes
except login, the sign-in routes under `/api/auth/sso`, first-run setup,
health, metrics and the git host webhooks require the session cookie, or a
scoped personal access token on the routes listed in
[the HTTP API guide](api.md); the routes under `/api/source-control` and
`/api/sso` require an admin's (see "Source control" and "Single sign-on").
Routes under `/api/runner` use a runner token. `/api/metrics` uses the metrics
bearer token instead (docs/observability.md). The server checks ownership and
instance administrator privileges for both login and personal access token
requests. With organizations, a route that acts on a project or one of its
resources also needs a role in the project's organization (see "Organizations
and access").

Every answer under `/api`, errors included, carries `x-orch-build`
(`WEB_BUILD_HEADER`): the build id of the web app the server serves, read at
startup from the `build-id` file (`WEB_BUILD_ID_FILE`) the web build writes
next to its `index.html`. The id is the start of the SHA-256 of the built
files (`WEB_BUILD_ID_PATTERN`): the same sources give the same id on every
server of a release, and any change to the built app changes it. A server
without a built web app, or with a missing or unreadable `build-id`, sends no
header and starts as usual. The build also writes the id into its
`index.html`, as `<meta name="orch-build">` (`WEB_BUILD_META`): the page is
revalidated on every load, while chunks keep the bytes their year-long cached
names were made from. The web app compares the header with the id of the page
it loaded: once an answer differs, it shows "The app was updated. Reload this
tab." with a Reload button, on every page, signed in or not, and a response
it cannot parse is reported as "This page needs a reload." The ids have no
order, so the notice never says which build is newer. It never reloads by
itself, and an answer with its own id afterwards (another server during a
rolling update) does not hide it.

| Method and path                                  | Body                                | Response                                                                          |
| ------------------------------------------------ | ----------------------------------- | --------------------------------------------------------------------------------- |
| `GET /api/health`                                |                                     | `{ "status": "ok" }`, as `/api/health/ready`                                      |
| `GET /api/health/live`                           |                                     | `{ "status": "ok" }`; never reads the database                                    |
| `GET /api/health/ready`                          |                                     | `{ "status": "ok" }`; 503 when Postgres is down or a migration is missing         |
| `GET /api/metrics`                               |                                     | Prometheus text, with `Authorization: Bearer`; 404 without `ORCH_METRICS_TOKEN`   |
| `POST /api/auth/login`                           | `{ email, password }`               | `Me`, sets the cookie                                                             |
| `POST /api/auth/logout`                          |                                     | 204                                                                               |
| `GET /api/auth/me`                               |                                     | `Me`                                                                              |
| `PATCH /api/auth/me`                             | `ProfileUpdate`                     | `Me` with the updated display name                                                |
| `GET /api/auth/me/avatar?v=…`                    |                                     | Current avatar bytes for the caller; 404 for a missing or stale version           |
| `PUT /api/auth/me/avatar`                        | Raw image bytes                     | `Me` with the new avatar URL; 413 for over 1 MiB, 415 for an unsupported format   |
| `DELETE /api/auth/me/avatar`                     |                                     | `Me` with the avatar removed                                                      |
| `GET /api/setup`                                 |                                     | `{ needed }`: true while no account exists                                        |
| `POST /api/setup`                                | `{ token, email, password }`        | `Me`, sets the cookie; 403 wrong or expired token; 409 once an account exists     |
| `GET /api/auth/sso`                              |                                     | `SsoLoginOptions`: the identity providers of the login page                       |
| `POST /api/auth/sso/:slug/start`                 | `SsoStartRequest`                   | `SsoStart`, sets the `orch_sso` cookie; see "Single sign-on"                      |
| `GET /api/auth/sso/:slug/callback`               | query: `code`, `state`, `iss`       | 303, sets the session cookie; on failure 303 to `/login?sso_error=`               |
| `GET /api/drivers`                               |                                     | `DriverInfo[]`: `{ id, available, reason }` per driver                            |
| `GET /api/pins?organizationId=`                  |                                     | `SidebarPins`, the caller's visible personal pins and pinned session summaries    |
| `PUT /api/pins/:kind/:id?organizationId=`        |                                     | 204, pins a readable project or session for the caller                            |
| `DELETE /api/pins/:kind/:id?organizationId=`     |                                     | 204, unpins a readable project or session for the caller                          |
| `PATCH /api/pins/order?organizationId=`          | `ReorderPins`                       | 204, saves the order within a visible pinned group, or 409 if the group changed   |
| `GET /api/projects`                              |                                     | `Project[]` (`ProjectListSchema`), by name, archived ones included                |
| `POST /api/projects`                             | `CreateProjectRequest`              | 201 `Project`                                                                     |
| `GET /api/projects/:id`                          |                                     | `Project`                                                                         |
| `PATCH /api/projects/:id`                        | `UpdateProjectRequest`              | `Project`                                                                         |
| `GET /api/projects/:id/board`                    |                                     | `Board` (`buildBoard`)                                                            |
| `GET /api/projects/:scope/stream`                |                                     | SSE, see "Project stream"; `:scope` is a project id or `none`                     |
| `GET /api/projects/:id/orchestrator`             |                                     | `OrchestratorHome`, see "Orchestrator agent"                                      |
| `POST /api/projects/:id/orchestrator/open`       |                                     | 200 `OrchestratorHome`                                                            |
| `POST /api/projects/:id/orchestrator`            | `EnsureOrchestratorRequest`         | Starts the sandbox. 201 `OrchestratorHome` for a new conversation, 200 otherwise. |
| `POST /api/projects/:id/orchestrator/clear`      | `ClearOrchestratorRequest`          | 200 `OrchestratorHome` for the fresh conversation                                 |
| `GET /api/projects/:id/orchestrator/archive`     |                                     | `OrchestratorArchive` with archived conversation links                            |
| `GET /api/sessions?projectId=&archived=`         | query: `SessionListQuery`           | `SessionSummary[]`, newest first, at most 500                                     |
| `POST /api/sessions`                             | `CreateSessionRequest`              | 201 `SessionDetail`                                                               |
| `GET /api/sessions/:id`                          |                                     | `SessionDetail`                                                                   |
| `PATCH /api/sessions/:id`                        | `UpdateSessionRequest`              | `SessionDetail`                                                                   |
| `GET /api/sessions/:id/pull-request`             |                                     | `PullRequestDetail`; 404 when the session has none, 501 when no host serves it    |
| `GET /api/sessions/:id/pull-request/document`    |                                     | `PullRequestDocument` (description, changed files), live from the host, see below |
| `GET /api/sessions/:id/issue`                    |                                     | `SessionIssueDocument`, live from the tracker; 404 when none, see below           |
| `GET /api/sessions/:id/issues/lookup?ref=…`      |                                     | `IssueReferenceLookup`: identity and state of referenced issues, see below        |
| `GET /api/sessions/:id/activity?limit=`          |                                     | `ActivityEntry[]`, see "Activity"                                                 |
| `GET /api/sessions/:id/events?after=0&limit=500` |                                     | `EventsPage`                                                                      |
| `GET /api/sessions/:id/stream`                   | `Last-Event-ID` header or `?after=` | SSE                                                                               |
| `GET /api/usage`                                 |                                     | `UsageReport[]` for the signed-in user, see "Usage meters"                        |
| `POST /api/sessions/:id/prompts`                 | `{ text }`                          | 202 `CommandAccepted`                                                             |
| `DELETE /api/sessions/:id/prompts/:commandId`    |                                     | 202 `CommandAccepted`; 409 when the prompt is not queued                          |
| `POST /api/sessions/:id/config`                  | `SessionConfigRequest`              | 202 `CommandAccepted` (`session.configure`)                                       |
| `POST /api/sessions/:id/permissions/:requestId`  | `{ decision, optionId? }`           | 202 `CommandAccepted`; 409 when `optionId` is unknown or contradicts `decision`   |
| `POST /api/sessions/:id/cancel`                  |                                     | 202 `CommandAccepted`                                                             |
| `POST /api/sessions/:id/stop`                    |                                     | 202 `SessionDetail`                                                               |
| `POST /api/sessions/:id/pull-request`            | `OpenPullRequestRequest`            | 201 `PullRequestDetail`, 200 when it existed (see "Opening a pull request")       |
| `POST /api/runner/sessions/:id/git-credential`   | `GitCredentialRequest`              | `GitCredentialResponse`; runner token only (see "Git credentials")                |
| `DELETE /api/sessions/:id`                       |                                     | 204 (stopped sessions only; removes the volume)                                   |
| `POST /api/attachments`                          | file bytes, see "Attachments"       | 201 `AttachmentRef`                                                               |
| `DELETE /api/attachments/:id`                    |                                     | 204; 404 `not_found`, 409 `in_use` once a prompt named it (see "Attachments")     |
| `GET /api/sandboxes/:id`                         |                                     | `SandboxSummary`                                                                  |
| `POST /api/webhooks/github`                      | a signed GitHub webhook delivery    | 202; for the `ORCH_GITHUB_*` App, see [github.md](github.md), "Webhook"           |

`Me` omits `displayName` and `avatarUrl` when unset. `ProfileUpdate` accepts
`{ displayName }` with 1–64 characters after trimming, or null to clear it.
Avatar uploads accept PNG, JPEG, and WebP based on the bytes. The returned
URL contains a new version after every upload and serves the image only to
the owning account with a valid session cookie. Responses use the detected
image content type and private cache revalidation. A valid OIDC `name`
claim prefills the display name for accounts created during OIDC sign-in.

Login returns `429 Too Many Requests` with `Retry-After: 60` after five
admitted attempts per case-insensitive email in a fixed 60-second window.
The quota applies before password verification, including for unknown emails.
A server with four password checks in flight returns `429` with
`Retry-After: 1` and leaves the email quota available for a retry.

First-run setup (see ARCHITECTURE.md, "First admin") takes the one-time
token printed in the server logs. Its body is checked on the server
(`SetupRequestSchema` in `apps/server/src/auth/setup.controller.ts`; the
setup DTOs are not in `packages/protocol`). The password follows the reset
rules (400). Attempts share one global quota, five per 60 seconds
(`429`, `Retry-After: 60`), and four checks in flight (`Retry-After: 1`).

Bodies extended with the projects, board and composer contracts:

- `CommandAccepted` contains `commandId` and `mayBeCancelledOnStop: true`
  (also the default when parsing older responses). The 202 confirms the
  command was queued. Stopping can cancel a queued command before it
  takes effect. Session input commands that lose the race to stop return 409.
- `POST /api/sessions` (`CreateSessionRequest`) also takes `projectId`,
  `role` (default `worker`), `title`, `parentSessionId`, `model`, `effort`
  (null: default) and `approvalMode` (absent: see "Approval modes",
  defaults: `auto` for a role never set, within the workspace maximum). With a
  `projectId` the session clones the project's repository (`repoUrl` absent
  or equal, else 400) and a worker gets its branch; an unknown or foreign
  project or parent is 404, an archived project 409, a parent in another
  project 400. The resolved agent settings (see "Agents") are stored and
  returned. The event and attach command carry the driver and any resolved
  model and effort, and the approval mode.
- `POST /api/sessions/:id/prompts` (`PromptRequest`) also takes
  `attachmentIds` (default `[]`, at most 10, no duplicates). Prompt admission
  records a `session.prompt` audit event with the actor, session id, and command
  id. The audit event omits the prompt text.
- A session's snapshots expose `canWrite` and, when refused, a machine-readable
  `writeDeniedReason` (`not_collaborator`). Session writes are permitted for the
  session owner, invited collaborators who retain read access, and owners of
  the session's organization, provided the actor can read that session.
  A personal session has no organization-owner override. A project
  orchestrator conversation is private to its owner. Readable sessions return HTTP
  403 with code `session_write_forbidden` for unauthorized writes.
- A handoff pauses prompt admission for eligible writers and sets `canWrite`
  to false with `writeDeniedReason: handoff_pending` until the runner confirms
  resolution. The caller retains permission to manage the session.
- `GET /api/sessions/:id/collaborators` returns the owner and collaborators.
  Owners and organization owners can search eligible project readers with
  `GET /api/sessions/:id/collaborators/candidates?q=`, invite an account by
  `POST /api/sessions/:id/collaborators` with `{ userId }`, and remove one with
  `DELETE /api/sessions/:id/collaborators/:userId`. A collaborator may remove
  their own invitation. Successful grants and revocations and refused attempts
  are audited as `session.collaborator_add` or `session.collaborator_remove`.
- `GET /api/drivers` (`DriverInfo`) also returns `models` and
  `modelsSource` (see "Driver catalog"): a catalog for the selected or
  default account, or the user's last driver report when no account is
  selected (`reported`). Otherwise it returns the static list (`static`).
  Account catalogs include `modelsFetchedAt` when the fetch time is known.
- `SessionSummary` and `SessionDetail` also return the session metadata
  (see "Session metadata"); `pullRequest` is the pull request the server
  follows for the session, null while it has none (always null on a server
  without a git host).
- `SessionSummary` and `SessionDetail` also return `automation` (see
  "Session automation"). A new worker starts with its project's
  `settings.workerAutomation`.
- `PATCH /api/sessions/:id` (`UpdateSessionRequest`) also takes `automation`,
  the toggles to change.
- `Project` also returns `defaultBranchAuto` and the whole `settings` (see
  "Project settings"), the stored settings with their defaults.
  `PATCH /api/projects/:id` (`UpdateProjectRequest`) also takes
  `defaultBranchAuto` and `settings`.
- `GET /api/sessions/:id/pull-request` answers the stored copy, never a call
  to the git host, also after the connection that served it was removed.
  A session without a pull request whose repository no connection serves
  (see "Source control", "Which connection serves a repository") answers 501 with a
  `PullRequestApiError` body whose `code` is `not_configured`, as a server
  without a git host always did; another user's session is 404, as
  everywhere.
- Sidebar pins belong to a user and their selected organization. Repeated pin and
  unpin operations are idempotent. Access loss and archiving hide the pin until
  the resource is visible again. Deleting the resource removes the pin.
  The legacy session PATCH field `pinned` and session summary field `pinnedAt`
  operate on the caller's personal pin.
- `GET /api/sessions/:id/activity?limit=` answers the rows of the Activity
  section (`ActivityEntry[]`, see "Activity"), with or without a git host.
- `Me` also returns `admin` (see "Source control", "Who manages them"),
  and `Project` also returns `sourceControl`, the connection that serves its
  repository (provider, VCS, status, capabilities) or null. Both are optional rather than defaulted: absent means
  a server from before source control connections (not an admin, nothing said
  about the host).
- `Me` returns the deployment organization in `currentOrganization`, and
  `Project` returns `organizationId`. Older servers can omit these fields.
  `CreateProjectRequest` also takes `organizationId`, and
  `GET /api/projects`, `GET /api/sessions`, `GET /api/automations` and
  `GET /api/artifacts` take an `organizationId` query.

### First-task onboarding

- `GET /api/onboarding` returns `{ "dismissed": true }` after the signed-in
  user skips setup. Otherwise it returns `dismissed: false` and readiness
  for four steps in order: `project`, `repository`, `agent` and
  `task`. Steps report `done`, `next` with an action, or `blocked` with a
  reason and an action when the caller can address it. Possible actions are
  `create_project`, `source_control`, `agent_accounts` and `start_task`.
- Readiness uses visible, active projects in the current organization, Git
  host connections and repository grants, personal or shared agent account
  availability, and sessions the caller started. Transfer does not change
  who started a session.
- `POST /api/onboarding/dismiss` returns `{ "dismissed": true }`. It is
  idempotent and stores only the first dismissal time for the signed-in user
  and their current organization.

### Session handoff

The current owner of a project worker or an organization owner can request
or cancel its handoff. The recipient can accept or decline. They must be an
active organization member who can read the project session. Unrelated members
with session access receive 403 when attempting to act. A caller without
project access receives 404. Continuation routes retain their own access rules.

| Method and path (under `/api/sessions/:id/handoff`) | Input and response                                                                                                                            |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /receivers`                                    | `[{ id, email }]` for teammates who can read the session, excluding its current owner.                                                        |
| `POST /transfer`                                    | `{ receiverId, note? }` (optional note up to 4,000 characters). Returns the pending handoff with 202.                                         |
| `GET /request`                                      | The current handoff or null after the runner completes the transition.                                                                        |
| `POST /accept`                                      | `{ handoffId, driver?, model?, agentAccountId? }`. Returns the accepted handoff with 202.                                                     |
| `POST /decline`                                     | `{ handoffId }`. Returns the declined handoff with 202.                                                                                       |
| `POST /cancel`                                      | `{ handoffId }`. Returns the cancelled handoff with 202.                                                                                      |
| `POST /continuation`                                | No body. Returns 202 with the current draft or requests a new agent turn for a note.                                                          |
| `GET /continuation`                                 | Returns the current `Continuation`, or null before a note is requested.                                                                       |
| `POST /continuation/start`                          | `{ draftId, driver, model, effort?, note }`. Pass null for the driver's default model. Returns 202 with the successor id after scheduling it. |

The server stores the request in Postgres, fences prompt submission and
turn admission, invalidates the session's git and model-gateway tokens, and
sends the recipient a `session_handoff_requested` notification through the
configured channels. The request names its participants and expiration
and is `pending`, `accepted`, `declined`, `cancelled`, or `expired`.
Invitations expire after 24 hours.

The `session.handoff` capability enables the durable `session.handoff`
command. Its `transition` names the request, actor, sender, recipient and
action. For `requested`, the runner aborts the active turn, cancels remaining
prompts with reason `handoff`, closes the agent, and records the matching
`session.handoff` event. Cancelling queued prompts prevents earlier
instructions from starting automatically when the handoff ends.

Acceptance requires that pause confirmation. The server selects a
recipient-owned connected agent account for personal-account routes or keeps
the configured operator credential for server-credentialed routes. It updates session and sandbox
ownership and queues the accepted transition. The recipient can select
another connected agent and model if the current agent has no account.
When the credential mount or agent driver changes, the server recreates
compute on the retained workspace before dispatching acceptance. The runner
drops the earlier auth files and git helper credentials, then starts the
selected agent through the existing credential delivery path. Git requests
subsequently use a recipient connection with a current repository grant.
The runner's accepted event confirms readiness and lifts the prompt fence.
Decline, cancellation and expiry restart the sender's agent without
starting a turn. The runner sequences each transition in the timeline.

A continuation asks for a note in an ordinary turn, waking the source sandbox
if necessary. The server stores its answer as a draft for review. If the source
sleeps again, the successor can still start and the old session stops after the
successor is ready. The response has `id`, `status`, `note`,
`successorId`, and `error`. The last three may be null. The status starts
at `writing`, then becomes `draft`, `starting`, and `continued`.
A cancelled, unsuccessful, or empty note turn, or a failed successor
startup, produces `failed`. For failed startup the edited note can be
submitted again with the same draft id. Requests for the current note and
retries of a successful start return the existing draft or successor.
Requests that would conflict with an open or queued turn return 409.

The successor has the same project and owner. Its own branch is created
from the pushed tip of the source branch. Push the work you want the new
agent to have before starting it. The successor attach command sets
`baseBranch` to the source branch and `requireBranch: true`, so a missing
base or checkout failure prevents readiness. The successor receives the
edited note as its first prompt. Once it reports ready, a durable job
requests the source stop. `session.continued_from` and
`session.continued_in` each carry the other `sessionId`. The latter
is appended once the source runner has released its sequence.

The audit actions are `session.handoff_request`, `session.handoff_accept`,
`session.handoff_decline`, `session.handoff_cancel`, `session.handoff_expire`,
`session.continuation_request` and `session.continuation_start`. Audit
metadata contains request identifiers. The note lives in the invitation,
session history and continuation draft where applicable.

### Session history pages

`GET /api/sessions/:id/events` returns an `EventsPage` with `events`,
`nextAfter`, and `hasMore`. The `after` parameter is an exclusive sequence
cursor (default 0). The `limit` parameter is a maximum event count from
1 to 1,000 (default 500).

Pages contain a contiguous prefix of the remaining history in sequence order,
bounded by the count and 4 MiB. The byte calculation uses each stored JSON payload and a fixed
allowance for the event envelope and overhead. The page ends before the first
event that would exceed either bound. If the first event alone exceeds the byte
limit, the page contains one nonfatal `agent.error` marker with code
`history_event_too_large` at that event's sequence and timestamp. Stored history
retains the original event.

Use the returned `nextAfter` for the next request while `hasMore` is true.
`nextAfter` is the last returned sequence, including an omission marker, or the
input `after` when the page is empty. A page may have more history even when it
contains fewer events than requested.

### Personal access tokens and outgoing webhooks

The [HTTP API guide](api.md) covers token creation, scopes and revocation as
well as the outgoing webhook settings routes, delivery payloads and signature
verification. The request and response schemas are in
[`public-api.ts`](../packages/protocol/src/public-api.ts) and
[`outgoing-webhooks.ts`](../packages/protocol/src/outgoing-webhooks.ts).

### Project settings routes

| Method and path                                  | Body                                     | Response                                                            |
| ------------------------------------------------ | ---------------------------------------- | ------------------------------------------------------------------- |
| `GET /api/projects/:id/access`                   |                                          | `ProjectAccess`, see "Project visibility"                           |
| `PATCH /api/projects/:id/access`                 | `UpdateProjectAccess`                    | `ProjectAccess`                                                     |
| `GET /api/projects/:id/environment`              |                                          | `EnvironmentVariable[]` (no value), see "Environment"               |
| `GET /api/projects/:id/environment/inherited`    |                                          | Shared `EnvironmentVariable[]`, see "Organization secrets"          |
| `PUT /api/projects/:id/environment/:name`        | `PutSecretVariable`                      | 201 or 200 `EnvironmentVariable`; 409 `EnvironmentApiError`         |
| `POST /api/projects/:id/environment/import`      | `ImportEnvironmentRequest`               | `EnvironmentVariable[]`; 409 `EnvironmentApiError`                  |
| `DELETE /api/projects/:id/environment/:name`     |                                          | 204                                                                 |
| `POST /api/runner/sessions/:id/environment`      | runner token, `RunnerEnvironmentRequest` | `RunnerEnvironmentResponse`, for runners only (see "Environment")   |
| `GET /api/projects/:id/cues`                     |                                          | `Cue[]`, oldest first, see "Cues"                                   |
| `POST /api/projects/:id/cues`                    | `CreateCueRequest`                       | 201 `Cue`; 409 `CueApiError`                                        |
| `PATCH /api/cues/:id`                            | `UpdateCueRequest`                       | `Cue`                                                               |
| `DELETE /api/cues/:id`                           |                                          | 204                                                                 |
| `POST /api/sessions/:id/cues/:cueId/run`         |                                          | 202 `CueRunAccepted`; 409 `CueApiError`                             |
| `POST /api/sessions/:id/scripts/:commandId/stop` |                                          | 202 `CommandAccepted` (`session.stop_script`); 409 when not running |

### Planned routes

Contracts defined in `packages/protocol`; each is implemented by a later
pull request.

| Method and path                                           | Body                             | Response                                                                    |
| --------------------------------------------------------- | -------------------------------- | --------------------------------------------------------------------------- |
| `GET /api/sessions/:id/workspace/tree?path=`              | query: `WorkspaceTreeQuery`      | `WorkspaceListing`, see "Workspace RPC"                                     |
| `GET /api/sessions/:id/workspace/file?path=`              | query: `WorkspaceFileQuery`      | `WorkspaceFile`                                                             |
| `GET /api/sessions/:id/workspace/git`                     |                                  | `WorkspaceGitSummary`                                                       |
| `POST /api/sessions/:id/tasks/:taskId/stop`               |                                  | 202 `CommandAccepted` (`session.stop_task`); 409, see below                 |
| `GET /api/runner/sessions/:id/attachments/:attachmentId`  | runner token (see "Attachments") | the attachment's bytes, for runners only                                    |
| `GET /api/sessions/:id/reviews`                           |                                  | `SessionReviews`, see "Review"                                              |
| `POST /api/sessions/:id/reviews`                          | `RequestReviewRequest`           | 201 `ReviewRun`; 409 `ReviewApiError`                                       |
| `POST /api/reviews/:id/cancel`                            |                                  | `ReviewRun` (cancelled); 409 `already_finished`                             |
| `POST /api/reviews/:id/deliver`                           |                                  | 202 `CommandAccepted` for the worker prompt; 409                            |
| `PATCH /api/reviews/:id`                                  | `UpdateReviewRequest`            | `ReviewRun`; 409 `not_finished`                                             |
| `GET /api/notifications?limit=&before=`                   | query: `NotificationListQuery`   | `NotificationList`, see "Notifications"                                     |
| `POST /api/notifications/read`                            | `MarkNotificationsReadRequest`   | `NotificationCounts`                                                        |
| `DELETE /api/notifications`                               |                                  | 204: "Clear all"                                                            |
| `DELETE /api/notifications/groups/:sessionId`             |                                  | 204: clears one session group                                               |
| `GET /api/notifications/stream`                           |                                  | SSE, see "Notification stream"                                              |
| `GET /api/push/public-key`                                |                                  | `WebPushPublicKey`                                                          |
| `POST /api/push/subscriptions`                            | `PushSubscriptionRequest`        | 201 `PushSubscriptionInfo`                                                  |
| `POST /api/push/unsubscribe`                              | `PushUnsubscribeRequest`         | 204                                                                         |
| `POST /api/sessions/:id/browser/commands`                 | `BrowserCommand`                 | 204; `BrowserApiError`, see "Live browser"                                  |
| `GET /api/sessions/:id/browser/stream`                    | WebSocket upgrade                | the viewer stream (`browserStreamPath`), see "Live browser"                 |
| `GET /api/automations?projectId=`                         | query: `AutomationListQuery`     | `Automation[]`, by name, see "Automations"                                  |
| `POST /api/projects/:id/automations`                      | `CreateAutomationRequest`        | 201 `Automation`; 409/422 `AutomationApiError`, 422 `AgentSettingsApiError` |
| `GET /api/automations/:id`                                |                                  | `Automation`                                                                |
| `PATCH /api/automations/:id`                              | `UpdateAutomationRequest`        | `Automation`                                                                |
| `DELETE /api/automations/:id`                             |                                  | 204 (its runs too; their sessions stay)                                     |
| `GET /api/automations/:id/runs?limit=&before=`            | query: `AutomationRunListQuery`  | `AutomationRunPage`                                                         |
| `POST /api/automations/:id/run`                           |                                  | 201 `AutomationRun` (trigger `manual`); 409 `AutomationApiError`            |
| `POST /api/automations/preview`                           | `SchedulePreviewRequest`         | `SchedulePreview`; 422 `AutomationApiError` (`invalid_schedule`)            |
| `GET /api/artifacts?projectId=&sessionId=&limit=&before=` | query: `ArtifactListQuery`       | `ArtifactPage`, see "Artifacts"                                             |
| `GET /api/artifact-catalog`                               | query filters, see “Artifacts”   | `ArtifactCatalogPage`                                                       |
| `GET /api/artifacts/:id`                                  |                                  | `Artifact`                                                                  |
| `GET /api/artifacts/:id/content`                          |                                  | the bytes, as a download                                                    |
| `DELETE /api/artifacts/:id`                               |                                  | 204                                                                         |
| `POST /api/runner/sessions/:id/artifacts?…`               | runner token, the file's bytes   | 201 `Artifact` (200 for a repeated `requestId`), for runners only           |
| `GET /api/source-control/...`                             | see "Source control"             | the source control connections, for admins                                  |
| `/api/organizations/...`, `/api/invitations/...`          | see "Organizations and access"   | organizations, members and invitations                                      |
| `POST /api/webhooks/github/:connectionId`                 | a signed GitHub webhook delivery | 202, as `POST /api/webhooks/github`, for a connection's App                 |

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
  "automation": {
    "fixCiFailures": false,
    "fixReviewComments": false,
    "archiveOnMerge": false,
    "autoReview": false
  },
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
- The server reads one page at a time with a limit of 500 events and the same
  byte budget and omission rule as [session history pages](#session-history-pages).
  An oversized event is represented by the `history_event_too_large` marker
  with its original sequence as the SSE id. When the response buffer fills,
  the server waits for it to drain before writing another frame or reading
  another page. After 30 s without drain, it closes the connection so the
  client can reconnect from its last event id.
- `status` frames carry a `SessionDetail` snapshot on connect and after
  changes. Updates are coalesced during bursts and while the response is
  blocked. Status frames have no id and are not replayed.
- `pull-request` frames carry the session's `PullRequestDetail`, or `null`
  when it has none, and `reviews` frames its `SessionReviews` (see "Pull
  request" and "Review"). Like `status`: a snapshot on connect and after a
  change (the server re-reads its rows on a bus signal), no id, never
  replayed, coalesced. A client that does not know them ignores them.
- A comment line is sent every 15 s when the stream is idle to keep proxies
  from closing it.
- The server revalidates the login session before each page of events and
  status snapshot, and once a second while idle. It ends the response within
  two seconds of revocation or expiry under normal event-loop scheduling.
  A reconnect with the revoked or expired cookie returns 401.

## Projects

A project has one or more repositories and its settings (`packages/protocol/src/projects.ts`).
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

- `CreateProjectRequest` requires `name` and either `repositories` with
  exactly one `primary: true` entry or the legacy single `repoUrl`.
  Without `defaultBranch` the server reads the repository's default
  branch and uses `main` when it cannot. `branchPrefix`
  defaults to `orch` (`DEFAULT_BRANCH_PREFIX`); `color` and `initial`
  default to `defaultProjectColor(name)` and `projectInitial(name)`.
- `UpdateProjectRequest`: any of `name`, `defaultBranch`,
  `defaultBranchAuto`, `branchPrefix`, `color`, `initial`, `useRepositoryAvatar`
  (sets `Project.repositoryAvatar.enabled`, on by default, with a same-origin
  `url` when available), `archived` (sets or clears `archivedAt`) and `settings`
  (see "Project settings"), at least one. Repository settings have their own routes below.
- `Project.repoUrl` is deprecated and continues to return the current
  primary's URL. The project branch fields refer to the primary as well.
  New sessions snapshot the full checkout list and the primary URL at
  creation. Historical sessions keep their saved URL. Snapshots with several
  repositories use one checkout per workspace folder, primary first. Git
  branches, credentials and provider CLI calls operate on the selected
  checkout. The single-repository workspace layout stays the same.
- `defaultBranchAuto` (default `false` from older servers) is "auto" on the
  General tab: the project follows the repository's default branch on the
  remote. The server reads the remote's `HEAD` again before it creates a
  worker branch and updates `defaultBranch` when it moved. A project created
  without `defaultBranch` follows the remote; one created with it, or given
  one later, keeps it; `defaultBranchAuto: true` together with a
  `defaultBranch` is refused.
- Worker branches are `<branchPrefix>/<slug>/root` (`workerBranchName`),
  where the slug comes from the session name (`sessionSlug`: `Fix login
(v2)` gives `fix-login-v2`). The server makes the slug unique in the
  project (`elf-run`, `elf-run-2`). `root` leaves room for sibling branches
  of the same worker.
- `settings` holds the agents per role, the toggles new workers start with
  and the Setup and Cleanup scripts (see "Project settings"); every field
  has a default, so a stored `{}` keeps parsing. Environment variables and
  cues are resources of their own.
- A project scope (`ProjectScopeSchema`) is a project id or `none` (the
  project-less sessions), in `GET /api/sessions?projectId=` and the project
  stream path.

### Project repositories

| Method and path                                       | Body                      | Response                    |
| ----------------------------------------------------- | ------------------------- | --------------------------- |
| `GET /api/projects/repository-options`                |                           | `ProjectRepositoryOption[]` |
| `GET /api/projects/:id/repositories`                  |                           | `ProjectRepository[]`       |
| `POST /api/projects/:id/repositories`                 | `AddProjectRepository`    | 201 `ProjectRepository`     |
| `PATCH /api/projects/:id/repositories/:repositoryId`  | `UpdateProjectRepository` | `ProjectRepository`         |
| `DELETE /api/projects/:id/repositories/:repositoryId` |                           | 204                         |

Each repository has a URL, full name, optional `connectionId`, default
branch with automatic or fixed mode, and a workspace `folderName`. A folder
defaults to the repository name and must be a single path segment unique
within the project, ignoring case. Select a connection when the organization
has a grant for the repository or paste a public HTTPS URL. Project creators
can list known granted names in the current organization or select one with
`?organizationId=…`. They can also enter a full name covered by a wildcard
grant. Instance admins can also pick an ungranted repository on a connection.
When that connection can read the repository, project creation or repository
addition writes an exact grant for its canonical name in the same transaction.
Pasting a URL with no selected connection leaves the organization's grants as
they were.

Project administrators can add, edit and remove checkouts. These changes
are recorded as project settings audit events. Set `primary: true` in a
repository patch to promote it and demote the previous primary in the same
transaction. The primary cannot be removed until another repository is
promoted. A patch with `defaultBranch: null` restores automatic branch
selection. To replace a repository URL or connection, add a checkout with
the new identity and remove the old one.

## Organizations and access

Each deployment has one **organization**, created with the first
administrator. All accounts are members. Organization-scoped routes keep
their existing paths and UUID selectors.

### Model

- **Organization**: `id`, `name`, `slug`, `createdAt`
  (`OrganizationSchema`). A name edit preserves the id and slug.
- **Membership**: every account has a role in the organization. Roles
  are `owner`, `admin`, `member` and `viewer`, in descending order.
  The organization always has at least one owner.
- **Project**: scoped to the deployment organization
  (`Project.organizationId`). Its sessions, cues, automations,
  environment, reviews and artifacts belong to the organization through
  the project.
  Its visibility controls which organization members see the project and its
  contents.
- **Project-less session** (a chat without a project): belongs to the
  account that created it and to no organization. Only that account reads
  or acts on it; no role and no instance admin reaches it. It never uses a
  source control connection: a `repoUrl` without a project is cloned
  without a credential (public repositories only) and gets no pull request
  (see "Repository grants").
- **Instance admin**: the instance-level flag `Me.admin`, not a role. The
  first account (first-run setup or `ORCH_ADMIN_EMAIL`) has it. It is
  distinct from every organization role: an instance admin who is a
  `viewer` of an organization works in its projects as a viewer.
- **Current organization**: `Me.currentOrganization` carries the
  organization's `id`, `name`, `slug` and the caller's `role`.
- Each account keeps its own notifications, push subscriptions, usage
  meters, attachments and driver catalog: they belong to no organization.

`Me.admin` and `Me.currentOrganization` are optional rather than defaulted
(absent: a server from before organizations); `Project.organizationId`
likewise.

### Roles and the authorization matrix

`AUTHORIZATION_MATRIX` gives each action (`AUTHORIZATION_ACTIONS`) its
scope, its minimum role, whether an instance admin may do it in any
organization, and whether it writes. The server checks every request with
`accessDenial`; the web app hides or disables what `isAllowed` refuses.
Both read the same table.

| Action                          | Scope        | Minimum role        | Instance admin | Writes | Covers                                                                                                                                       |
| ------------------------------- | ------------ | ------------------- | -------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `project.read`                  | project      | `viewer`            | no             | no     | Read a project: its settings (no secret value), board, stream, orchestrator home, cues and automations                                       |
| `session.read`                  | project      | `viewer`            | no             | no     | Read a project's sessions: lists, details, timelines, activity, pull requests, reviews, artifact metadata, sandboxes                         |
| `session.workspace.read`        | project      | `member`            | no             | no     | Read a session's workspace files and git state (raw sandbox content)                                                                         |
| `session.artifacts.download`    | project      | `member`            | no             | no     | Download an artifact's bytes (stored as uploaded, not redacted)                                                                              |
| `session.browser.view`          | project      | `member`            | no             | no     | Watch a session's live browser (raw sandbox content)                                                                                         |
| `session.browser.control`       | project      | `member`            | no             | yes    | Drive a session's live browser: navigate, click, type                                                                                        |
| `session.create`                | project      | `member`            | no             | yes    | Start a session in a project, the project's orchestrator session, or an automation run by hand                                               |
| `session.prompt`                | project      | `member`            | no             | yes    | Send or withdraw a prompt, cancel a turn, change the agent settings, run a cue, stop a task or script, deliver a review                      |
| `session.approve_permission`    | project      | `member`            | no             | yes    | Answer a session's permission request                                                                                                        |
| `session.manage`                | project      | `member`            | no             | yes    | Rename, pin, archive, stop or delete a session, change its automation, open its pull request, request or settle a review, delete an artifact |
| `project.environment.read`      | project      | `member`            | no             | no     | List a project's environment variables (names, never values)                                                                                 |
| `project.environment.manage`    | project      | `admin`             | no             | yes    | Set, import or delete a project's environment variables and secrets                                                                          |
| `organization.secrets.read`     | organization | `member`            | no             | no     | List shared organization variable names and status                                                                                           |
| `organization.secrets.manage`   | organization | `admin`             | no             | yes    | Set or delete shared organization variables and secrets                                                                                      |
| `project.settings.edit`         | project      | `admin`             | no             | yes    | Edit a project's settings, archive it, and manage its cues                                                                                   |
| `project.access.manage`         | project      | `admin` or creator  | no             | yes    | Change project visibility and selected members                                                                                               |
| `project.automations.manage`    | project      | `admin`             | no             | yes    | Create, edit or delete a project's scheduled automations                                                                                     |
| `project.delete`                | project      | `owner`             | no             | yes    | Delete a project and everything in it                                                                                                        |
| `project.create`                | organization | `admin`             | no             | yes    | Create a project in the organization                                                                                                         |
| `organization.read`             | organization | `viewer`            | yes            | no     | Read the organization and its members                                                                                                        |
| `organization.policies.manage`  | organization | `admin`             | no             | yes    | Replace organization policies                                                                                                                |
| `organization.update`           | organization | `owner`             | yes            | yes    | Rename the organization                                                                                                                      |
| `organization.data.read`        | organization | `owner`             | yes            | no     | Read organization data settings                                                                                                              |
| `organization.data.manage`      | organization | `owner`             | no             | yes    | Change retention and export organization data                                                                                                |
| `members.manage`                | organization | `admin`             | yes            | yes    | Change a member's role (see mayChangeRole)                                                                                                   |
| `invitations.read`              | organization | `admin`             | yes            | no     | List the organization's invitations (their emails, roles and states)                                                                         |
| `invitations.manage`            | organization | `admin`             | yes            | yes    | Create and revoke invitations (see mayChangeRole)                                                                                            |
| `repository_grants.read`        | organization | `admin`             | yes            | no     | List the repositories the instance admin lets the organization use (repository grants)                                                       |
| `audit_log.read`                | organization | `admin`             | yes            | no     | Read the organization's audit log                                                                                                            |
| `source_control.read`           | instance     | instance admin only | yes            | no     | Read the source control connections and the options of their settings page                                                                   |
| `source_control.manage`         | instance     | instance admin only | yes            | yes    | Create, check and remove source control connections (GitHub Apps, GitLab applications)                                                       |
| `project.integration.read`      | project      | `admin`             | no             | no     | Read protected project integration settings                                                                                                  |
| `project.issues.read`           | project      | `member`            | no             | no     | Look up tracker issues to link to a project session                                                                                          |
| `project.webhooks.read`         | project      | `admin`             | no             | no     | Read configured webhooks and redacted delivery attempts                                                                                      |
| `instance.sso.read`             | instance     | instance admin only | yes            | no     | Read identity provider settings                                                                                                              |
| `instance.sso.manage`           | instance     | instance admin only | yes            | yes    | Manage identity providers                                                                                                                    |
| `instance.policies.read`        | instance     | instance admin only | yes            | no     | Read instance policy defaults                                                                                                                |
| `instance.policies.manage`      | instance     | instance admin only | yes            | yes    | Replace instance policy defaults                                                                                                             |
| `instance.model_routing.read`   | instance     | instance admin only | yes            | no     | Read model routing settings                                                                                                                  |
| `instance.model_routing.manage` | instance     | instance admin only | yes            | yes    | Manage model routing settings                                                                                                                |
| `repository_grants.manage`      | instance     | instance admin only | yes            | yes    | Grant or revoke an organization's use of a source control connection for some repositories                                                   |

- A **viewer** reads what the server stores and redacts (the board, the
  timelines, pull requests, reviews, the list and metadata of artifacts)
  and can manage access to projects they created. Raw sandbox content (workspace files, the live
  browser, an artifact's bytes, which are stored as uploaded) needs a
  member: a setup script or an agent may have written secret values into
  it.
- A **member** can work in the project's shared sessions. Each person has
  their own permanent orchestrator conversation and archive.
- An **admin** shapes the projects (settings, environment, automations,
  creation), can access every project, and manages members and invitations
  below `owner`.
- An **owner** renames the organization and manages all roles.
- The **instance admin** manages the source control connections and
  repository grants, governs the organization, and can read the
  instance-wide audit log. Project access uses their organization role.

`project.delete` reserves the owner role until a project deletion route exists.
Audit reads and exports are scoped to one organization for organization
admins. The instance admin can also read the instance-wide log. The SSO
and audit routes retain their published `admin_required` response.

Refusals (`accessDenial`):

- an unknown organization or resource id: 404 `not_found`;
- a member whose role is too low: 403 `role_required`, with `requiredRole`;
- an instance action without the flag: 403 `instance_admin_required`. The
  source control routes keep answering their own 403 `admin_required`
  (`SourceControlApiError`), as today.

Role changes (`mayChangeRole`, `assignableRoles`, `wouldLeaveNoOwner`):

- an owner, or the instance admin, may give or take any role;
- an admin may give `admin`, `member` or `viewer` to someone who is not an
  owner, and may not touch an owner;
- members and viewers change no role;
- demoting the last owner returns 409 `last_owner`.

Postgres supplies the current role on every request. Long-lived
connections revalidate their route action as well as the login. A member
demoted to viewer, for example, stops receiving live browser frames on
the viewer stream's next periodic check.

### Organization usage and budgets

Organization owners and admins have `budgets.read` and `budgets.manage`.
An instance administrator needs one of these organization roles to see the
organization's project and member consumption. Project-less chats and
credential sign-in sandboxes do not belong to an organization.

| Method and path                                           | Request                                                         | Response                                                                                            |
| --------------------------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `GET /api/organizations/:id/usage`                        | `month=YYYY-MM`, optional `period=day\|month` (default `month`) | `BudgetUsage` with organization, project and member breakdowns, current limits and live concurrency |
| `GET /api/organizations/:id/usage/export`                 | Same filters                                                    | CSV with the day or month, scope, ID, label, tokens, turns, gateway requests and estimated USD      |
| `PUT /api/organizations/:id/usage/limits/:scope/:scopeId` | `UpdateBudget`                                                  | 204; writes `budget.update` to the organization's audit log                                         |

Both `GET` routes also take an optional `groupBy=scope|model|account`
(default `scope`, the report above) and the filters `projectId`, `memberId`
(the session owner), `model` (exact name) and `accountId` (an agent account,
or `none` for usage without one). `budgetUsageSearch` builds the query.

- `scope` fills `rows`. Unfiltered, it reads the rollups budgets enforce;
  with a filter it is computed from the retained sources, like the other
  groupings.
- `model` and `account` fill `breakdown` and leave `rows` empty. The sources
  are completed turns the driver reported (unless the gateway measured that
  turn: marked `usageSource: gateway`, or for an older runner's unmarked turn,
  a metered request inside it, as budget accounting counts it) and model
  gateway requests. A turn takes its session's current model;
  a request takes the model the vendor answered with. An account row shows
  the account's label, agent and provider, never its credential or the
  identity its CLI signed in with. Usage without an account is one row per
  driver.
- `account` also fills `plans`: the last usage meters (`UsageMeter`) and plan
  label recorded for each listed account the viewer may see, the
  organization's own accounts and the viewer's personal ones.
- `facets` lists the models and accounts with usage in the month, whatever
  the filters, for the filter menus.
- The export follows the grouping and filters: `scope` keeps the columns
  above; `model` writes the date, model and counters; `account` writes the
  date, account ID, label, agent, provider and counters.

The grouping and filters need `budgets.read` like the rest of the report: a
member without it gets 403 for every grouping and export. Sources removed by
retention, or with their session, no longer count in computed reports, which
can therefore show less than the rollups.

`scope` is `organization`, `project` or `member`. For `organization`, both IDs
must name the same organization. Limits are replaced for one scope at a time.
A null limit is unlimited. A project may set monthly budgets. The limits of
sessions and sandboxes running at once are no longer budgets: they moved to
Settings › Sandboxes › Running at once (`sandboxes.runningTotal`,
`sandboxes.runningPerPerson`, `sandboxes.runningPerProject`,
`sandboxes.sessionsTotal`, `sandboxes.sessionsPerPerson`, migration
`running-at-once`). For one release a request may still send
`concurrentSessions` and `concurrentSandboxes` as `null` (a client of the
previous version); a value is refused (400). The live counts
`activeSessions` and `activeSandboxes` stay: provisioning and stopping
resources count until terminal, and a dormant orchestrator conversation
counts in neither.

Monthly budgets use UTC and can cap recorded tokens, estimated USD or both.
The gateway and runner do not report billed USD. An organization can supply
blended input and output rates in USD per million tokens to estimate costs.
Those rates apply to all models and reporting periods, including cached tokens
at the input rate. Changing the rates recalculates estimates and USD budget
consumption. USD limits require rates. Blank rates leave costs unavailable.
Report counts are exact decimal strings and reflect the materialization job,
normally within a minute. CSV contains the same rows and escapes spreadsheet
formulas in labels.

Projects and members accumulate usage within their organization. Usage
belongs to the session owner whose account or key pays for it, including
prompts sent by collaborators or automations. Turn tokens are counted for
direct drivers, when available. Gateway tokens come from the provider
response, avoiding double counting turn totals. Anthropic cache reads and
writes are included in input tokens. OpenAI already includes cached tokens in
input tokens. A gateway request without reported tokens contributes only to
the request count. Personal subscription meters remain account snapshots.

The admission checks use current committed counters regardless of the report's
refresh schedule. When an applicable cap is reached, new prompts get 429
`budget_exhausted` with the scope, and new gateway requests get the same code
in the vendor's error shape. New resource allocations at quota get 429
`quota_exhausted` with the scope and resource. Existing resources are not
stopped when an administrator lowers a quota. A budget refusal skips an
automatic prompt for pull request fixes, built-in reviews, review comment
delivery or a waiting worker while still recording the checks, review effects or worker
cursor. A later pull request sync can reconsider a fix when budget is
available.

A running direct turn can finish, and a gateway request admitted before the
limit can finish streaming. Each subsequent gateway request is checked, even
within a running turn. Simultaneous admitted work and delayed or unavailable
provider readings can put recorded consumption over a cap. A runner that
receives `turnAdmission` in `welcome` rechecks a queued prompt at
`POST /api/runner/sessions/:sessionId/turn-admission`, using its own bearer
credential and committing prior events first. It receives 204 on admission,
409 while the prior events are uncommitted, or 429 at the usage limit. It
keeps the prompt queued through transient network or server failures,
retrying until the session shuts down or the server gives a definitive
answer. A definitive refusal writes `prompt.cancelled`. Older runners still
get prompt submission and gateway checks, and can finish prompts already
admitted to their queue. Recreating their sandboxes enables the turn-start
check.

A monthly soft threshold defaults to 80%. The reporting job offers one
`budget_threshold` notification per recipient and scope each UTC month.
Organization owners and admins receive warnings for every scope, and an
affected current member receives their own warning. The notification centre,
Web Push, Slack and Teams use their normal delivery settings and project
routing overrides.

### Project visibility

`POST /api/projects` accepts optional `visibility`. `public` is the default
and lets every member of the organization access the project. `private`
allows selected organization members, organization owners, and organization
admins. The same role permissions apply to either visibility. Existing
projects start public.

`GET /api/projects/:id/access` returns `visibility`, `creatorId`, `canManage`
and `members`. Each selected member entry includes `userId`, `addedBy` and
`addedAt`. The creator is selected while a member of the organization.
`PATCH /api/projects/:id/access` accepts `visibility`, `memberIds` or both.
`memberIds` replaces the selected list and retains the creator's grant.
Organization owners, admins and the creator can change either field.
Account erasure removes the user's selected memberships. Each access
update records its visibility and membership changes in the audit log.

Direct requests for hidden projects and their resources return 404. Lists
filter hidden resources. Project and session streams end when the caller
loses access. Worker sessions stay in their project when their owner loses
access, and accounts with access can still manage them according to their
organization role. Runner turn admission and repository, environment and agent
credential delivery recheck the session owner's project access.
Account usage keeps the source project when a session is deleted. Legacy
readings whose source session was already gone at migration are hidden
until replaced by a reading with known provenance.

Personal data exports include only project data the requester can access. New
archives record their project dependencies. If access to an included project
ends, the archive cannot be linked or downloaded and the account can request
a fresh export. Personal archives built before this migration lack that
provenance and require a fresh request.

### Organization and members

| Method and path                                    | Body                        | Response                                                                        |
| -------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------- |
| `GET /api/organizations`                           |                             | `OrganizationList` containing the deployment organization and the caller's role |
| `GET /api/organizations/:id`                       |                             | `OrganizationSummary`                                                           |
| `PATCH /api/organizations/:id`                     | `UpdateOrganizationRequest` | `OrganizationSummary` with the updated display name                             |
| `GET /api/organizations/:id/members`               |                             | `OrganizationMemberView` list with teams, agents, last active; owners first     |
| `PATCH /api/organizations/:id/members/:userId`     | `UpdateMemberRequest`       | `OrganizationMember`; 403 `role_required`, 409 `last_owner`                     |
| `GET /api/organizations/:id/members/:userId`       |                             | `MemberDetail`: projects, sessions, agent accounts, activity; 404 `not_found`   |
| `GET /api/organizations/:id/directory-status`      |                             | `DirectoryStatus`: SSO and SCIM set up, time of the last SCIM write             |
| `GET /api/organizations/:id/policies`              |                             | `PolicySettings`, including inherited defaults and affected projects            |
| `PUT /api/organizations/:id/policies`              | `OrganizationPolicy`        | Updated `PolicySettings`                                                        |
| `PUT /api/organizations/:id/merge-rules`           | `MergeRules`                | Updated `PolicySettings`                                                        |
| `PUT /api/organizations/:id/policies/agents`       | `AgentRules`                | Updated `PolicySettings`                                                        |
| `PUT /api/organizations/:id/policies/public-links` | `PublicLinks`               | Updated `PolicySettings`; 403 `anonymous_artifact_policy_owner_required`        |

The merge rules, `…/policies/agents` (what may run: `allowedAgents`,
`allowedModels`, `maxApprovalMode`, Settings › Agents and models) and
`…/policies/public-links` (`allowAnonymousArtifactLinks`, Settings › Data)
each replace their own fields of the stored policy, in the transaction that
reads it, and keep every other field: a field left out of the body is
removed. Validation is the policy's; the stored policy is the one the full
`PUT …/policies` stores for the same fields. Each save writes the audit event
`organization.policy_update` with `metadata.policyFields` naming the subject's
fields. As on the full route, only an organization owner changes
`allowAnonymousArtifactLinks`; left out by someone else, it keeps its stored
value. The whole policy is read with `GET …/policies`.

`DELETE /api/organizations/:id/members/:userId` removes a member
(`members.manage`; only an owner or an instance administrator removes an
owner) and answers `RemoveMemberResult`. Every account belongs to the
deployment organization, so removal deactivates the account like SCIM
deprovisioning: the member can no longer sign in, sign-in sessions and
personal API tokens end, running
sessions stop, source-control tokens are revoked. Team memberships, direct
project and session grants and the pending invitations the member sent are
removed; projects they own move to the caller (to the longest-standing other
owner when members remove themselves). Sessions, projects and personal agent
accounts are kept. Refusals: 403 `role_required`, 409 `last_owner`, 409
`instance_admin_member`, 404 `not_found`. Only SCIM reactivates an account, and only one
it manages (`active: true`); other removed accounts cannot be reactivated yet.

`organizationPath`, `organizationMembersPath` and
`organizationInvitationsPath` build the scoped paths. The current
deployment's id is available in `GET /api/auth/me` and organization
discovery. Creation, deletion, switching, leaving and membership-only
removal have no API routes.

An `OrganizationMember` includes a `disabled` boolean. A user deactivated
through SCIM stays in the list with their stored role and `disabled: true`.

Errors are `OrganizationApiError` bodies (the API error, `code`, and
`requiredRole` for `role_required`):

| Code                        | Status |
| --------------------------- | ------ |
| `not_found`                 | 404    |
| `role_required`             | 403    |
| `instance_admin_required`   | 403    |
| `last_owner`                | 409    |
| `already_member`            | 409    |
| `account_exists`            | 409    |
| `invitation_not_found`      | 404    |
| `invitation_expired`        | 410    |
| `invitation_revoked`        | 410    |
| `invitation_used`           | 410    |
| `invitation_email_mismatch` | 403    |
| `grant_exists`              | 409    |
| `limit_reached`             | 409    |

### Teams and access impact

Teams are named groups of existing organization members. Names are unique
within an organization, ignoring case. Owners and admins can manage all teams.
Other members can list their own teams and see grants on resources they can read.

| Route                                                         | Request or query                                                                              | Response                                                     |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `GET /api/organizations/:id/teams`                            |                                                                                               | `{ canManage, teams }`, including members and visible grants |
| `POST /api/organizations/:id/teams`                           | `{ name }`                                                                                    | 201, team identity                                           |
| `PATCH /api/organizations/:id/teams/:teamId`                  | `{ name }`                                                                                    | 200, team identity                                           |
| `DELETE /api/organizations/:id/teams/:teamId`                 |                                                                                               | 204                                                          |
| `PUT /api/organizations/:id/teams/:teamId/members/:userId`    |                                                                                               | 204                                                          |
| `DELETE /api/organizations/:id/teams/:teamId/members/:userId` |                                                                                               | 204                                                          |
| `GET /api/organizations/:id/teams/:teamId/impact`             | `change=team`, `change=member&userId=…`, or `change=grant&kind=project\|session&resourceId=…` | Access impact                                                |
| `GET /api/{projects,sessions}/:id/teams`                      |                                                                                               | `{ grants, candidates, via, canManage }`                     |
| `PUT /api/{projects,sessions}/:id/teams`                      | Project: `{ teamId }`. Session: `{ teamId, access: 'watch' \| 'write' }`                      | 204                                                          |
| `GET /api/{projects,sessions}/:id/teams/:teamId/impact`       |                                                                                               | Removal impact for this grant                                |
| `DELETE /api/{projects,sessions}/:id/teams/:teamId`           |                                                                                               | 204                                                          |

A project team grant follows each member's organization role and grants
baseline watch access to the project's ordinary sessions. A session team
grant reaches that session directly without opening the rest of the project.
A session write grant allows an active team member with the viewer organization
role to submit prompts in that session.
The stronger of independent grants applies. For example, removing a
write grant leaves watch access when another team grants watch. Organization
owners keep their existing access. Personal and orchestrator sessions are
ineligible for team grants. For session-only access, the session's People
response includes `readAccess` with the allowed workspace, browser and
artifact read actions. Project access managers and session owners or
organization admins and owners manage resource grants within their scope.

An impact response groups resource changes under `people`. Each entry has a
user `id`, `name` and `resources`, with `kind`, `resourceId`, `name`, `before`
and `after`. The latter two describe effective `watch` or `write` access.
An `after` value of null means the user loses access. The preview does not
write anything. A removal without an active organization owner returns
409 `last_owner`. Team grants do not confer ownership.

Team changes are audited transactionally. Membership or grant changes signal
open project and session streams to recheck access from Postgres.

### Organization policies

Organization owners and admins edit each field on the settings page of its
subject: **Settings → Agents and models** (agents, models, maximum approval
mode), **Data** (anonymous artifact links), **Sandboxes** (size, caps,
isolation, project images), **Network** (egress, project hosts, MCP servers)
and **Source control** (merge rules). The API accepts a
full policy object via `PUT /api/organizations/:id/policies`; `{}` clears every
requirement. `GET` and `PUT` return `PolicySettings`, with the stored `policy`,
`sandboxResourceBounds` and `affectedProjects`. Each affected project has its
id, name and violations. A write emits an `organization.policy_update` audit
event.

The organization's policy is the only policy layer. It applies to every
project, and to sessions without a project. An omitted field adds no
requirement. An empty allowlist denies all entries.

There used to be a second layer, the instance policy defaults, which an
organization could only tighten. The migration `merge-instance-policy` folded
it into the organization's policy: for each field the stricter of the two
values (the entries both allowlists hold, a requirement either had, the lower
cap, the higher number of approvals). What remains of it for one release:

- `GET` and `PUT /api/settings/policy-defaults` are aliases of the
  organization's routes for an instance admin.
  `allowAnonymousArtifactLinks` stays an organization owner's to change,
  through this route too. A `PUT` is recorded as
  `instance.policy_defaults_update`.
- `PolicySettings.instanceDefaults` is still sent, always `{}`.
- The table `instance_policy_defaults` is kept, and neither read nor written.

| Policy field               | Enforcement                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `allowedAgents`            | Driver IDs permitted for project roles and session starts.                                                                                                                                                                                                                                                                                                         |
| `allowedModels`            | Model IDs keyed by driver. An omitted driver entry allows zero models. A named model is required because the driver can change its default.                                                                                                                                                                                                                        |
| `maxApprovalMode`          | The highest permitted mode, in the order `approve_for_me`, `auto`, `auto_approve`.                                                                                                                                                                                                                                                                                 |
| `requireRestrictedEgress`  | Requires a server configured for restricted Docker egress. Projects cannot start if the deployment cannot supply it.                                                                                                                                                                                                                                               |
| `allowedExtraHosts`        | Whether projects can add their own egress rules: left out, they can; `[]`, they cannot (their additions are refused, and a project holding some is blocked until they are removed). A request accepts only `[]`; a stored pattern list, from before or from a server of the previous version, reads as left out. Installation and git-host allowances still apply. |
| `sandboxResources`         | CPU and memory tiers `default`, `autoApproveMax`, `approvalMax` (each `{ cpus?, memoryBytes? }`), caps `diskBytes` and `pidsLimit`. A project sets only `default`.                                                                                                                                                                                                 |
| `sandboxConcurrency`       | Moved to Settings › Sandboxes › Running at once: dropped when a stored policy is read; a request may send it empty, a limit in it is refused (400 `sandbox_concurrency_moved`).                                                                                                                                                                                    |
| `allowedImageRegistries`   | Registry hosts for project-supplied image references. Unqualified names use `docker.io`. The deployment-managed base is trusted.                                                                                                                                                                                                                                   |
| `requireHardenedSandbox`   | Forces the hardened runtime profile when sandbox compute is created under this policy, including when a sleeping sandbox wakes.                                                                                                                                                                                                                                    |
| `allowDockerfileBuilds`    | Setting this to false blocks project Dockerfile builds, including cache hits. The server's existing image-source restrictions also apply.                                                                                                                                                                                                                          |
| `requirePullRequestReview` | Requires verified host-side approval protection on the base of worker pull requests.                                                                                                                                                                                                                                                                               |
| `allowedMcpServers`        | Full project MCP declarations permitted for the organization, including name, transport, executable and arguments or endpoint, and variable references.                                                                                                                                                                                                            |
| `approvalsToMerge`         | Distinct approvals of a pull request's current head that every merge from the product needs, 0 to 10. See "Approvals to merge".                                                                                                                                                                                                                                    |

#### Approvals to merge

`approvalsToMerge` has two layers: the organization and the project
(`settings.merges.approvalsToMerge`, in the project settings). The merge
needs the larger of the two (`effectiveApprovalsToMerge`), so a project
tightens and never loosens. The merge gate's count is described in "Merging
a pull request".

There used to be a third layer, a number per team (`teamApprovalsToMerge`)
that applied to the projects the team was granted on. The migration
`remove-team-approvals` gave each project, as its own number, the highest
number of the teams granted on it when that was more than it asked for, then
dropped the field. A policy request that still carries the field is refused
(400). A check constraint on `organizations.policy`
(`organizations_policy_team_approvals_check`) refuses a stored policy that
holds a team number, so the save of one by a server of the previous version,
during a rolling upgrade, fails instead of being ignored; a field left in a
policy read from Postgres is dropped all the same (`RETIRED_POLICY_FIELDS`). A merge answer names `organization` or `project`
as the source of a number; `team` stays in the schema for the answers of an
older server.

Explicit budget quotas and the policy's caps both apply. An allocation above a
sandbox quota returns HTTP 429 with `quota_exhausted`, the scope, resource,
and limit. A wake refusal appears as `wake_failed` in the session sandbox
status, with the quota in its reason. The retained workspace can be retried
when capacity becomes available.

`PATCH /api/projects/:id` accepts `settings.sandboxResources` as
`{ default: { cpus?, memoryBytes? } }`, the project's starting size, or `null`
to inherit the workspace's. Any other field is refused with HTTP 400. A value
above the workspace's automatic approval maximum returns HTTP 400 naming it,
unless it equals the stored value; a stored value above it (the workspace
lowered its maximum since) is clamped when a sandbox starts. A stored project
may still hold `autoApproveMax`, `approvalMax`, `diskBytes` or `pidsLimit`,
written by an earlier version: they are ignored at read
(`RETIRED_PROJECT_SANDBOX_FIELDS`) and dropped at the next save. Policy settings responses
carry `sandboxResourceBounds`: the installation `ceiling`, and in `inherited`
the tiers a policy that sets none gets from the installation. Saving a tier
above the ceiling returns HTTP 400 with
`code: "sandbox_resource_tier_above_bound"`. The General tab
also edits the project-added egress rules. Settings changes that introduce a
violation return HTTP 403 with `code: "policy_violation"`, a readable `message`,
and `violations` with `scope`, `policy`, `field`, and `message`. An admin can
repair independent settings in separate saves. Installing a stricter policy
leaves stored project settings intact and lists every project with incompatible
settings. New project sessions, including scheduled workers, reviewers, and
orchestrator starts and restarts, are refused until the settings are fixed.
An incompatible project can still be created and configured before first use.

The server checks the resolved driver, model and approval mode before starting
a session and on live model and approval changes. `GET /api/projects/:id/drivers`
returns the caller's driver catalog with that project's policies applied.
`GET /api/drivers` applies the organization's policy for project-less sessions.
`DriverInfo.explicitModelRequired` tells the composer to offer named choices
only. Queued sandboxes recheck current project settings and the captured agent
and image source before image preparation and again before container creation.
Already-running sandboxes keep their allocated resources, network mode, isolation profile, and
current agent settings. Restricted sandboxes' next proxy decision uses the
current policy for project-added rules.

Docker enforces CPU, memory and PID limits. Its ordinary writable layers and
named workspace volumes have no portable disk quota, so a Docker deployment
refuses a session requiring one. Kubernetes supports CPU and memory limits.
For disk limits, set `ORCH_KUBERNETES_VOLUME_QUOTA_ENFORCED=true` only with a
storage class that enforces the requested PVC quota. The cap bounds the
workspace claim and is also passed as the pod's ephemeral storage limit.
Kubernetes refuses sessions that require a per-sandbox PID limit. For
hardened sandboxes its operator must declare the node-wide kubelet
`podPidsLimit` for all sandbox pods. See [isolation profiles](docker.md#isolation-profiles). The current
Dockerfile builder applies CPU and memory limits to build steps. In restricted
egress mode its build steps have no network.

Pull requests are merged on the git host. For the review requirement, enable
GitHub classic branch protection on the configured base with at least one
approval, stale approval dismissal, administrator enforcement and no allowed
bypass. The GitHub App needs repository Administration read access to verify
this protection. The server checks it before opening or adopting worker pull
requests and before giving workers repository write credentials. Connections
where the server cannot verify equivalent protection, including GitLab and
GitHub ruleset-only configurations, refuse those operations with the policy
reason. The repository owner maintains host protection for merges performed
there. Built-in agent reviews do not count as host approvals.

An MCP allowlist contains complete declarations using the project MCP schema.
Matching uses the parsed declaration, including argument order and environment
or header references. Using an approved display name with a different endpoint
or command is refused. The environment route checks again before releasing MCP
configuration to a runner. If policy changed after provisioning, the route
returns HTTP 403 `policy_violation` with the reason and the agent does not start.
Declarations already loaded by running agents continue until those agents stop.
The policy governs delivered MCP declarations. It cannot attest to the
contents of a project executable or a remote MCP endpoint.

### Organization secrets

Shared variables are available to every project in the organization. The
organization's members can list their names and use them in sessions. Owners
and admins can create, replace and delete them. Instance administrator status
alone grants no access. There is no separate team scope.

| Route                                         | Body                | Answer                      |
| --------------------------------------------- | ------------------- | --------------------------- |
| `GET /api/organizations/:id/secrets`          |                     | 200 `EnvironmentVariable[]` |
| `PUT /api/organizations/:id/secrets/:name`    | `PutSecretVariable` | 200 `EnvironmentVariable`   |
| `DELETE /api/organizations/:id/secrets/:name` |                     | 204                         |
| `GET /api/projects/:id/environment/inherited` |                     | 200 `EnvironmentVariable[]` |

Both lists include names, whether a value has been configured, and the last
update time. They include shared entries that a project overrides, so the
project Environment tab can mark them. Every response includes
`Cache-Control: no-store`. The request schema is in
`packages/protocol/src/organization-secrets.ts`. See [Environment](#environment)
for precedence, storage, and runner delivery.

### Invitations

An admin invites an email address with a role. Email delivery (SMTP) is a
later addition: the server answers a link once, and the admin shares it.

| Method and path                                           | Body                            | Response                                                                                                          |
| --------------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `POST /api/organizations/:id/invitations`                 | `CreateInvitationRequest`       | 201 `CreatedInvitation` (with `token` and `url`, this once); 409 `already_member`, `limit_reached`                |
| `GET /api/organizations/:id/invitations`                  |                                 | `InvitationList`, newest first, at most 200, never a token                                                        |
| `DELETE /api/organizations/:id/invitations/:invitationId` |                                 | 204 (also when already revoked); 403 `role_required` (`mayRevokeInvitation`); 410 `invitation_used` once accepted |
| `POST /api/invitations/preview`                           | `InvitationTokenRequest`        | `InvitationPreview`; no login                                                                                     |
| `POST /api/invitations/accept`                            | `InvitationTokenRequest`        | `Me` with the effective role; login required                                                                      |
| `POST /api/invitations/register`                          | `RegisterWithInvitationRequest` | `Me`, sets the session cookie; no login                                                                           |

- **Create**: `email` (trimmed, lower-cased), `role`, `expiresInHours`
  (1 to 720, default 168: seven days). Who may invite with which role is
  `mayChangeRole` from no role: an admin up to `admin`, an owner or the
  instance admin any. A pending invitation for the same email in the same
  organization is revoked by the new one, so "send again" is "create
  again". Replacing is revoking: the caller must also be allowed to revoke
  the pending invitation (`mayRevokeInvitation`, which is `mayChangeRole`
  from its role to none), checked in the transaction that revokes it, else
  403 `role_required` and nothing changes. So an admin can neither revoke
  nor replace an owner invitation. An email that belongs to a member is 409 `already_member`. At
  most 100 pending invitations per organization (409 `limit_reached`).
- **Token**: 256 random bits in base64url (43 characters,
  `INVITATION_TOKEN_PATTERN`); only its SHA-256 is stored, like login and
  setup tokens. The answer to the creation is the only place it appears.
- **Link**: `invitationUrl(origin, token)` gives `<origin>/invite#<token>`,
  built from the browser-facing origin (`ORCH_PUBLIC_ORIGIN`, else the
  request's). The token is in the fragment, which browsers never send to a
  server or put in a `Referer`; the web page reads it with
  `invitationTokenFromHash` and sends it in JSON bodies only, never in a
  URL, so it reaches no access log.
- **States** (`InvitationStatus`, derived at read time): `pending`, then
  `accepted`, `revoked` or `expired` (by the database clock). Single use:
  acceptance and revocation lock the invitation row, so one of two
  concurrent acceptances wins and the other gets `invitation_used`.
- **Preview** (no login): the organization's name and slug, the invited
  email, the role, the expiry, and `accountExists`, which tells the page
  whether to ask the invitee to log in and accept, or to choose a password
  and register.
- **Accept** (login required): the signed-in account's email must be the
  invited one (403 `invitation_email_mismatch`). If the account was
  provisioned after the invitation was issued, acceptance applies the
  higher of its current role and the invited role. The role and the
  invitation state update in one transaction.
- **Register** (no login): creates the account with the invited email and
  the password (the rules of the first-run setup: at least 8 characters,
  not the `.env.example` placeholder), accepts the invitation and opens a
  login session, in one transaction. An existing account with that email
  is 409 `account_exists`: log in, then accept.
- **Checks**, in this order on every token route: unknown token 404
  `invitation_not_found`; revoked 410 `invitation_revoked`; accepted 410
  `invitation_used`; expired 410 `invitation_expired`; then the email and
  account checks above. The three public routes charge the login
  quotas of the caller's address (`consumeAuthAttempt`), unknown tokens
  included, and answer 429 like login.

### Repository grants

Source control connections belong to the instance: a GitHub App or a
GitLab application reaches every repository it was given, whoever asks.
Without a further rule, any account (a viewer just invited, or one in no
organization) could get a credential for a private repository in its own
sandbox, by naming that repository in a session or a project. A
**repository grant** (`RepositoryGrantSchema`) closes that: the instance
admin lets one organization use one connection for some repositories.

- **Pattern** (`RepositoryGrantPatternSchema`, lower-cased): `*` (every
  repository the connection reaches), `<namespace>/*` (a GitHub account's
  or a GitLab group's repositories, subgroups included: `acme/*` covers
  `acme/api` and `acme/tools/cli`, not `acme-labs/api`), or
  `<namespace>/<name>` (one repository). `repositoryGrantCovers` matches
  without case, against the repository `sourceControlRepositoryOf` names.
- **Rule**: a connection serves a project's repository (repository
  credentials, pull requests, merge requests, `Project.sourceControl`) only
  when the project's organization holds a grant on that connection that
  covers the repository. The server ranks the connections as before
  (`rankSourceControlConnections`), keeps the matches a grant covers
  (`grantedSourceControlMatches`) and uses the first one left. None left:
  the repository is served as when no connection is on its host
  (`not_configured`, `Project.sourceControl` null), and sessions clone it
  without a credential.
- **Canonical repository**: that first check is on the path the URL
  names, and only picks the connection. A provider follows renames and
  moves (GitLab redirects a moved project; GitHub a renamed repository),
  so before it mints a credential or acts on the repository (pull or
  merge requests, readings a webhook triggers) the server checks, every
  time, that a grant on that connection covers the repository the
  provider resolved (`isRepositoryGranted` on GitHub's `full_name` or
  GitLab's `path_with_namespace`, read with `repositoryFromPath`). When it
  does not, the repository is answered as if no connection served it
  (`not_configured`) and the server logs the connection and both paths.
- **Sessions without a project** never use a connection: they pass no
  grant. They clone public repositories only, and have no pull request.
- An organization admin can create a project for any repository URL; until
  a grant covers it, no connection serves it.
- **Identity**: a grant is bound to the identity its connection had when
  it was made (`sourceControlConnectionIdentity`: provider, repository
  host, App or application id, and for GitLab the verified account id),
  not only to the connection id. When the identity changes, its grants
  become `stale`: they cover nothing, the list shows them with
  `stale: true`, and the instance admin makes them again. Two cases need
  it:
  - the environment's `ORCH_GITHUB_*` App keeps one id whatever it is
    configured to and has no row to delete, so naming another App or host
    must not let an exact grant carry over to a same-path repository;
  - a GitLab connection reaches what its user can, and a reauthorization
    may store another user's tokens in the same row (same host and
    application). The server verifies the user (`currentUser`) when it
    stores new tokens; until it has, the connection's identity is null and
    no grant matches it; another account gives another identity, so a
    wildcard never extends to repositories only the new user reaches.
- **Settlement**: a credential is handed out only after a last grant check
  in the transaction that records it. Grant changes and settlements of one
  organization and connection are serialized by one lock on that pair (a
  transaction-level advisory lock): exclusive to create or delete a grant,
  shared to settle a token. A token is recorded with its organization,
  connection and canonical repository, not under one grant, because an
  exact grant and a wildcard can both cover it. Deleting a grant rechecks
  every outstanding token of that pair against the grants that remain and
  queues the revocation of those none covers (`issuancesLosingCoverage`),
  whichever grant they were settled with. A token minted while its last
  covering grant is being deleted is therefore either recorded first and
  revoked by the deletion, or settles after it, finds no grant, is
  recorded for revocation and is withheld from the sandbox
  (`not_configured`).

| Method and path                                | Body                           | Response                                                                                                 |
| ---------------------------------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `GET /api/organizations/:id/repository-grants` |                                | `RepositoryGrantList`, oldest first; organization admins and the instance admin                          |
| `POST /api/instance/repository-grants`         | `CreateRepositoryGrantRequest` | 201 `RepositoryGrant`; 404 `not_found` (organization or connection), 409 `grant_exists`, `limit_reached` |
| `DELETE /api/instance/repository-grants/:id`   |                                | 204; the connection stops serving the organization's matching projects at their next use                 |

At most 200 grants per organization (`MAX_REPOSITORY_GRANTS`). Deleting a
connection deletes its grants. Revoking a grant stops
new credentials at once, and the tokens it leaves uncovered are revoked as
when a connection is removed ("Removing a connection").

### SAML and SCIM authorization

`ROUTE_ACCESS` lists SAML settings under `instance.sso.read` and
`instance.sso.manage`. The provisioning settings resolve the organization
from the path and check `provisioning.read` or `provisioning.manage`.
Owners and the instance admin hold both actions. Setting the directory’s
allowed email domains requires `instance.sso.manage`. The SAML start and ACS,
and the SCIM directory routes, use the `external_identity` resolver:
the browser-bound SAML request or the SCIM bearer credential admits
the request at the endpoint.

### Which organization a route acts in

The caller's deployment organization is read from the same membership
for both cookies and personal access tokens. Organization-scoped paths
take its id. Optional `organizationId` filters and project creation
bodies use that id when omitted and reject a different one. Project,
session and other resource IDs still resolve the resource before applying
its access rule. Without a project, a session belongs to its creator.

- `GET /api/artifacts` with a `sessionId` resolves the session first
  (`artifact_filter`): its project's organization, or the caller alone for
  a project-less session; 404 when the
  caller cannot read the session. A `projectId` or `organizationId` sent
  with it must name the session's project or organization, else 400.
- `GET /api/sessions` and `GET /api/artifacts` with `projectId=none` list
  the caller's own project-less sessions (and their artifacts); without a
  `projectId`, the deployment organization's plus the caller's own project-less ones. `GET /api/automations` without a `projectId` lists the
  organization's.
- `GET /api/projects/none/stream` streams the caller's project-less
  sessions.
- The orchestrator agent's tools act with the role, at the time of each
  request, of the account that created the orchestrator session: starting,
  messaging and stopping workers need `member` (`session.create`,
  `session.prompt`, `session.manage`); reading them, `viewer`. Without a
  membership the tools answer `not_found`.

`ROUTE_ACCESS` lists every route a signed-in browser calls, with its
resolver and action; the server's tests compare it with the server's
routes. Login, logout, first-run setup, health, the runner routes and the
webhooks are not in it: their own credential decides. The existing routes:

| Method and path                                            | Resolver              | Action                             |
| ---------------------------------------------------------- | --------------------- | ---------------------------------- |
| `GET /api/auth/me`                                         | `personal`            | (own data)                         |
| `PATCH /api/auth/me`                                       | `personal`            | (own data)                         |
| `GET /api/auth/me/avatar`                                  | `personal`            | (own data)                         |
| `PUT /api/auth/me/avatar`                                  | `personal`            | (own data)                         |
| `DELETE /api/auth/me/avatar`                               | `personal`            | (own data)                         |
| `GET /api/drivers`                                         | `personal`            | (own data)                         |
| `GET /api/usage`                                           | `personal`            | (own data)                         |
| `GET /api/agent-accounts`                                  | `personal`            | (own data)                         |
| `POST /api/agent-accounts`                                 | `personal`            | (own data)                         |
| `DELETE /api/agent-accounts/:id`                           | `personal`            | (own data)                         |
| `PUT /api/agent-accounts/default`                          | `personal`            | (own data)                         |
| `POST /api/agent-accounts/logins`                          | `personal`            | (own data)                         |
| `GET /api/agent-accounts/logins/:id`                       | `personal`            | (own data)                         |
| `POST /api/agent-accounts/logins/:id/code`                 | `personal`            | (own data)                         |
| `POST /api/agent-accounts/logins/:id/cancel`               | `personal`            | (own data)                         |
| `POST /api/attachments`                                    | `personal`            | (own data)                         |
| `DELETE /api/attachments/:id`                              | `personal`            | (own data)                         |
| `GET /api/notifications`                                   | `personal`            | (own data)                         |
| `POST /api/notifications/read`                             | `personal`            | (own data)                         |
| `DELETE /api/notifications`                                | `personal`            | (own data)                         |
| `DELETE /api/notifications/groups/:sessionId`              | `personal`            | (own data)                         |
| `GET /api/notifications/stream`                            | `personal`            | (own data)                         |
| `GET /api/push/public-key`                                 | `personal`            | (own data)                         |
| `POST /api/push/subscriptions`                             | `personal`            | (own data)                         |
| `POST /api/push/unsubscribe`                               | `personal`            | (own data)                         |
| `POST /api/automations/preview`                            | `personal`            | (own data)                         |
| `GET /api/projects`                                        | `organization_filter` | `project.read`                     |
| `POST /api/projects`                                       | `organization_body`   | `project.create`                   |
| `GET /api/projects/repository-options`                     | `organization_filter` | `project.read`                     |
| `GET /api/projects/:id/drivers`                            | `project`             | `project.read`                     |
| `GET /api/projects/:id`                                    | `project`             | `project.read`                     |
| `PATCH /api/projects/:id`                                  | `project`             | `project.settings.edit`            |
| `GET /api/projects/:id/repositories`                       | `project`             | `project.read`                     |
| `POST /api/projects/:id/repositories`                      | `project`             | `project.settings.edit`            |
| `PATCH /api/projects/:id/repositories/:repositoryId`       | `project`             | `project.settings.edit`            |
| `DELETE /api/projects/:id/repositories/:repositoryId`      | `project`             | `project.settings.edit`            |
| `GET /api/projects/:id/board`                              | `project`             | `project.read`                     |
| `GET /api/projects/:scope/stream`                          | `project_scope`       | `project.read`                     |
| `GET /api/projects/:id/orchestrator`                       | `project`             | `project.read`                     |
| `POST /api/projects/:id/orchestrator`                      | `project`             | `session.create`                   |
| `GET /api/projects/:id/environment`                        | `project`             | `project.environment.read`         |
| `GET /api/projects/:id/environment/inherited`              | `project`             | `project.environment.read`         |
| `PUT /api/projects/:id/environment/:name`                  | `project`             | `project.environment.manage`       |
| `POST /api/projects/:id/environment/import`                | `project`             | `project.environment.manage`       |
| `DELETE /api/projects/:id/environment/:name`               | `project`             | `project.environment.manage`       |
| `GET /api/projects/:id/cues`                               | `project`             | `project.read`                     |
| `POST /api/projects/:id/cues`                              | `project`             | `project.settings.edit`            |
| `PATCH /api/cues/:id`                                      | `cue`                 | `project.settings.edit`            |
| `DELETE /api/cues/:id`                                     | `cue`                 | `project.settings.edit`            |
| `GET /api/automations`                                     | `project_filter`      | `project.read`                     |
| `POST /api/projects/:id/automations`                       | `project`             | `project.automations.manage`       |
| `GET /api/automations/:id`                                 | `automation`          | `project.read`                     |
| `PATCH /api/automations/:id`                               | `automation`          | `project.automations.manage`       |
| `DELETE /api/automations/:id`                              | `automation`          | `project.automations.manage`       |
| `GET /api/automations/:id/runs`                            | `automation`          | `project.read`                     |
| `POST /api/automations/:id/run`                            | `automation`          | `session.create`                   |
| `GET /api/auth/tokens`                                     | `personal`            | (own data)                         |
| `POST /api/auth/tokens`                                    | `personal`            | (own data)                         |
| `DELETE /api/auth/tokens/:id`                              | `personal`            | (own data)                         |
| `GET /api/projects/:id/webhooks`                           | `project`             | `project.webhooks.read`            |
| `POST /api/projects/:id/webhooks`                          | `project`             | `project.settings.edit`            |
| `PATCH /api/projects/:id/webhooks/:hookId`                 | `project`             | `project.settings.edit`            |
| `DELETE /api/projects/:id/webhooks/:hookId`                | `project`             | `project.settings.edit`            |
| `GET /api/projects/:id/webhooks/:hookId/deliveries`        | `project`             | `project.webhooks.read`            |
| `POST /api/projects/:id/webhooks/:hookId/test`             | `project`             | `project.settings.edit`            |
| `GET /api/notifications/chat`                              | `personal`            | (own data)                         |
| `PUT /api/notifications/chat/:provider`                    | `personal`            | (own data)                         |
| `DELETE /api/notifications/chat/:provider`                 | `personal`            | (own data)                         |
| `POST /api/notifications/chat/:provider/test`              | `personal`            | (own data)                         |
| `GET /api/projects/:id/notifications/chat`                 | `project`             | `project.integration.read`         |
| `PUT /api/projects/:id/notifications/chat/:provider`       | `project`             | `project.settings.edit`            |
| `DELETE /api/projects/:id/notifications/chat/:provider`    | `project`             | `project.settings.edit`            |
| `POST /api/projects/:id/notifications/chat/:provider/test` | `project`             | `project.settings.edit`            |
| `GET /api/projects/:id/issue-tracker`                      | `project`             | `project.integration.read`         |
| `PUT /api/projects/:id/issue-tracker`                      | `project`             | `project.settings.edit`            |
| `DELETE /api/projects/:id/issue-tracker`                   | `project`             | `project.settings.edit`            |
| `GET /api/projects/:id/issues`                             | `project`             | `project.issues.read`              |
| `GET /api/projects/:id/sandbox-registry/:registry`         | `project`             | `project.integration.read`         |
| `PUT /api/projects/:id/sandbox-registry/:registry`         | `project`             | `project.settings.edit`            |
| `DELETE /api/projects/:id/sandbox-registry/:registry`      | `project`             | `project.settings.edit`            |
| `POST /api/projects/:id/orchestrator/open`                 | `project`             | `session.create`                   |
| `POST /api/projects/:id/orchestrator/clear`                | `project`             | `session.manage`                   |
| `GET /api/projects/:id/orchestrator/archive`               | `project`             | `project.read`                     |
| `GET /api/audit/events`                                    | `audit_filter`        | `audit_log.read`                   |
| `GET /api/audit/events/export`                             | `audit_filter`        | `audit_log.read`                   |
| `GET /api/sso/options`                                     | `instance`            | `instance.sso.read`                |
| `GET /api/sso/providers`                                   | `instance`            | `instance.sso.read`                |
| `POST /api/sso/providers`                                  | `instance`            | `instance.sso.manage`              |
| `PATCH /api/sso/providers/:id`                             | `instance`            | `instance.sso.manage`              |
| `DELETE /api/sso/providers/:id`                            | `instance`            | `instance.sso.manage`              |
| `GET /api/settings/policy-defaults`                        | `instance`            | `instance.policies.read`           |
| `PUT /api/settings/policy-defaults`                        | `instance`            | `instance.policies.manage`         |
| `GET /api/settings/data`                                   | `instance`            | `instance.policies.read`           |
| `PUT /api/settings/data`                                   | `instance`            | `instance.policies.manage`         |
| `GET /api/settings/model-routing`                          | `instance`            | `instance.model_routing.read`      |
| `PUT /api/settings/model-routing`                          | `instance`            | `instance.model_routing.manage`    |
| `GET /api/settings/agents`                                 | `instance`            | `instance.model_routing.read`      |
| `PATCH /api/settings/agents`                               | `instance`            | `instance.model_routing.manage`    |
| `GET /api/settings/sign-in`                                | `instance`            | `instance.sso.read`                |
| `PATCH /api/settings/sign-in`                              | `instance`            | `instance.sso.manage`              |
| `GET /api/settings/sandboxes`                              | `audit_filter`        | `sandboxes.read`                   |
| `PUT /api/settings/sandboxes`                              | `instance`            | `instance.policies.manage`         |
| `PUT /api/organizations/:id/policies/sandbox-size`         | `organization`        | `organization.policies.manage`     |
| `GET /api/sessions`                                        | `project_filter`      | `session.read`                     |
| `POST /api/sessions`                                       | `body_project`        | `session.create`                   |
| `GET /api/sessions/:id`                                    | `session`             | `session.read`                     |
| `PATCH /api/sessions/:id`                                  | `session`             | `session.manage`                   |
| `DELETE /api/sessions/:id`                                 | `session`             | `session.manage`                   |
| `GET /api/sessions/:id/events`                             | `session`             | `session.read`                     |
| `GET /api/sessions/:id/events/:seq/output`                 | `session`             | `session.read`                     |
| `GET /api/sessions/:id/stream`                             | `session`             | `session.read`                     |
| `GET /api/sessions/:id/activity`                           | `session`             | `session.read`                     |
| `POST /api/sessions/:id/prompts`                           | `session`             | `session.prompt`                   |
| `DELETE /api/sessions/:id/prompts/:commandId`              | `session`             | `session.prompt`                   |
| `POST /api/sessions/:id/config`                            | `session`             | `session.prompt`                   |
| `POST /api/sessions/:id/cancel`                            | `session`             | `session.prompt`                   |
| `POST /api/sessions/:id/tasks/:taskId/stop`                | `session`             | `session.prompt`                   |
| `POST /api/sessions/:id/cues/:cueId/run`                   | `session`             | `session.prompt`                   |
| `POST /api/sessions/:id/scripts/:commandId/stop`           | `session`             | `session.prompt`                   |
| `POST /api/sessions/:id/permissions/:requestId`            | `session`             | `session.approve_permission`       |
| `POST /api/sessions/:id/stop`                              | `session`             | `session.manage`                   |
| `GET /api/sessions/:id/pull-request`                       | `session`             | `session.read`                     |
| `GET /api/sessions/:id/pull-request/document`              | `session`             | `session.read`                     |
| `GET /api/sessions/:id/issue`                              | `session`             | `session.read`                     |
| `GET /api/sessions/:id/issues/lookup`                      | `session`             | `session.read`                     |
| `POST /api/sessions/:id/pull-request`                      | `session`             | `session.manage`                   |
| `GET /api/sessions/:id/reviews`                            | `session`             | `session.read`                     |
| `POST /api/sessions/:id/reviews`                           | `session`             | `session.manage`                   |
| `POST /api/reviews/:id/cancel`                             | `review`              | `session.manage`                   |
| `POST /api/reviews/:id/deliver`                            | `review`              | `session.prompt`                   |
| `PATCH /api/reviews/:id`                                   | `review`              | `session.manage`                   |
| `GET /api/sessions/:id/workspace/tree`                     | `session`             | `session.workspace.read`           |
| `GET /api/sessions/:id/workspace/file`                     | `session`             | `session.workspace.read`           |
| `GET /api/sessions/:id/workspace/git`                      | `session`             | `session.workspace.read`           |
| `POST /api/sessions/:id/browser/commands`                  | `session`             | `session.browser.control`          |
| `GET /api/sessions/:id/browser/stream`                     | `session`             | `session.browser.view`             |
| `GET /api/sandboxes/:id`                                   | `sandbox`             | `session.read`                     |
| `GET /api/artifacts`                                       | `artifact_filter`     | `session.read`                     |
| `GET /api/artifact-catalog`                                | `organization_filter` | `session.read`                     |
| `GET /api/artifacts/:id`                                   | `artifact`            | `session.read`                     |
| `GET /api/artifacts/:id/content`                           | `artifact`            | `session.artifacts.download`       |
| `DELETE /api/artifacts/:id`                                | `artifact`            | `session.manage`                   |
| `GET /api/source-control/options`                          | `instance`            | `source_control.read`              |
| `GET /api/source-control/connections`                      | `instance`            | `source_control.read`              |
| `GET /api/source-control/connections/:id`                  | `instance`            | `source_control.read`              |
| `GET /api/source-control/connections/:id/repositories`     | `instance`            | `source_control.read`              |
| `POST /api/source-control/connections/:id/check`           | `instance`            | `source_control.manage`            |
| `DELETE /api/source-control/connections/:id`               | `instance`            | `source_control.manage`            |
| `POST /api/source-control/github/manifest`                 | `instance`            | `source_control.manage`            |
| `GET /api/source-control/github/manifest/form`             | `instance`            | `source_control.manage` (callback) |
| `GET /api/source-control/github/callback`                  | `instance`            | `source_control.manage` (callback) |
| `GET /api/source-control/github/:id/setup`                 | `instance`            | `source_control.manage` (callback) |
| `POST /api/source-control/gitlab/applications`             | `instance`            | `source_control.manage`            |
| `POST /api/source-control/gitlab/:id/authorize`            | `instance`            | `source_control.manage`            |
| `GET /api/source-control/gitlab/callback`                  | `instance`            | `source_control.manage` (callback) |

The new routes:

| Method and path                                           | Resolver           | Action                                              |
| --------------------------------------------------------- | ------------------ | --------------------------------------------------- |
| `GET /api/organizations`                                  | `personal`         | (own membership or token)                           |
| `GET /api/organizations/:id`                              | `organization`     | `organization.read`                                 |
| `PATCH /api/organizations/:id`                            | `organization`     | `organization.update`                               |
| `GET /api/organizations/:id/policies`                     | `organization`     | `organization.read`                                 |
| `PUT /api/organizations/:id/policies`                     | `organization`     | `organization.policies.manage`                      |
| `PUT /api/organizations/:id/merge-rules`                  | `organization`     | `organization.policies.manage`                      |
| `PUT /api/organizations/:id/policies/agents`              | `organization`     | `organization.policies.manage`                      |
| `PUT /api/organizations/:id/policies/public-links`        | `organization`     | `organization.policies.manage` (owner to change it) |
| `GET /api/organizations/:id/members`                      | `organization`     | `organization.read`                                 |
| `PATCH /api/organizations/:id/members/:userId`            | `organization`     | `members.manage`                                    |
| `GET /api/organizations/:id/members/:userId`              | `organization`     | `audit_log.read`                                    |
| `DELETE /api/organizations/:id/members/:userId`           | `organization`     | `members.manage`                                    |
| `GET /api/organizations/:id/directory-status`             | `organization`     | `organization.read`                                 |
| `GET /api/organizations/:id/invitations`                  | `organization`     | `invitations.read`                                  |
| `POST /api/organizations/:id/invitations`                 | `organization`     | `invitations.manage`                                |
| `DELETE /api/organizations/:id/invitations/:invitationId` | `organization`     | `invitations.manage`                                |
| `POST /api/invitations/preview`                           | `invitation_token` | (own membership or token)                           |
| `POST /api/invitations/accept`                            | `invitation_token` | (own membership or token)                           |
| `POST /api/invitations/register`                          | `invitation_token` | (own membership or token)                           |
| `GET /api/organizations/:id/provisioning`                 | `organization`     | `provisioning.read`                                 |
| `POST /api/organizations/:id/provisioning/credential`     | `organization`     | `provisioning.manage`                               |
| `DELETE /api/organizations/:id/provisioning/credential`   | `organization`     | `provisioning.manage`                               |
| `PUT /api/organizations/:id/provisioning/role-mappings`   | `organization`     | `provisioning.manage`                               |
| `PUT /api/organizations/:id/provisioning/allowed-domains` | `instance`         | `instance.sso.manage`                               |
| `GET /api/organizations/:id/repository-grants`            | `organization`     | `repository_grants.read`                            |
| `POST /api/instance/repository-grants`                    | `instance`         | `repository_grants.manage`                          |
| `DELETE /api/instance/repository-grants/:id`              | `instance`         | `repository_grants.manage`                          |
| `GET /api/auth/me/data`                                   | `personal`         | (own data)                                          |
| `PUT /api/auth/me/data/deletion`                          | `personal`         | (own data)                                          |
| `DELETE /api/auth/me/data/deletion`                       | `personal`         | (own data)                                          |
| `POST /api/auth/me/data/exports`                          | `personal`         | (own data)                                          |
| `POST /api/auth/me/data/exports/:exportId/link`           | `personal`         | (own data)                                          |
| `GET /api/auth/me/data/downloads/:exportId`               | `personal`         | (requester and signed link)                         |
| `GET /api/organizations/:id/data`                         | `organization`     | `organization.data.read`                            |
| `PUT /api/organizations/:id/data/retention`               | `organization`     | `organization.data.manage`                          |
| `POST /api/organizations/:id/data/exports`                | `organization`     | `organization.data.manage`                          |
| `POST /api/organizations/:id/data/exports/:exportId/link` | `organization`     | `organization.data.manage`                          |
| `GET /api/organizations/:id/secrets`                      | `organization`     | `organization.secrets.read`                         |
| `PUT /api/organizations/:id/secrets/:name`                | `organization`     | `organization.secrets.manage`                       |
| `DELETE /api/organizations/:id/secrets/:name`             | `organization`     | `organization.secrets.manage`                       |

`(callback)` marks a `GET` a provider redirects the browser to and that
changes state (`RouteAccess.callback`): it is checked as a write.

### Initial organization migration

The original organization migration introduced the schema in one
transaction:

1. Create `organizations` (`id`, `name`, `slug` unique, `created_at`),
   `organization_members` (`organization_id`, `user_id`, `role`,
   `created_at`; primary key on the pair; a check on the role), and
   `organization_invitations` (`id`, `organization_id`, `email`, `role`,
   `token_hash` unique, `invited_by` nullable, `created_at`, `expires_at`,
   `accepted_at`, `accepted_by`, `revoked_at`). Memberships and invitations
   are deleted with their organization; deleting an account deletes its
   memberships.
2. Add `users.instance_admin` (boolean, default false) and set it on the
   first account (by `created_at`, then `id`, the rule the server uses
   today), and `users.current_organization_id` (nullable, set null when
   that organization is deleted).
3. Add `projects.organization_id`, nullable for now.
4. When any account exists: insert one default organization named
   `DEFAULT_ORGANIZATION_NAME` with the slug `DEFAULT_ORGANIZATION_SLUG`
   (the product's display name and slug from `naming.ts`, read when the
   migration runs, never written into the migration). The instance admin
   joins it as `owner`; every other account as `member`. Every project
   moves to it, and it becomes every account's current organization.
5. Make `projects.organization_id` not null, with a foreign key that
   refuses to delete an organization that owns projects.
6. `projects.owner_id` and `sessions.owner_id` stay: they record who
   created the project or session (`owner_id` on a project-less session
   still decides who may reach it). No access check reads a project's
   `owner_id` any more.
7. Create `repository_grants` (`id`, `organization_id`, `connection_id`,
   `connection_identity`, `pattern`, `created_by` nullable, `created_at`;
   unique on organization, connection and pattern; deleted with their
   organization or connection), and record the organization and the
   canonical repository on each credential issuance row (it already
   records its connection).
8. Seed the default organization's grants. The environment's App is
   configuration, not a row, so the server does this on its first start
   after the migration, once (a marker row records it), not in SQL: for
   every existing project, an exact grant (`<namespace>/<name>`) on every
   connection `rankSourceControlConnections` lists for its repository (the
   whole ranked list, not only its head: today the server moves on to the
   next connection when the first says it is not installed on the
   repository, and that fallback must keep working), bound to each
   connection's current identity. It seeds URL grants before listening and
   resolves provider aliases in the background. For each project and
   connection, the server asks the provider to resolve the repository and grants the stored
   path and, when it differs, the canonical one (`migrationGrantPatterns`):
   a project that still names a moved GitLab project or a renamed GitHub
   repository by its old URL works today through the provider's redirect,
   and must keep passing the canonical check. When the provider does not
   answer, the stored path is granted and the resolution is tried again at
   the next start (the marker records each pair resolved). Existing
   projects keep their credentials and pull requests, and nothing wider
   than their own repositories is granted. Behaviour change: sessions without a project no longer get a
   repository credential (public clones only).

### Single-organization upgrade

On a fresh deployment, first-run setup or the `ORCH_ADMIN_EMAIL` seed
creates the organization with the first account as its owner and
instance administrator. Postgres enrolls subsequent accounts when they
are inserted.

On upgrade from several organizations, the oldest row survives, with
ties broken by id. Members keep their highest role and projects move with
their existing ids and project data. The surviving organization keeps its
configuration. The migration logs discarded organization ids and counts
of discarded configuration, including invitations and repository grants.
Recovery of discarded configuration requires a pre-upgrade backup.

Credential issuance records move to the surviving organization so
subsequent grant removals can revoke their outstanding tokens. During
the upgrade, revoke any unexpired GitLab tokens covered only by
discarded grants at the provider. Those tokens remain usable until
provider revocation or expiry.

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
| `approvalMode`    | `approve_for_me` | Absent from older servers: `LEGACY_APPROVAL_MODE`. See "Approval modes"                      |
| `activity`        | `idle`           | Sidebar state, below                                                                         |
| `lastActivityAt`  | `null`           | `ts` of the last event; null only from older servers                                         |
| `pullRequest`     | `null`           | `SessionPullRequest`, see "Board"                                                            |
| `automation`      | all off          | The toggles of "Session automation"                                                          |

`model`, `effort` and `approvalMode` are a projection of `session.created`
and `session.configured`, so the session shows a change once the runner
applied it.

### Activity

`activity` is projected alongside the status in the transaction that appends
the event. `foldSessionActivity` replays the whole log to recover both values.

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

The pull request inputs are minimal enums, which the full pull request DTO
reuses (see "Pull request"; `toSessionPullRequest` maps it onto them):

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
A comment line every 15 s keeps proxies from closing the stream. As on the
session stream, the server revalidates the login session before each write
and once a second, and ends the response after logout or expiry (a reconnect
then returns 401). While the response buffer is full the server skips
frames and re-reads once it drains; after 30 s without drain it closes the
stream, and the reconnecting client gets a new `snapshot`. The active list
is bounded (500 sessions, newest first): when newer sessions push out a
session the client holds, or when the archived count changes with no
`session` or `session-removed` frame to carry it, the server also ends the
stream, so the client reconnects to a fresh snapshot. The sidebar opens
the stream of the selected project and of `none` only (each stream holds a
connection).

## Composer

### Driver catalog

Gemini CLI, OpenCode and Aider have starter models before their first runner
report. OpenCode and Aider models use `anthropic/<model>` or `openai/<model>`
IDs. The server uses the prefix to select an eligible gateway provider at
session creation and stores that provider with the session. Model changes
and Default stay within that provider. Aider sessions accept only
`auto_approve`; Gemini CLI and OpenCode use the existing approval modes.

`DriverInfo.models` lists `AgentModel`s with `id`, `label`, `isDefault`
and `supportedEfforts`. `featured: false` marks a model under **More models**.
Older reports omit `featured` and their models appear in the primary list.
Efforts are `low`, `medium`, `high`, `xhigh`. A `null` choice uses the
driver's default model or effort. An `AgentModel` also says what the driver
knows of its agent options in `supportedOptions` (see "Agent options").

A successful sign-in can fill an account catalog before any session starts.
A nonempty `agent.models` report updates the account fetch time even when
the list matches its previous report. Session reports retain secondary rows
learned from full catalog probes. Reports from sessions without an account
are stored for the session's owner and driver. The picker uses the catalog for
its effective account and falls back to the driver's static list. The optional
`modelRefreshTargets` names the accounts used by the catalog. Optional
`newModelExpirations` maps newly added model IDs to the end of their three-day
badge window. The first catalog establishes a baseline. A session report
refreshes the last-fetched time. A successful full discovery clears the last
refresh failure.

`GET /api/agent-accounts/:id/models` reads `AgentCatalogRefresh`, and
`POST /api/agent-accounts/:id/models` returns the same status with HTTP 202
after queuing a refresh. Both accept `organizationId` for account sharing
and check the caller's access. The status contains `state` (`idle`,
`refreshing` or `failed`), `fetchedAt` and a user-facing `error` when applicable.
Concurrent requests join the active refresh. Another attempt within one minute
returns HTTP 429.

A refresh is refused while something holds the account: HTTP 409 with
`code: account_busy`, a sentence that says what, and `holder`
(`AgentAccountHolder`: `kind`, and `sessionId` and `name` when the caller can
read the session). The rule behind it: a refresh of a CLI sign-in starts the
CLI in a container of its own on the account's credential volume, and two CLIs
must never run on one volume, since a refresh token one of them rotates signs
the other out.

| Holder                                                                      | `kind`             | Refresh |
| --------------------------------------------------------------------------- | ------------------ | ------- |
| A session of the account is starting, runs a turn or waits for a permission | `running_session`  | Refused |
| An idle session whose sandbox is started, starting, or being suspended      | `open_session`     | Refused |
| A suspended session that is waking                                          | `open_session`     | Refused |
| A sandbox whose stop or removal is not finished                             | `sandbox_stopping` | Refused |
| A sign-in to the account in progress                                        | `sign_in`          | Refused |
| The container of an earlier refresh not removed yet                         | `model_refresh`    | Refused |
| A session that ended (stopped, crashed, failed and cleaned up)              | none               | Allowed |
| A session whose sandbox is suspended                                        | none               | Allowed |

The sandbox rows apply to a CLI sign-in only: an API key or a pasted token has
no volume. A suspended sandbox has no container (it was stopped and removed,
its volume kept), so no process holds a token in memory; when it wakes, the
CLI reads the credential file again. A session that wakes or starts while a
probe runs waits for it, and does not stop it. A sign-in past its lifetime, or
one that ended and whose container is still there, is ended and removed when a
refresh is asked for, instead of holding the account until the next periodic
pass. The sentence says "has a running session" only for `running_session`.
The periodic refresh leaves a held account for a later scan and logs
`model catalog refresh skipped` with the account and the holder's `kind`,
never a session's name.

The scheduled job scans every ten minutes. `ORCH_MODEL_CATALOG_REFRESH_HOURS`
sets the age at which a catalog becomes stale (default 24 hours, from 1 to 8760).
An unsuccessful attempt waits that interval before the next automatic try.
The organization kill switch blocks admission. CLI probes use the normal
sandbox concurrency limits. A model lookup sends no inference prompt and uses
no token budget. Only the CLI receives the subscription credential.

A Claude sign-in or subscription probe builds the account's list from three
answers of Claude Code, in this order, one process at a time:

- The adapter's `model` option of an empty ACP session gives the picker's rows.
  The `id` is the alias (`opus`). The `label` is the adapter's name, which
  carries the version (`Opus 5.5`). The `default` row is named after the model
  it runs (`Default (Opus 5.5)`) when the adapter says which; a session's
  `agent.models` report names it the same way.
- Claude Code's native `list_models` control request adds each row's effort
  levels, and any row the adapter left out. It never renames a row the adapter
  reported: its own names are the bare aliases (`Opus`). For a row only it
  reports, the version is read in the row's `resolvedModel`.
- Last, the adapter's sessionless `_providers/models` request gives the versions
  outside Claude Code's picker (`featured: false`, **More models**). The runner
  sends candidate ids built from the concrete ids Claude Code reported itself
  (`claude-opus-5-5` gives the family `opus`): every version of the reported
  major and of the one before, 100 ids at most. Claude Code names the ones in
  the catalog built into its version, and the others are left out. The adapter
  passes all candidates to one start of Claude Code, whatever their number. No
  list of Claude versions is kept in code.

The last request is optional and has 12 seconds. When it is refused, times out
or answers another shape, the runner logs
`Claude Code did not list its other models` and reports the rows above with
`modelsIncomplete: true`: the server replaces the picker's rows and keeps the
`featured: false` models the account already had, and the result still counts
as a refresh. An answer that names no candidate is an answer: `modelsIncomplete`
is absent and the stored `featured: false` models are removed.

An interactive sign-in never makes the last request: its success is reported
only once its list is read, and the server ends a sign-in that was not reported
in time. Its list is always `modelsIncomplete`. The server keeps the
`featured: false` models the account had and leaves the account due for a
refresh: a signed-in account whose catalog no probe has dated is probed at the
next periodic pass, whatever the catalog's age.

The public Models API is never called with a subscription credential.
Anthropic API keys use the paginated Models API. An account owner or an
organization admin can refresh a CLI sign-in. Shared members can use its list
and see why the refresh control is disabled.

### Agent options

Per-session options next to model and effort, in `agentOptions` of
`CreateSessionRequest`, `EnsureOrchestratorRequest`, `SessionSummary`,
`session.created`, `session.attach` and `session.configured`. Chosen in the
form that creates the session, stored with it, sent in the runner's
`session.attach` and applied when the agent starts, before the first turn. Only options that are on are
stored and sent (`normalizeAgentOptions`); absent or `{}` is none.

| Option              | Values                              | Claude Code (ACP adapter 0.119.2)                                                                        | Codex 0.179.0                                                                 |
| ------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `fastMode`          | `true`                              | adapter option `fast` (`on`/`off`), any time; only for models whose Claude Code catalog allows it        | `serviceTier: "priority"` on `turn/start` (off: `"default"`), any turn        |
| `ultracode`         | `true`                              | adapter option `ultracode` (`on`/`off`), any time; models with the `xhigh` effort                        | none (its counterpart is the effort `ultra`, not offered yet)                 |
| `autoCompactWindow` | `200k`, `500k`, `1m` (absent: Auto) | setting `autoCompactWindow` in `_meta` of `session/new`; a change resumes the session (`session/resume`) | none (`model_context_window` is set at thread start and not listed per model) |

A model's catalog entry says what the driver knows of it in
`supportedOptions`, field by field: `fastMode` and `ultracode` are `true`
or `false`, `autoCompactWindows` lists the windows (empty: only "Auto").
A field left out is not known yet. `AGENT_DRIVER_OPTIONS` says what each
driver can apply at all. One rule decides what a picker offers and what the
server accepts, before and after a sandbox starts (`modelOptions`): a driver
never offers what it cannot apply; for the rest, what the entry says, and
the option is offered where the entry does not say (or the catalog does not
list the model). One thing needs no reading: Haiku and Opus 4.5 keep Claude
Code's own auto-compact window (`hasFixedAutoCompactWindow`, from the
model's id or name), so they are offered no window even when nothing was
read about them, the server refuses one for such a catalog entry, and the
Claude driver never opens or configures such a model with one (a window
asked for a model no catalog lists is dropped by the runner, with the
`agent_option_refused` notice).

Who knows what, without a running session:

- Claude Code shows fast mode and Ultracode for the current model only, so
  the refresh probe (button or periodic; never a sign-in, whose success is
  not delayed for it) selects each row of the picker in its own
  short session (`session/set_config_option`, no prompt and no turn) and
  reads its effort levels, fast mode and Ultracode. A model outside the
  picker ("More models") gets `false` for both: the adapter offers them
  nothing. The windows are the driver's own rule: every model except Haiku
  and Opus 4.5.
- Codex's `model/list` says the effort levels and the fast mode of every
  model.
- Not known, so offered from the driver's table: an account that was never
  read or only signed in (no refresh and no session yet), a list read from a vendor's
  API (an API key account), a row the probe could not select or did not
  reach within the time of its session (10 s with its start), and an entry
  stored by an older version.

A running session reports the models it selected; the stored account
catalog keeps what it knew of the others (`storeAccountCatalog` merges
`supportedOptions` field by field), and the web app completes a session's
report with the account's catalog.

The server refuses (400, `agentOptionsProblem`) an option turned on that
this rule does not offer: at creation (`POST /api/sessions`, and
`POST /api/projects/:id/orchestrator` for the first start) against the
picker's catalog, on a change (only the options it turns on) against the
session's own latest `agent.models`. What the rule offers without knowing
is settled by the agent: the runner drops an option the started agent
refuses, with an `agent_option_refused` `agent.error` naming it, and the
session continues without it. Off is always
accepted. The server sends `agentOptions` only to runners announcing
`agent_options`: it drops them from `session.attach` for an older runner
(and clears them from the session) and refuses (409) a change. Accepting a
handoff clears them, like the effort.

### Approval modes

How the runner treats a permission request (`decideApproval`, run in the
runner with the session's mode). It decides by the kind of the `tool.call`
the request names (`toolCallId`); a request without one, or naming a call
the runner has not seen, has no kind.

| Mode             | Label, description (`APPROVAL_MODE_INFO`)                                              | Allowed without asking                        |
| ---------------- | -------------------------------------------------------------------------------------- | --------------------------------------------- |
| `approve_for_me` | Ask me, "Asks before anything that changes a file, runs a command or uses the network" | `read`, `search`, `think`                     |
| `auto`           | Auto, "Edits run; commands, deletions and network ask you"                             | also `edit`, `move` (workspace, git can undo) |
| `auto_approve`   | Never ask, "Runs everything without asking"                                            | every kind, and requests without a kind       |

The labels and descriptions are defined once, in the protocol; the stored
values and the API keep their names. Where Claude Code's auto mode decides
(below), Auto reads `AGENT_AUTO_DESCRIPTION`: "Claude Code judges each
action: safe ones run, unclear ones ask you, dangerous ones are refused and
you are told. With an API key, these checks are billed as usage." (the
classifier's calls are model usage on an API-key account; not on a Pro, Max
or Team plan). A session that reported `approval_mode_fallback` shows the
fixed rule's description again.

An allowed request goes through `choosePermissionOption` with its
`allow_once` option, so a mode never grants more than the one action; a
request without an `allow_once` option is asked whatever the mode, since a
lasting grant would outlive a later, stricter mode. A mode never denies by
itself. Allowed requests are recorded as `permission.requested` followed
at once by `permission.resolved` with source `approval_mode`.

**Defaults.** Two constants, never one: `LEGACY_APPROVAL_MODE`
(`approve_for_me`) is the mode of a session that recorded none (older
events and rows, a stored project role an older version filled in), for
ever, so nothing stored or running becomes more permissive.
`NEW_SESSION_APPROVAL_MODE` (`auto`) is what a NEW session gets when
neither it nor its project's role chose a mode (`newSessionApprovalMode`):
a role the project never set (`isUnsetRoleAgent`) and a session without
project get `auto` lowered to the workspace's `maxApprovalMode`, instead of
being refused; a set role keeps its stored mode; a chosen mode above the
maximum is still refused; Aider keeps `auto_approve`. A continuation
(handoff) gets no more than its source session's mode. The server writes
the resulting mode in `session.created` and the attach command, so the
runner never applies the legacy default to it. The app shows a role the
project never set with Auto (`offeredRoleAgent`), and every approval picker
marks Auto as the default.

**Who decides in `auto`.** For Claude Code, Claude Code's own auto mode
(its classifier of safe and unsafe actions), where available: before each
turn, and when the approval mode changes during one, the runner asks the
driver to match the mode (`AgentSession.applyApprovalMode`). In `auto` the
Claude Code driver selects the adapter's `auto` permission mode; what it
still asks, including an action its classifier blocked and handed to a
person, and an action whose check could not run, reaches the person as a
permission prompt, never `decideApproval`. Claude Code allows the rest,
or refuses what it judges dangerous, which the session marks
(`action.refused`, an audit event, a warning, a notification). In this
adapter version a request whose check could not run is not marked as such
(the adapter drops the SDK's `autoModeUnchecked` flag): it shows as a
normal prompt with Claude Code's reason. The fixed rule never refuses by
itself, and Never ask checks nothing, so neither ever writes
`action.refused`. If Claude Code switches from auto to Accept edits on its
own (a model change in auto on a model without it), the driver goes back to
Manual at once, records `approval_mode_fallback`, and does not ask auto
again for that model. A change of approval mode during a turn reaches the
agent before the runner writes `session.configured`: until the agent
confirmed it, the stricter of the two modes decides every request on the
runner's side; if it does not confirm within 5 seconds, the turn is
stopped; if it cannot switch, the agent is stopped. Where auto mode is not offered (settings disable it) or
the model does not support it (the adapter would switch to Accept edits),
the driver returns to Manual, `decideApproval` decides, and the session
gets a non-fatal `agent.error` with code `approval_mode_fallback`, once per
model. Between turns Claude Code stays in Manual for a model change.
`approve_for_me` and `auto_approve` keep Claude Code in Manual. Codex,
Gemini CLI, OpenCode and Aider: `decideApproval` (Codex's `auto_review`
reviews only escalations out of its own sandbox, which the runner turns
off). The workspace maximum, the sandbox, network egress and the kill
switch are unchanged.

### Changing settings on a running session

`POST /api/sessions/:id/config` with any of `model`, `effort`,
`approvalMode`, `agentOptions` (absent: unchanged; `null` model or effort:
default) queues a `session.configure` command; the runner answers with
`session.configured`. `agentOptions` is a patch: absent options keep their
value, `false` turns a toggle off, a `null` `autoCompactWindow` goes back
to Auto. The driver cannot change on a running session.

### Prompt queue

A prompt is queued from its `user.message` until the `turn.started` naming
it (`commandId`), or until a `prompt.cancelled`. Older logs without
`turn.started.commandId` start prompts in `user.message` order.
`session.detached` and terminal events empty the queue. `queuedPrompts`
computes the queue from the events, each prompt with its `source` (null when
the user typed it); the composer shows it, and while a turn runs its
placeholder reads "Next message you send will be queued".
`DELETE /api/sessions/:id/prompts/:commandId` drops a queued prompt
(`session.cancel_prompt`). A user cancellation includes the requesting
account as `actorId` when the runner supports it.

`PATCH /api/sessions/:id/prompts/:commandId` accepts `{text, attachmentIds?}`.
Omitting `attachmentIds` keeps the files currently attached. An empty array
removes them. Only the original author can edit a prompt, while anyone who
can send a prompt in the session can cancel or reorder it.
`PUT /api/sessions/:id/prompts/order` accepts `{promptCommandIds}`, with every
waiting prompt id exactly once in the requested order.

Both routes require `prompt.queue_management`, exposed as
`supportsPromptQueueManagement` in the session detail once advertised. A
runner without this capability produces a 409 with `prompt_queue_unsupported`.
The routes return the command receipt (202) after the runner has recorded its
event. A message that has left the queue returns 409 `prompt_already_started`
on edit. A reorder whose ids differ from the event projection is refused
before dispatch with 409 `queue_changed`. The runner returns the same
conflict if its live queue changes before application. If confirmation takes
longer than the HTTP wait, the route returns 504. The change may still apply
and be reported by the session stream.

`prompt.edited` contains the edit command id, original prompt command id,
actor id, replacement text, and resulting attachments. `prompts.reordered`
contains the reorder command id, actor id, and complete prompt order. Replay
keeps the original `user.message` as the prompt's identity and author.
The runner persists the revised queue order and text before acknowledging the
command.

### Session presence and the shared composer

A signed-in session reader fetches `GET /api/sessions/:id/presence` for the
viewer list, composer lease and takeover eligibility. Read access is checked
on every fetch. `GET /api/sessions/:id/presence/stream` emits `refresh` signals
with an empty object, and the client refetches. The server rechecks the
credential and session read access on the stream.

The page renews `PUT /api/sessions/:id/presence/:pageId` every 20 seconds and
on focus. Viewer pages expire after 45 seconds. Multiple pages by the same
reader count as one viewer. `DELETE` of that path removes the page and
releases any composer lease it owns.

In a session with multiple eligible writers, `PUT
/api/sessions/:id/composer-lease/:pageId` acquires or renews a 30-second lease.
The page acquires while typing and `DELETE` of that path releases it on
send or clear. `POST /api/sessions/:id/composer-lease/:pageId/takeover` lets the
session owner and organization owners replace an active lease, and other
writers claim it once expired. Replacing another writer's live lease records
`session.composer_takeover` in the same transaction. Heartbeats, ordinary claims,
renewal and release are temporary operational writes.

Interactive prompts and settings changes, including account selection, check
the lease in their write transaction. An active lease held by another writer yields 409
`composer_leased` with `holderName`. Handoff keeps its own authorization and
idle checks. A lease belongs to its session and does not follow a handoff
successor.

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

Each user holds at most 200 attachments that no prompt has named yet, and
1 GiB of them, and at most 10000 attachments and Data › Storage limits ›
Attachments per person (`data.attachmentBytesPerUser`, 2 GiB by default)
bytes of them in all, named ones included. An upload
above any of them answers 409 with the body of an
artifact upload error, code `limit_reached` (final), and stores nothing. The
server deletes an attachment no prompt named
6 hours after its upload. One
a prompt named stays while any retained session references it.
The installation's attachment retention (`data.attachmentRetentionHours`,
0, off, by default) makes the file eligible for deletion that long after its
last use once all session references have gone. An organization's own
attachment period replaces that default for the files it used. A prompt that names a deleted
attachment answers 404, and a runner that fetches one gets `not_found`. A
prompt that names an attachment whose upload has not finished (its bytes are
not stored yet) answers 409.

The owner deletes an attachment no prompt has named with
`DELETE /api/attachments/:id` (`attachmentPath`), for example a file removed
from the message being written: `204`, the row goes at once and its bytes
shortly after (the same deletion queue as retention). Errors are
`AttachmentDeleteError` bodies (the API error plus `code`, status from
`ATTACHMENT_DELETE_HTTP_STATUS`): `not_found` 404 when the caller has no
attachment with this id (never uploaded, already deleted or expired, or
another user's), `in_use` 409 once a prompt named it. A named attachment
stays with the session history, and a queued prompt may still need its
bytes: only the retention rules above delete it. An upload still running
when its attachment is deleted fails and stores nothing. The web app deletes
a file the user removes from a draft once its upload has finished.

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
  401, `token_superseded` 401, `insufficient_scope` 403 (the route needs
  the `events` scope), `not_found` 404, `session_closed` 410, `internal` 500.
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
- **Where.** The runner keeps the bytes outside the workspace (in an
  `attachments` directory under its session directory on the volume, so they
  are never committed by accident), until the session closes. An attachment
  named again in the same session reuses the file already there when its
  size and digest still match the reference (an agent may have changed it),
  without downloading it again. A download is written under a temporary
  name and renamed once verified; a runner that starts removes the
  temporary files a crash left. Before downloading a prompt's files, the
  runner deletes the least recently used files of the session that the
  prompt does not name until the session's files, the new ones included,
  fit in `MAX_STAGED_ATTACHMENT_BYTES` (500 MiB).
  For Claude Code, the runner uses ACP `image` or `resource` content blocks
  for supported files within the inline limits. Inline files stay in the
  agent's conversation and are sent again with every later request, so the
  limits bound each file, each prompt and the whole session (as much as one
  prompt in all, and at most 20 image and PDF blocks); an image is embedded
  only when its header gives its dimensions and neither exceeds 8000 pixels.
  Larger files, files beyond these limits and formats that Claude Code
  cannot embed use an ACP `resource_link` to the verified local file. For
  Codex, the prompt lists each attachment's name and local file path and
  includes a `localImage` input for each image.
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
`session.stop_task` and answers 202 `CommandAccepted`; it answers 409 when the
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
| `workspace_unavailable` | both   | 409  | session not attached, workspace not ready, detached, or ended       |
| `internal`              | both   | 500  | anything else (also a response whose `op` differs from the request) |
| `unsupported`           | server | 501  | the runner did not announce `workspace.rpc`                         |
| `runner_unavailable`    | server | 503  | no runner connection on any reachable server instance               |
| `timeout`               | server | 504  | no answer within 10 s (`WORKSPACE_RPC_TIMEOUT_MS`)                  |
| `busy`                  | server | 429  | already 8 requests waiting on this runner connection                |

**Limits and routing.** The server waits 10 s for a response, then answers
`timeout` and drops a late response; requests waiting on a connection that
closes fail with `runner_unavailable`. The REST call is served by the
server instance that holds the runner's socket: another instance forwards
it there as it was received, once at most (header `x-orch-forwarded-by`),
and that instance authorizes it again; never over the EventBus, which
carries signals only. As in events, a path or name is never rewritten: the runner leaves
out of a listing an entry whose name holds a known secret value, answers
`not_found` for a request whose path holds one, and replaces known secret
values in `content` and messages, like any frame.

## Workspace review

Under `/api/sessions/:id/workspace`, `GET repositories` lists the session's
frozen repository ids and labels, and each checkout's workspace `folder` (the
prefix of its paths in `files.changed`; empty for a single checkout). Legacy
sessions use `root`. The
`commits`, `changes` and `patch` GET requests require `repository`, and the
last two take a comparison selected by `scope`:

| Scope         | Additional parameters | Comparison                                                        |
| ------------- | --------------------- | ----------------------------------------------------------------- |
| `uncommitted` |                       | HEAD to the working tree, including indexed and untracked changes |
| `branch`      |                       | Merge base with the repository's base branch to the working tree  |
| `commit`      | `commit`              | First parent to the selected commit                               |
| `range`       | `from`, `to`          | The two selected commits                                          |

Commit parameters are full object ids reachable from the repository's HEAD.
The runner uses local history and never fetches for review. The branch base
comes from the checkout's configured default, or its local remote-default
ref for automatically selected branches. The runner answers over the
existing workspace RPC with `review_commits`, `review_changes` and
`review_patch`. Every successful review reply carries the repository id,
HEAD and a fingerprint of its pending changes. History and file lists are
bounded and report truncation. Patches contain unified text up to 128 KiB,
or a `binary` or `too_large` reason with no patch text.

`PUT viewed?repository=…&path=…` stores the caller's reviewed patch identity
from the body (`{ "identity": "…" }`). `DELETE viewed?repository=…&path=…`
removes it. Each returns `{ "viewed": true | false }`. The changed-file
response sets `viewed` only if the stored version matches the current diff
identity. These private review preferences use workspace read access.

### Workspace review threads

`GET /api/sessions/:id/workspace/threads` returns the session's discussions,
repository labels and the caller's permissions. Because quotes include raw
workspace content, listing threads requires `session.workspace.read`. Creating
or updating a discussion requires both workspace read access and
`session.review.comment`. Workspace access uses the same session-scoped rules
as reading a file. `POST` creates a thread and its first comment.
`PATCH /:threadId` replies, edits, deletes, resolves or reopens the thread.
Only authors edit their own comments. Session owners and organization owners
can also delete other comments. Deleted comments remain as tombstones.

An anchor stores the repository, path, comparison, original patch identity,
side, inclusive line range and selected lines. If the patch changes, the
client looks for one contiguous exact match on the same side of the current
patch. A missing or ambiguous match leaves the thread in Outdated along with
its original quote. Relocation changes only the display position.

`POST /:threadId/send` and `POST /send-selection` require session prompt access.
Both take the caller's exact `preview` and an optional `note`. Sending a
selection also takes its `anchor`. The server rebuilds the preview from the
thread inside a transaction. A mismatch returns HTTP 409 with
`code: "review_thread_changed"`. A confirmed message enters the ordinary prompt
queue as the caller, with the original quote and each comment and note quoted
line by line. Successful sends record the sender and delivery time. Sending a
fresh selection records a new thread. The session owns the discussion rows.
Data exports include the caller's own undeleted comments from sessions they
can read.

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

`GET /api/usage` returns the signed-in user's last whole snapshot for each
driver and exact account label. Each driver also has one slot for snapshots
with a null label. The server keeps the newest snapshots of at most
10 labels per driver. The source session and event timestamp are returned as
`sessionId` and `reportedAt`. Expired windows stay in the response. A user
with no usage reports receives `[]`. A client can refetch when
`usage.updated` arrives in a `session-event` frame on the session stream.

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

## Network egress

In `restricted` egress mode (`ORCH_EGRESS_MODE`, `EgressMode`) a sandbox
reaches the internet only through the egress proxy, which asks the server
about each new destination (deployment: docs/docker.md, "Network egress").
Rules and wire formats: `packages/protocol/src/egress.ts`.

**Rules** (`parseEgressRule`, `egressRuleMatches`): `host`, `*.domain`
(every name under the domain, not the domain itself) or an IP address
(`[v6]` with a port), each with an optional `:port`; without one, ports 80
and 443 (`EGRESS_DEFAULT_PORTS`). Hosts are compared after
`normalizeEgressHost` (WHATWG URL host parsing: lowercase, IDNA to ASCII,
every IPv4 spelling to a dotted quad, a trailing dot dropped). A bare `*`,
`*.tld`, a wildcard on an address and a port outside 1 to 65,535 are
refused. A sandbox's allowlist is the installation's
(Settings › Network › Allowed hosts), the configured git hosts, the host of each of
its sessions' repositories, and each session's project's
`settings.egress.allowedHosts` (`ProjectEgressSchema`).

**Decision route.** `POST /api/egress/decisions` (`EGRESS_DECISION_PATH`),
no cookie: only the egress proxy may call it. It sends
`Authorization: Bearer <credential>`, the token (`egress_…`) the server
wrote to `ORCH_EGRESS_TOKEN_FILE` at its start (new at each start), and
its direct socket peer must be an address of the host of
`ORCH_EGRESS_PROXY_URL`; anyone else gets `403`, a body that is not a request `400`. Answers say
`Cache-Control: no-store`.

```json
{ "address": "172.30.0.5", "host": "pypi.org", "port": 443 }
{ "allow": true, "reason": "allowed", "ttlSeconds": 0, "sandbox": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e71:3" }
{ "allow": false, "reason": "not_allowed", "ttlSeconds": 0, "sandbox": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e71:3" }
```

`address` is the client's address as the proxy's socket saw it (the
sandbox on the restricted network); `host` as the client wrote it. The
server normalizes the host (`invalid_host` when it is not one), allows
everything in `open` mode (`open_mode`), finds the running sandbox at the
address and its live row (`unknown_sandbox`), then answers `allowed` or
`not_allowed`. `sandbox` names the sandbox the answer is for
(`<sandbox id>:<generation>`, opaque; null when none was looked up). The
server answers `ttlSeconds` 0 and looks the address up for each question:
Docker hands a released address to the next container. The proxy asks for
each connection (no answer is shared between connections), re-asks every
60 s for an open tunnel and closes it when the answer refuses it, names
another sandbox, or no answer allowed it for 90 s, and refuses a new
connection when the server cannot answer.

**Refusals in the session.** On `not_allowed` the server logs the refusal
and stores a `session.network_denied` command for each session of the
sandbox that has not ended, at most once a minute per sandbox, host and
port; the runner writes `network.denied` (capability `network.denied`).

## Issue tracker intake

The project owner links one tracker under `/api/projects/:id/issue-tracker`.
`GET` returns `IssueTrackerSettings` with `tracker: null` for an unlinked
project. `PUT` takes `PutIssueTrackerRequest` and returns the same
credentials-free settings. `DELETE` disconnects the tracker and returns 204.
A project owned by someone else returns 404.

The configuration selects `github` (the project's repository through an
existing GitHub App), `jira` (Cloud site, project key, optional Cloud ID,
Atlassian email and API token), or `linear` (team UUID and personal API key).
The server seals Jira and Linear credentials with the `issue_tracker` purpose,
derived from `ORCH_ENVIRONMENT_KEY` with HKDF info
`issue-tracker-secrets-v1`. The tracker link UUID is the additional
authenticated data. Credentials stay on the server.

`GET /api/projects/:id/issues?q=` reads up to 20 live
`TrackerIssueSummary` values from the linked scope, or returns 404 when no
tracker is linked. The query accepts up to 120 characters. Empty search shows
recent issues. The result carries `trackerId` and `issues`. The summaries
include the issue's id, display key, title, external URL and status.

`POST /api/sessions` accepts optional
`issue: { trackerId, issueId }` on a project worker. The server fetches the
current issue from the linked scope and queues the first `session.prompt`
with its title, URL and body in the same transaction as the session. The
server defaults the session title from the issue when the caller omits it.
A stale link returns 409 and an unavailable issue in the current scope
returns 404. The prompt keeps the title and URL when truncating a body to the
prompt size limit.

The session's document views read live: `GET /api/sessions/:id/issue`
answers the issue the session was started from (`session_issues`) as a
`SessionIssueDocument` (summary, body, labels, assignees, author, the first
`MAX_ISSUE_DOCUMENT_COMMENTS` comments) and
`GET /api/sessions/:id/pull-request/document` the description and changed
files of its pull request (`PullRequestDocument`; `files` is null when the
connection cannot list them). Both require `session.read`. Next to each
Markdown body of a GitHub document (the issue's, each comment's, the pull
request's) comes an optional `rendered` (`RenderedMarkdown`,
`rendered-markdown.ts`): what GitHub's own rendering resolved in it, read
from `body_html` (the `application/vnd.github.full+json` media type, asked
anew each time). `images` pairs each image address written in the body with
the address GitHub serves it from (its image proxy, or a signed address of
a private upload that lasts five minutes), kept only when
`isProviderImageUrl` accepts it; `links` lists the references GitHub linked
(`#12`, `owner/repo#12`, a commit, a mention) with their page. The web app
loads an image only through that list and links a reference only from it;
without `rendered` (other providers, older servers) it links `#12` by rule
and loads no image. See [markdown.md](markdown.md).

A text's reference chips are resolved together:
`GET /api/sessions/:id/issues/lookup?ref=101&ref=102` (`ref` once or
repeated, at most `MAX_ISSUE_REFERENCE_LOOKUPS`, 30; more is a 400) answers
an `IssueReferenceLookup`, one `IssueReference` or null per `ref` in order:
`id`, `key`, `title`, `url`, `status`, `provider` and `closedAs`, what a chip
draws and nothing else. A number is an issue of the session's repository, any
other key an issue of the project's linked tracker. The server asks the
provider for each distinct reference once (the issue by its number, in the
default representation: never `body_html`, never the comments), four at a
time after resolving the repository once, keeps each answer for 30 seconds,
and answers null for what is absent, not an issue (a pull request's number),
or not readable: a rate limit, which then holds for the provider's
`Retry-After`, or a reader of the session without `project.read`, for whom
every entry is null. The whole issue is read only when its document is
opened (`GET /api/sessions/:id/issue?ref=`). With
`?number=<positive integer>` the pull request route can read another PR or
merge request from the session's repository and includes its live `detail`.
With `?ref=<number or tracker key>` the issue route can read a GitHub issue
from the session's repository or an issue from the project's linked tracker.
Reading either additional document also requires `project.read`. The
server caches each successful document read for 30 seconds, shares pending
reads, honors the provider's `Retry-After` (429), and
answer 404 when the session has none or the provider lost it, 502/504 when
the provider fails or does not answer.

When no source control connection serves the session's repository (none on
its host, none granted, or none installed on it), both routes read the
public page without any credential (`PublicRepositoryReader`), on
github.com, gitlab.com and the hosts of the installation's own connections
only, and mark the document `publicRead: true` (optional; absent otherwise
and from older servers): the view is read-only, without merge, review or
comment. No user's or organization's credential is used, so a private
repository stays hidden: the answer is 404 "not found, or the repository is
private: connect the repository in Settings › Source control". The host's
anonymous rate limit is a 429 that says when to try again. The file list of
a public GitHub pull request follows its pages up to
`MAX_PULL_REQUEST_DOCUMENT_FILES`, and `filesTruncated` says when there are
more. An issue of a
public GitLab project has `provider: 'gitlab'` (the document only), no
comments (their count only), and a public merge request no file list. A
failed read logs a warning with the provider's error kind, never its text.

Pull request delivery reads the stored PR projection and writes its URL,
state and check status to a comment on the originating issue. The server
stores the provider comment id and the last delivered value in Postgres.
Repeated observations of the same state produce no write. See
[Issue trackers](issue-trackers.md) for setup.

## Source control

**Source control** is the services that hold projects' repositories
(`packages/protocol/src/source-control.ts`). A **provider** is a kind of
service: `github` (github.com or a GitHub Enterprise Server) and `gitlab`
(gitlab.com or a self-managed GitLab) today. A **connection** is one account
of a provider that the server works with, at the instance level: a GitHub App,
or a GitLab user. Every connection says which **version control system** its
repositories use (`vcs`, `git` today, stated rather than assumed). It also
declares the **capabilities** it offers. Clients and the server work from
those declarations, not from the provider's name, so a later provider
(another host, or another VCS) does not break them.

An admin connects providers from the app: a GitHub App in one click (the App
Manifest flow), a GitLab account through an OAuth application. The GitHub App
of the `ORCH_GITHUB_*` variables keeps working and is listed as a read-only
connection ("The environment's GitHub App"). The server matches each
project's repository URL to one connection ("Which connection serves a
repository"). Everything in this document about repositories goes through
that connection: credentials, pull requests and their sync.

Status: contracts. The server implements GitHub (G1) and GitLab (G2), and
the web app the settings page (G3). [github.md](github.md) and
[gitlab.md](gitlab.md) describe each provider.

### Providers, VCS and capabilities

| Provider | Label  | `vcs` | Capabilities                                                            | Connected through                           | Default base URL     |
| -------- | ------ | ----- | ----------------------------------------------------------------------- | ------------------------------------------- | -------------------- |
| `github` | GitHub | `git` | all seven                                                               | `app_manifest`: the server describes an App | `https://github.com` |
| `gitlab` | GitLab | `git` | all but `webhooks`; `repository_push` only under a verified confinement | `oauth_application`: register, authorize    | `https://gitlab.com` |

`SOURCE_CONTROL_PROVIDER_PROFILES` holds this table: the provider's label,
VCS, every capability a connection of it can offer, its connect method and
its default base URL.

| Capability         | What it means                                                                                   | Without it                                                                    |
| ------------------ | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `repository_fetch` | short-lived credentials that read one repository (clone, fetch), confined to it by the provider | git works without credentials (public repositories)                           |
| `repository_push`  | the same to push, and confined by the provider for reads too                                    | a push request gets read access (`grantableRepositoryAccess`); the push fails |
| `branches`         | read a repository's branches                                                                    | no "pushed?" answer, no pull request                                          |
| `change_requests`  | open and follow change requests (pull requests, merge requests)                                 | no pull request, no board stage from it                                       |
| `checks`           | CI results of a change request's head commit                                                    | checks read `none`                                                            |
| `reviews`          | reviews, approvals and review comments                                                          | review state from built-in reviews only                                       |
| `webhooks`         | the provider tells the server about changes                                                     | the server polls                                                              |

A connection declares the capabilities of its provider that its
configuration allows, as verified at its last check. Each capability of its
provider that it does not declare is listed in its `limitations`, with a
reason (`SOURCE_CONTROL_LIMITATION_REASONS`):

- `webhook_secret_missing`: a GitHub App without a webhook secret has no
  `webhooks`;
- `push_not_confined`: a GitLab connection whose push credentials GitLab
  cannot be shown to confine has no `repository_push`;
- `admin_required`: push through External bots was asked without an
  administrator's authorization;
- `push_refused`, for one repository only (on `Project.sourceControl`): the
  provider refused a push credential for it within the last hour
  (`REPOSITORY_PUSH_REFUSAL_RETRY_MS`). For example, a gitlab.com Free
  namespace has no project access tokens. Its workers fetch only.

A client offers a feature only when the connection that serves the project
declares it (`hasSourceControlCapability`,
`Project.sourceControl.capabilities`). It shows the limitations next to the
connection and the project, for example "Workers cannot push to this
GitLab".

**Forward compatibility.** In responses, `provider`, `vcs`, `capabilities`,
`statusReason`, the `capability` and `reason` of `limitations`, and the
options' `connectMethod` are names (lowercase,
`SourceControlNameSchema`), not closed enums. A client parses a newer
server's provider and acts only on the values it knows. Unknown capabilities
read as absent, and an unknown connect method gets no button. A connection's
provider-specific part, `details`, is strict for the providers this version
knows. For any other provider only `details.provider` is kept, and the rest
is dropped, never shown. `status` is a closed set (`connected`,
`action_required`, `error`), the same for every provider.
`PullRequestDetail.host` is the provider of the change request: `GIT_HOSTS`
is now the list of providers, kept under that name. Its limit: a new provider
is added there too, and a client that does not know it cannot parse that
provider's pull requests. Today the web app ships with its server, so this
does not happen.

### The server side: `SourceControlProvider` and `GitHostProvider`

Today the server talks to its one git host through `GitHostProvider`
(`apps/server/src/git-host/git-host-provider.ts`): one instance, chosen by
`ORCH_GIT_HOST`. It becomes the git-shaped implementation of a provider:

- **`SourceControlProvider`** (server-side, added by G1 in
  `apps/server/src/source-control/`) is what the rest of the server depends
  on. There is one per connection, with its `connectionId`, `provider`,
  `vcs`, its declared `capabilities`, and its operations grouped by
  capability.
- **`GitHostProvider` is kept, unchanged in its methods**, as the operations
  of a `vcs: 'git'` connection. `GitHubGitHostProvider` implements it for
  each GitHub App, and G2's GitLab implementation implements it for each
  GitLab connection. A small wrapper turns a connection and its
  `GitHostProvider` into a `SourceControlProvider`. Renaming the interface
  (to `GitSourceControlProvider`) waits until a second VCS exists. Until
  then a rename would only make G1 and G2 conflict.
- **`SourceControlRegistry`** replaces the single `GIT_HOST_PROVIDER`
  injection. `forRepository(repoUrl)` reads the connections from Postgres
  (and the environment's App), ranks them with
  `rankSourceControlConnections`, and returns the providers in that order.
  The caller uses the first, and moves to the next only when the provider
  says the connection is not installed on the repository ("Which connection
  serves a repository"). An empty list is `not_configured`, which
  `UnconfiguredGitHostProvider` expresses today. The registry caches only
  rebuildable clients, never a choice.

| Capability         | `GitHostProvider` operations (the git implementation)                                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| (every connection) | `repositoryOf`, `getRepository`                                                                            |
| `repository_fetch` | `issueRepositoryCredential` with `contents: read`                                                          |
| `repository_push`  | `issueRepositoryCredential` with `contents: write`                                                         |
| `branches`         | `getBranch` (a `listBranches` comes with the first caller that lists)                                      |
| `change_requests`  | `findPullRequestsByHead`, `getPullRequest`, `createPullRequest`, `listPullRequestCommits`                  |
| `checks`           | `listPullRequestChecks(repository, pullRequest)`: the checks of that pull request, from its `checksSource` |
| `reviews`          | `listReviews`, `listReviewComments`                                                                        |
| `webhooks`         | the provider's webhook route: verify a delivery, name the change requests it concerns                      |

**Checks belong to a pull request, not to a commit.**
`getPullRequest` reports `checksSource` (`PullRequestChecksSource`) with each
pull request, and the new operation `listPullRequestChecks(repository,
pullRequest)` reads the checks of exactly that source:

- **GitHub:** `{ kind: 'commit', sha }` for the head commit. Its
  implementation calls `listCheckRuns` and `getCombinedStatus` on that
  commit, as today.
- **GitLab:** `{ kind: 'pipeline', projectId, pipelineId, sha }` from the
  merge request's `head_pipeline` (`gitLabChecksSource`), where `sha` is the
  commit the pipeline ran on: a temporary merge commit for a merged-results
  pipeline. Its implementation reads that pipeline only ("Merge requests on
  GitLab").
- **`{ kind: 'none' }`:** no checks.

The pull request sync calls `getPullRequest`, then
`listPullRequestChecks(repository, details)` with the pull request it just
read. It never passes the source branch's head alone. Its result keeps the
shapes of today (check runs and commit statuses) and the same validators
for conditional reads. `listCheckRuns` and `getCombinedStatus` remain
GitHub's implementation details.

A caller asks the registry and checks the capability before calling the
operation. An operation a connection does not declare is never called, and
the caller answers as without it (table above). `GitHostError` and its kinds
stay the error of every operation.

### The runner: workspace operations per VCS

Workspace operations stay git-only for now: clone, create the session's
branch, credentials for fetch and push, detect pushes, check out the head
commit for a review, and the workspace's git summary. They are already named
for their VCS, and another VCS gets its own names next to them rather than a
change to these:

| Today (git)                                                                                  | Another VCS would add                       |
| -------------------------------------------------------------------------------------------- | ------------------------------------------- |
| runner capabilities `git.credentials`, `git.branches`                                        | `<vcs>.credentials`, `<vcs>.branches`       |
| `POST /api/runner/sessions/:id/git-credential` (`runnerGitCredentialPath`, `GitCredential*`) | `/api/runner/sessions/:id/<vcs>-credential` |
| `GET /api/sessions/:id/workspace/git` (`WorkspaceGitSummary`)                                | `/workspace/<vcs>`                          |
| `GitShaSchema`, `GitRefNameSchema`, `isSafeGitRefName`                                       | that VCS's revision and branch schemas      |
| the runner's git credential helper, clone, branch, push detection                            | the same steps with that VCS's client       |

`session.attach` carries no `vcs` today: absent means `git`. A second VCS
adds an optional `vcs` field to it. That command goes only to runners that
announce `<vcs>.branches`, and a session whose connection has a VCS its
runner does not announce fails with a reason instead of attaching. The
events `branch.created` and `branch.pushed` and the `pull_request.*` events
keep their names for any VCS with branches and change requests. Nothing of
this is in the schemas yet: it is the naming rule a second VCS follows.

### Connections

`SourceControlConnection`, as `GET /api/source-control/connections` and
`GET /api/source-control/connections/:id` answer it:

```json
{
  "id": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f",
  "provider": "github",
  "vcs": "git",
  "capabilities": [
    "repository_fetch",
    "repository_push",
    "branches",
    "change_requests",
    "checks",
    "reviews",
    "webhooks"
  ],
  "limitations": [],
  "source": "settings",
  "displayName": "Orchestrator-k3v9q2xa",
  "baseUrl": "https://github.com",
  "repositoryHost": "github.com",
  "apiUrl": "https://api.github.com",
  "status": "connected",
  "statusReason": null,
  "statusMessage": null,
  "details": {
    "provider": "github",
    "appId": "123456",
    "slug": "orchestrator-k3v9q2xa",
    "name": "Orchestrator-k3v9q2xa",
    "owner": "octocat",
    "htmlUrl": "https://github.com/apps/orchestrator-k3v9q2xa",
    "installUrl": "https://github.com/apps/orchestrator-k3v9q2xa/installations/new",
    "installations": [
      {
        "id": "4242",
        "account": { "login": "example", "type": "organization" },
        "repositorySelection": "selected",
        "suspended": false,
        "manageUrl": "https://github.com/organizations/example/settings/installations/4242"
      }
    ]
  },
  "createdAt": "2026-12-12T21:00:00.000Z",
  "updatedAt": "2026-12-12T21:00:00.000Z",
  "checkedAt": "2026-12-12T21:00:00.000Z"
}
```

- `provider`, `vcs`, `capabilities`: see above.
- `source`: `settings` (connected from the app, stored in Postgres) or
  `environment` (the `ORCH_GITHUB_*` App, with the fixed id
  `ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID`).
- `baseUrl`: the origin of the provider's pages
  (`normalizeSourceControlBaseUrl`). Either `https` with a domain name, or
  `http` to `localhost`, `127.0.0.1` or `[::1]` for tests and local
  development. It has no path, so a GitLab under a relative URL root is not
  supported. `repositoryHost` is its host (`repositoryHostOf`), the one part
  of a repository URL that selects a connection. `apiUrl` is the API the
  server calls: `gitHubApiUrl` gives `https://api.github.com` or
  `<baseUrl>/api/v3`, and `gitLabApiUrl` gives `<baseUrl>/api/v4`.
- `status` and `statusReason`: `statusReason` is set exactly when the status
  is not `connected`. A client shows `statusMessage` for a reason it does not
  know.

  | Status            | Reason                   | Meaning, and what the admin does                                                                                                    |
  | ----------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
  | `connected`       | null                     | usable: it offers its declared capabilities                                                                                         |
  | `action_required` | `install_required`       | a GitHub App installed nowhere (or no longer): install it                                                                           |
  | `action_required` | `install_requested`      | an organisation member asked its owners to install the App; they must approve                                                       |
  | `action_required` | `authorization_required` | a registered GitLab application nobody authorized yet: authorize                                                                    |
  | `error`           | `credentials_rejected`   | the provider refuses the stored credentials (App deleted, key revoked; GitLab application deleted or secret renewed): connect again |
  | `error`           | `authorization_revoked`  | GitLab refused the refresh token (the user revoked the authorization): authorize again                                              |
  | `error`           | `key_unavailable`        | no key of the server sealed the stored secrets (`ORCH_ENVIRONMENT_KEY` missing or another)                                          |
  | `error`           | `secret_damaged`         | the key that sealed a stored secret does not open it: damaged or moved; connect again                                               |
  | `error`           | `host_unavailable`       | the provider failed or did not answer at the last check; the next good check clears it                                              |

- `details`: the provider-specific part, whose `provider` is the
  connection's.
  - A GitHub App: id, slug, name, owner, pages, and its installations (the
    accounts that installed it, and whether they gave it all their
    repositories or selected ones).
  - A GitLab connection: the application id (public: GitLab puts it in
    authorization URLs), the scopes granted, the user who authorized (whose
    projects the connection reaches), GitLab's version, the admin's
    `pushThroughExternalBots` opt-in, and `pushConfinement`, the confinement
    of its push credentials verified at the last check (null: no push).
- `limitations`: the capabilities of its provider it does not declare, each
  with a `reason` and an optional `message` (see "Providers, VCS and
  capabilities"). A GitLab connection without push lists
  `{ "capability": "repository_push", "reason": "push_not_confined" }`.
- **No secret, ever.** The connection and a known provider's details are
  strict at every level: a body with a key, a token or a secret fails the
  client's parse. A GitHub App's private key, client secret and webhook
  secret, and a GitLab application's secret, access token and refresh token,
  never leave the server.

### Who manages them

The routes under `/api/source-control` need the login of an admin; any other
account gets 403 `admin_required`. `Me.admin` says which accounts are
admins: the instance admin flag, distinct from the organization roles (see
"Organizations and access"; the matrix's `source_control.read` and
`source_control.manage`). The first account is one: it is created by the
first-run setup or seeded from `ORCH_ADMIN_EMAIL` (see ARCHITECTURE.md,
"First admin"). Until
invitations exist it is the only account, so today every login is the
admin's. The browser callbacks need the login of the admin who started the
flow. The webhooks need no login, because each delivery is signed.

### Routes

| Method and path                                                           | Body                    | Response                                                                                                                                        |
| ------------------------------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/source-control/options`                                         |                         | `SourceControlOptions`: public origin, whether secrets can be stored, the providers, GitHub and GitLab setup values                             |
| `GET /api/source-control/connections`                                     |                         | `SourceControlConnection[]`, oldest first, the environment's App included                                                                       |
| `GET /api/source-control/connections/:id`                                 |                         | `SourceControlConnection`                                                                                                                       |
| `GET /api/source-control/connections/:id/repositories`                    |                         | `SourceControlRepositoryInventory`: names visible to the connection; `truncated` marks a provider listing limit                                 |
| `POST /api/source-control/connections/:id/check`                          |                         | `SourceControlConnection`, after asking the provider (reach, capabilities, status)                                                              |
| `DELETE /api/source-control/connections/:id`                              |                         | 204: out of use at once; cleanup of its sandbox tokens continues ("Removing a connection"); 409 `environment_managed`                           |
| `POST /api/source-control/github/manifest`                                | `StartGitHubAppRequest` | 201 `GitHubManifestStart`; 409 `encryption_key_missing`, `limit_reached`                                                                        |
| `GET /api/source-control/github/manifest/form?state=`                     | (browser, from the app) | 200 a page that posts the manifest to GitHub (its own CSP), once per state; or 303 to the settings page with an error                           |
| `GET /api/source-control/github/callback?code=&state=`                    | (browser, from GitHub)  | 303 to GitHub's installation page, or to the settings page with an error                                                                        |
| `GET /api/source-control/github/:id/setup?installation_id=&setup_action=` | (browser, from GitHub)  | 303 to the settings page                                                                                                                        |
| `POST /api/source-control/gitlab/applications`                            | `RegisterGitLabRequest` | 201 `SourceControlConnection` (`action_required`, `authorization_required`); 409 `already_connected`, `encryption_key_missing`, `limit_reached` |
| `POST /api/source-control/gitlab/:id/authorize`                           |                         | `GitLabAuthorizationStart`; 409 `wrong_provider`, `limit_reached`                                                                               |
| `GET /api/source-control/gitlab/callback?code=&state=`                    | (browser, from GitLab)  | 303 to the settings page                                                                                                                        |
| `POST /api/webhooks/github/:id`                                           | a signed delivery       | 202, as `POST /api/webhooks/github` ([github.md](github.md), "Webhook")                                                                         |

The path helpers are in `source-control.ts`:

- `SOURCE_CONTROL_OPTIONS_PATH`, `SOURCE_CONTROL_CONNECTIONS_PATH`,
  `sourceControlConnectionPath`, `sourceControlCheckPath`;
- `GITHUB_APP_MANIFEST_PATH`, `GITHUB_APP_CALLBACK_PATH`, `gitHubAppSetupPath`,
  `gitHubAppWebhookPath`;
- `GITLAB_APPLICATIONS_PATH`, `gitLabAuthorizePath`, `GITLAB_OAUTH_CALLBACK_PATH`.

Generic routes live under `/connections`. A provider's flows live under its
name, so a new provider adds `/api/source-control/<provider>/...` and changes
nothing else. No path names the product.

Errors of the JSON routes are `SourceControlApiError` bodies (the API error
plus `code`); the message never quotes a secret:

| Code                     | HTTP | Meaning                                                                                                                                     |
| ------------------------ | ---- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `admin_required`         | 403  | the account is not an admin                                                                                                                 |
| `not_found`              | 404  | no such connection                                                                                                                          |
| `encryption_key_missing` | 409  | no `ORCH_ENVIRONMENT_KEY`: nothing can be stored, so nothing is started at the provider                                                     |
| `already_connected`      | 409  | a GitLab connection of this base URL exists, or the base URL serves another provider                                                        |
| `environment_managed`    | 409  | the connection comes from the `ORCH_GITHUB_*` variables                                                                                     |
| `wrong_provider`         | 409  | the route is for another provider's connections                                                                                             |
| `limit_reached`          | 409  | `MAX_SOURCE_CONTROL_CONNECTIONS` (20) connections, or `MAX_PENDING_SOURCE_CONTROL_STATES` (10) flows started and not finished by this admin |
| `rate_limited`           | 429  | the provider's rate limit                                                                                                                   |
| `host_unavailable`       | 502  | the provider failed or did not answer                                                                                                       |
| `internal`               | 500  | anything else                                                                                                                               |

**Browser callbacks** never answer JSON: the browser came from the provider
and shows whatever it gets. Each ends with `303 See Other` to the web app's
settings page, `SOURCE_CONTROL_SETTINGS_PAGE_PATH`
(`/settings/source-control`), on the public origin. The query is built by
`sourceControlSettingsUrl` and read by `SourceControlRedirectQuerySchema`,
which is lenient: a value the page does not know reads as absent. It carries:

- `connection`: the connection the flow was about, when known;
- `outcome`: `installed`, `install_requested` or `authorized`;
- `error`: one of `SOURCE_CONTROL_CALLBACK_ERROR_CODES`: `admin_required`,
  `state_invalid`, `state_expired`, `state_used`, `denied`,
  `conversion_failed`, `token_exchange_failed`, `encryption_key_missing`,
  `host_unavailable` or `internal`.

**States.** Each flow (an App creation, an authorization) has a `state`: 256
random bits in base64url (`SourceControlStateSchema`).

- **What is stored:** its SHA-256, with the admin who started it, the
  provider, the base URL, the organisation, the connection id and, for
  GitLab, the sealed PKCE verifier.
- **How long it lives:** one hour for GitHub
  (`GITHUB_MANIFEST_STATE_TTL_MS`, GitHub's limit for the whole flow), ten
  minutes for GitLab (`GITLAB_AUTHORIZATION_STATE_TTL_MS`).
- **Single use:** a callback consumes the state in the transaction that
  reads it, before the provider is asked anything. A reload or a replay gets
  `state_used`, and a code is never exchanged twice.
- **Other failures:** another admin's login, or none, gets
  `admin_required`; a state the server never issued gets `state_invalid`.

**Removing a connection** (`DELETE`) takes it out of use at once, but keeps
its authorization until the sandbox tokens it issued can no longer be used.

1. **At once,** in the transaction that answers the `DELETE`:
   - the row is marked removed (`removed_at`) and its open flows are
     deleted;
   - it is no longer listed, read (404) or ranked, so it serves no
     repository;
   - no credential is issued with it, and no pull request is read with it;
   - it no longer counts towards `MAX_SOURCE_CONTROL_CONNECTIONS` nor
     towards the one GitLab connection per base URL.
2. **Its sealed authorization stays** (the GitHub App's key, or the GitLab
   tokens with their refresh), only for cleanup. The revocation jobs of its
   outstanding sandbox tokens keep running as scheduled. Removal queues
   immediate revocation of outstanding GitHub and GitLab credentials and
   refreshes the GitLab OAuth grant under the row lock as needed.
   - **Outstanding:** every row of `git_credential_issuances` of that
     connection whose token is neither confirmed revoked nor past the
     provider's own expiry, and every request of it still `pending` (the
     provider may be issuing its token) for an hour after it was asked. A
     token issued after the removal is recorded and withheld. GitLab deploy
     tokens expire at a timestamp, and project access tokens expire on their
     UTC expiry date. GitHub tokens have a one-hour expiry and are revoked
     by authenticating with the issued bearer.
   - **The retry:** each revocation is a pg-boss job, retried with backoff
     (30 s doubling to 15 min) until it is settled
     when GitHub returns success or rejects the bearer with 401, GitLab
     confirms removal (`sandboxTokenRevocationState`), or provider expiry
     passes. An ambiguous GitLab 404 stays pending for retries
     ("Repository credentials on GitLab", "Issuing and revoking").
3. **Then the cleanup job** deletes the row and its secrets. A GitLab
   connection's grant is revoked first (`POST /oauth/revoke` for the access
   and refresh tokens).
   - **When it runs:** the job is enqueued when the last outstanding token
     is settled, and checked again every 15 minutes while any remains.
   - **If the revocation fails:** it is retried with the same backoff for a
     day, then the secrets are deleted anyway and the failure is logged.
     The admin can still revoke the grant on GitLab, by deleting the OAuth
     application.
   - **Restarts:** the job reads everything from Postgres, so a restart
     resumes it.

It does not touch the provider's own objects. The GitHub App and its
installations stay on GitHub, and the settings page links to the App's page
to delete it there. The OAuth application stays on GitLab.

Pull requests already stored keep their copy. Their repositories are then
served by another connection on the same host, or by none
(`not_configured`). The sync resumes when a connection serves them again.

**Checks.** The server asks the provider about a connection:

- when the connection is created, and after an installation;
- on `POST /api/source-control/connections/:id/check`;
- on an `installation` or `installation_repositories` webhook delivery;
- at least once an hour.

For a GitHub App it reads the installations (`GET /app/installations` with
the App's JWT; a 401 is `credentials_rejected`). For a GitLab connection it
reads the user (`GET /user`, after a token refresh when needed). `checkedAt`
is the time of the last check.

### Secrets at rest

A connection's secrets are sealed in Postgres like project environment
values (apps/server/README.md, "Environment values"):

- AES-256-GCM, with a random 96-bit nonce per value;
- under a key derived with HKDF-SHA-256 from `ORCH_ENVIRONMENT_KEY`, with
  its own info string (`source-control-secrets-v1`, not the one of
  environment values);
- with the connection id and the field name as authenticated data, so a
  value moved to another row or field does not open;
- with the id of the sealing key stored next to each value.

Rotation works the same way: `ORCH_ENVIRONMENT_PREVIOUS_KEYS` opens them,
and the server seals them again with the current key at start.

Without a key the server stores no connection. It answers
`encryption_key_missing`, and checks this before a flow starts, so GitHub is
never asked to create an App whose key the server could not keep. A lost key
puts the connections in `error` with `key_unavailable`; a secret the right
key does not open (damaged, or moved to another row) puts its connection in
`error` with `secret_damaged`.

Each secret is registered with the redactor when the provider returns it,
before anything else sees it. It is registered again when the server opens
it, at start, for every connection whose secrets open. Tokens are also
redacted by format where the provider gives them one: GitHub's `ghs_…`, and
GitLab's `glpat-`, `gldt-` and `gloas-` prefixes (see
[gitlab.md](gitlab.md), "Secrets").

### GitHub: one-click App

The GitHub App Manifest flow
(<https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest>):

1. **Start.** The admin chooses three things: the GitHub (`baseUrl`, default
   `https://github.com`; a GitHub Enterprise Server is its own origin), the
   account (`organization`: an organisation login, or null for the admin's
   own GitHub account), and optionally the App's name. The browser posts
   them as `StartGitHubAppRequest` to
   `POST /api/source-control/github/manifest`. The server reserves a
   connection id, stores a state, and answers `GitHubManifestStart`:

   ```json
   {
     "connectionId": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f",
     "postUrl": "https://github.com/settings/apps/new?state=Q2hhbmdlIG1lOiAzMiByYW5kb20gYnl0ZXMgaGVyZSE",
     "manifest": {
       "name": "Orchestrator-k3v9q2xa",
       "url": "https://app.example.com",
       "description": "Lets Orchestrator at app.example.com clone, push and open pull requests.",
       "public": false,
       "hook_attributes": {
         "url": "https://app.example.com/api/webhooks/github/0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f",
         "active": true
       },
       "redirect_url": "https://app.example.com/api/source-control/github/callback",
       "setup_url": "https://app.example.com/api/source-control/github/0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f/setup",
       "setup_on_update": true,
       "request_oauth_on_install": false,
       "default_permissions": {
         "contents": "write",
         "pull_requests": "write",
         "checks": "read",
         "statuses": "read",
         "metadata": "read"
       },
       "default_events": [
         "pull_request",
         "pull_request_review",
         "pull_request_review_comment",
         "pull_request_review_thread",
         "check_run",
         "check_suite",
         "status",
         "push"
       ]
     },
     "state": "Q2hhbmdlIG1lOiAzMiByYW5kb20gYnl0ZXMgaGVyZSE",
     "expiresAt": "2026-12-12T22:00:00.000Z"
   }
   ```

   For a local or private server URL, the manifest omits `hook_attributes`
   and sets `default_events` to `[]`. The manifest schema allows the webhook
   configuration, including its URL, to be omitted.

   The server keeps the manifest with the state. The browser then
   **navigates** to the server's own form page,
   `GET /api/source-control/github/manifest/form?state=<state>`. That page
   holds `<form method="post" action="{postUrl}">` with one field `manifest`
   (`JSON.stringify(manifest)`) and submits it at once with a nonce'd inline
   script (a button without JavaScript). `postUrl` comes from
   `gitHubAppManifestPostUrl`: either `<baseUrl>/settings/apps/new?state=…`
   or `<baseUrl>/organizations/<org>/settings/apps/new?state=…`. Why a page
   of the server: the web app's Content-Security-Policy allows
   `form-action 'self'` only, so the app cannot post to GitHub itself.
   - **Its own policy:** `default-src 'none'`, `script-src 'nonce-…'` (a new
     nonce per answer), `form-action` limited to the flow's GitHub base URL
     (`https://github.com` or the GitHub Enterprise Server's origin),
     `base-uri 'none'`, `frame-ancestors 'none'`, and
     `Cache-Control: no-store`. Every other answer keeps the app's strict
     policy.
   - **Single use, bound to the admin:** it answers once per state, to the
     login of the admin who started the flow, before the state expires. Its
     failures redirect (303) to the settings page like a callback:
     `admin_required` (another login, or none), `state_invalid`,
     `state_expired`, and `state_used` once the page was served. The state
     itself stays valid for GitHub's callback.

2. **The manifest** (`buildGitHubAppManifest`, `GitHubAppManifestSchema`):
   - **URLs:** every URL is on the server's public origin, which is
     `ORCH_PUBLIC_ORIGIN` when set, else the origin of the start request
     (the request policy has already checked it).
   - **Name:** defaults to `defaultGitHubAppName`, the display name and 8
     random characters, at most 34 characters (GitHub's limit). Names are
     unique across a GitHub, and the admin can change it on GitHub's page.
   - **Webhook:** active only on an `https` origin. GitHub cannot deliver to
     a server reached on plain `http`, which then polls.
   - **Visibility:** the App is not public.
   - **Permissions** (`GITHUB_APP_PERMISSIONS`): exactly what the server
     uses ([github.md](github.md), "Least privilege"). `contents: write`
     for credentials to fetch and push; `pull_requests: write` to open pull
     requests and read reviews and comments; `checks: read`,
     `statuses: read` and `metadata: read`. Neither `actions` nor
     `workflows`: nothing asks for them.
   - **Events** (`GITHUB_APP_EVENTS`): the eight the pull request sync
     reacts to, each covered by one of those permissions. GitHub also sends
     `installation` and `installation_repositories` to every App, whatever
     it subscribes to, and the server uses them to refresh the connection.

   A manifest that asks for more does not parse.

3. **Callback.** The admin creates the App on GitHub, and GitHub sends the
   browser to `GET /api/source-control/github/callback?code=…&state=…`
   (`GitHubAppCallbackQuerySchema`).
   - **Exchange:** the server consumes the state, then exchanges the code,
     which is valid for one hour: `POST <apiUrl>/app-manifests/{code}/conversions`,
     without authentication. GitHub answers the App's `id`, `slug`, `name`,
     `owner`, `html_url`, `client_id`, `client_secret`, `webhook_secret`
     (null without a webhook) and `pem` (its private key). The secrets are
     registered for redaction at once.
   - **Storage:** one transaction stores the connection under the reserved
     id, `action_required` with `install_required`, with the key, the client
     secret and the webhook secret sealed. The connection declares
     `webhooks` only when GitHub returned a webhook secret.
   - **Redirect:** the browser goes (303) to the App's installation page,
     `gitHubAppInstallUrl(html_url)`, which is `<html_url>/installations/new`.
   - **Failures** redirect to the settings page: the `state_*` codes and
     `admin_required` as above; `conversion_failed` when GitHub refuses the
     code (404 or 422: expired or already used); `host_unavailable` when
     GitHub fails; `encryption_key_missing` when the key went away
     meanwhile. A conversion that succeeded but could not be stored leaves
     an App on GitHub with no connection. The error page tells the admin to
     delete it there; its name is in the log line.

4. **Installation.** The admin installs the App on accounts and picks
   repositories. GitHub then sends the browser to the manifest's
   `setup_url`,
   `GET /api/source-control/github/:id/setup?installation_id=…&setup_action=…`
   (`GitHubAppSetupQuerySchema`). It does so after an installation and after
   each change of one (`setup_on_update`).
   - **The query is never trusted:** anyone can call that URL with any id.
   - **With an admin login,** the server reads the App's installations from
     GitHub with the App's own JWT, stores them, and sets the status:
     `connected` when one installation exists and is not suspended.
   - **Then** it redirects (303) to the settings page with
     `outcome=installed`. When `setup_action=request` (an organisation
     member asked its owners, who still have to approve) the outcome is
     `install_requested`, and so is the status reason.
   - **Without an admin login** the server reads nothing and redirects. The
     next check, or the `installation` delivery, updates the connection.

5. **Webhooks.** A connection's App delivers to
   `POST /api/webhooks/github/:id` (`gitHubAppWebhookPath`), signed with its
   own webhook secret. The answers and rules are those of
   `POST /api/webhooks/github` ([github.md](github.md), "Webhook"). An
   unknown connection gets 404, and one without a webhook secret gets 501.

### GitLab: OAuth application

1. **Create the application on GitLab.** The admin creates an OAuth
   application, confidential, in their user settings (Applications), a
   group's, or the admin area's on a self-managed GitLab.
   `gitLabApplicationsUrl(baseUrl)` links to the page. Two values come from
   `GET /api/source-control/options`:
   - the redirect URI, `gitlab.redirectUri`:
     `<public origin>/api/source-control/gitlab/callback`;
   - the scopes, `gitlab.scopes`: `GITLAB_OAUTH_SCOPES`, which is `api`
     alone. Merge requests, pipelines, approvals and the sandboxes' deploy
     tokens need it, and it covers `GET /user`. The server never uses this
     token for git, so neither `read_repository` nor `write_repository` is
     asked. For push through External bots (below) the application also
     needs `admin_mode` (`gitlab.externalBotScopes`:
     `GITLAB_EXTERNAL_BOT_OAUTH_SCOPES`).
2. **Register.** `POST /api/source-control/gitlab/applications` with
   `RegisterGitLabRequest`:
   - `baseUrl` (default `https://gitlab.com`), `applicationId`, `secret`
     (write-only, 8 to 1,024 characters without spaces), and `displayName`
     (default: the host);
   - `pushThroughExternalBots` (default false): the admin's opt-in to push
     on a GitLab other than gitlab.com ("Repository credentials on
     GitLab"). The user who authorizes must then be an administrator, and
     the server holds an administrator's token;
   - one GitLab connection per base URL (`already_connected`).

   The answer is 201 with the connection, `action_required` with
   `authorization_required`. GitLab cannot check an application id and
   secret without a user's code, so a wrong pair only shows at the first
   authorization (`token_exchange_failed`).

3. **Authorize.** `POST /api/source-control/gitlab/:id/authorize` stores a
   state and a sealed PKCE verifier, and answers `GitLabAuthorizationStart`.
   The browser goes to `authorizeUrl`, built by `gitLabAuthorizeUrl`:
   `<baseUrl>/oauth/authorize` with `client_id`, `redirect_uri`,
   `response_type=code`, `state`, `scope=api` (`api admin_mode` with the
   opt-in), `code_challenge` and `code_challenge_method=S256`. It works in any status. Authorizing a
   connected connection again replaces its tokens, and its user if another
   user authorizes.
4. **Callback.** GitLab sends the browser to
   `GET /api/source-control/gitlab/callback?code=…&state=…`, or with
   `?error=access_denied&state=…` when the user refused (`denied`).
   - **Exchange:** the server consumes the state and exchanges the code:
     `POST <baseUrl>/oauth/token` with `grant_type=authorization_code`,
     `client_id`, `client_secret`, `code`, `redirect_uri` and
     `code_verifier`. GitLab answers `access_token`, `refresh_token`,
     `expires_in` (7,200 s by default) and `created_at`.
   - **Then:** the server stores the tokens, sealed, with their expiry and
     the granted scopes, runs the connection's first check, sets the status
     to `connected`, and redirects with `outcome=authorized`.
   - **The check** (also run at least hourly and on demand):
     - It reads the user, `GET /api/v4/user` (`id`, `username`, `name`,
       `web_url`, and `is_admin`, which GitLab returns for administrators).
     - It reads GitLab's version, `GET /api/v4/version`.
     - It decides push with `gitLabPushConfinement`, from the base URL, the
       opt-in, `is_admin` and the granted scopes. That gives
       `pushConfinement` and the `repository_push` capability, or the
       limitation `push_not_confined` or `admin_required`.
   - **A refused exchange** (a wrong secret, or a redirect URI the
     application lacks) is `token_exchange_failed`.
5. **Refresh.** An access token is refreshed when it has less than five
   minutes left (`GITLAB_TOKEN_REFRESH_MARGIN_MS`), or when GitLab answers
   401 to it: `POST <baseUrl>/oauth/token` with `grant_type=refresh_token`,
   `refresh_token`, `client_id`, `client_secret` and `redirect_uri`.
   - **One refresh at a time:** GitLab invalidates both old tokens and
     answers a new pair. So a refresh runs under a lock of the connection's
     row and stores the new pair in that same transaction. Two servers never
     refresh with the same token.
   - **Refused:** GitLab refusing the refresh token (`invalid_grant`) means
     `authorization_revoked`; refusing the application (`invalid_client`)
     means `credentials_rejected`.
   - **Lost:** a refresh that GitLab applied but the server could not store
     (it stopped in between) leaves a dead refresh token. The next refresh
     gets `authorization_revoked`, and the admin authorizes again.

### Which connection serves a repository

`rankSourceControlConnections(repoUrl, connections)` orders the connections
that may serve a project's repository URL, best first, and
`selectSourceControlConnection` takes the head of that list. It replaces the
`ORCH_GITHUB_HOST`-only rule and is the same security boundary: a VCS client
sends a credential to the host of the URL it asked about, so a connection
only ever serves URLs on its own `repositoryHost`. With organizations, only
the connections a repository grant of the project's organization covers
stay in the list, and a session without a project gets none (see
"Organizations and access", "Repository grants").

1. **Same host, or nothing.** `sourceControlRepositoryOf(provider,
repositoryHost, url)` names the repository. The URL must be `https`, on
   exactly that host (no subdomain, no other port), with no credentials,
   query or fragment; `.git` and a trailing `/` are dropped.
   - GitHub: `owner/name`.
   - GitLab: namespaces then the project (`group/subgroup/project`, where
     the owner is `group/subgroup`), at most 20 groups, and no `-` segment
     (GitLab's own pages).
   - A provider this version does not know never serves a repository.

   Connections on other hosts are never listed.

2. **Coverage of the repository itself** (`sourceControlCoverage`), from
   what the server knows each connection reaches (`reach`: a GitHub App's
   installations, suspended ones left out, with the repositories each one
   selected):
   - `repository`: an installation on the owner includes the repository,
     either all of the account's repositories or this one among the
     selected. A GitLab connection always has this coverage, since it
     reaches whatever its user can.
   - `account`: an installation on the owner whose selection the server
     could not list.
   - `none`: no installation on the owner, or a selection that leaves the
     repository out.

   Better coverage comes first.

3. **Settings before environment.** The `ORCH_GITHUB_*` App is the
   fallback, among connections of equal coverage.
4. **Oldest, then smallest id**, so the order never depends on the order of
   the list.

**Fallback to the next connection.** The server uses the first connection
of the list. It moves to the next one only when the provider says the
connection is not installed on the repository: GitHub's 404 to
`GET /repos/{owner}/{repo}/installation`, the installation lookup every
operation starts with. Any other failure is that connection's answer: no
silent switch on an outage. When every connection is refused, the first
one's refusal is the answer (`repository_unavailable`).

For example, an organisation keeps its environment App on all repositories
and installs a new settings App on one repository only. The settings App
serves that repository; the environment App keeps serving the others,
including its older private repositories.

**What the server keeps for coverage.** For each installation that selected
repositories, the server keeps their names. It reads them with
`GET /installation/repositories` (an installation token, `metadata: read`)
at each check and on each `installation_repositories` delivery, up to 1,000
per installation; beyond that, the selection is unknown (`account`). A
selection that changed since the last check costs at most one fallback.

A host's connection that covers nothing (an App installed nowhere) is still
listed: when it is the only one, its operations fail with
`repository_unavailable`, which says more than `not_configured`. A
connection in `error` is listed like any other, and its failures say why.
Each use then checks the capability it needs: for example, the pull request
sync never asks for checks on a connection without `checks`. Only a
repository that matches no connection's host is **not configured**:

| Where                                                 | Without a connection for the repository                                                                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| git credential route                                  | `not_configured` (501): git goes on without a credential (public repositories)                                                              |
| `POST /api/sessions/:id/pull-request`, agent          | `not_configured` (501, or `session.fail_pull_request`)                                                                                      |
| `GET /api/sessions/:id/pull-request`                  | the stored copy if any, else 501 `not_configured`                                                                                           |
| pull request sync                                     | not read; looked at again after 1 min doubling to 1 h (no provider asked), and read at the next dispatcher pass once a connection serves it |
| `Project.sourceControl`, `SessionSummary.pullRequest` | null                                                                                                                                        |

The choice is made at each use, from Postgres (and the environment's App),
and never stored in a project. A new installation, a new connection or a
deleted one changes it at the next use. `Project.sourceControl`
(`ProjectSourceControlSchema`: connection id, provider, VCS, display name,
status, capabilities and limitations) is the head of the list as it stood
when the project was read.

### The environment's GitHub App

The `ORCH_GITHUB_*` variables ([github.md](github.md), "Alternative:
environment variables") are imported once, at start, as a stored connection
with the same id (`ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID`) and
`source: settings`: its private key and webhook secret are sealed like any
connection's, a row of `installation_settings_imports`
(`sourceControl.githubApp`) records it, and from then on the variables are
ignored, the connection can be removed, and `POST /api/webhooks/github`
verifies deliveries with the stored secret. The import needs
`ORCH_ENVIRONMENT_KEY` and an `ORCH_GITHUB_API_URL` that is the API of
`ORCH_GITHUB_HOST` as a stored connection addresses it. Until then, the
variables keep working unchanged and combine with the connections:

- **Listed:** when they configure an App (`ORCH_GIT_HOST=github`, or an App
  id or key set), it is listed as a connection:
  - `provider: github`, `vcs: git`, `source: environment`;
  - the fixed id `ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID`;
  - `repositoryHost` from `ORCH_GITHUB_HOST` and `apiUrl` from
    `ORCH_GITHUB_API_URL`;
  - its installations, read with its JWT;
  - `webhooks` only with `ORCH_GITHUB_WEBHOOK_SECRET`.
- **Read-only:** it cannot be deleted (`environment_managed`). Change the
  variables and restart instead.
- **`ORCH_GIT_HOST=none`** now means "no App from the environment"; the
  connections made in the settings work either way. `ORCH_GITHUB_HOST` only
  sets the environment App's host.
- **Webhook:** it stays at `POST /api/webhooks/github`, signed with
  `ORCH_GITHUB_WEBHOOK_SECRET`.
- **On a host both serve:** the App that reaches the repository itself
  wins. Between two that both reach it, the settings' App wins. So the
  environment's App keeps serving every repository it reaches and no
  settings App does ("Which connection serves a repository").

### Repository credentials on GitLab

Sandboxes get git credentials through the same route and rules as on GitHub
("Git credentials"): for the session's repository only, short-lived, a new
token for each answer, never with a permission on merge requests. One more
rule decides what a GitLab connection declares: **a credential is issued
only when GitLab itself confines it to that repository, for reads too.** The
runner's repository check (`canReuseGitCredential`) only governs which
credential the runner hands to git. A credential that GitLab lets clone
other repositories would let anything in the sandbox clone them.

What GitLab allows (docs.gitlab.com, December 2026):

| GitLab credential           | Confined by GitLab to one project                                                                                                                                                       | Push                        | Lifetime                                       | Available                                                                         |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------- |
| OAuth access token          | no: every project of its user, the whole API                                                                                                                                            | yes                         | 2 h, refreshable                               | everywhere                                                                        |
| Deploy token                | yes: permissions apply only to the project (user/project/deploy_tokens)                                                                                                                 | no (`read_repository` only) | timestamp; revocable                           | every tier, Maintainer of the project                                             |
| Project access token        | **only under a confinement below**: its bot is an internal user, and "can access all projects that have visibility level set to Internal" (user/project/settings/project_access_tokens) | yes (`write_repository`)    | until a date (00:00 UTC); revocable, rotatable | self-managed any tier; gitlab.com Premium and Ultimate; Maintainer of the project |
| Fine-grained personal token | yes                                                                                                                                                                                     | yes                         | until a date                                   | GitLab 19.2 and later; created in the UI only, so not issued per session          |
| Deploy key (read-write)     | yes: "access is limited to the selected project" (user/project/deploy_keys)                                                                                                             | yes                         | optional date; revocable                       | every tier, Maintainer of the project; SSH only                                   |

The OAuth token reaches every project of its user with the full API, so it
never leaves the server.

**`fetch`** (`repository_fetch`, every GitLab connection): a project
**deploy token**, created with `POST /projects/:id/deploy_tokens` and scope
`read_repository`, one per answer, with an expiry timestamp one hour ahead.
It is issued with the connection's
token, whose user must be a Maintainer or Owner of the project. Username:
the token's `username` (`gitlab+deploy-token-N`).

**`push`** (`repository_push`): a project **access token**, scope
`write_repository` alone, access level Developer (30); username
`project-access-token` (GitLab accepts any non-blank one). It is offered only
when one of two confinements, `GITLAB_PUSH_CONFINEMENTS`, is verified at the
connection's check (`gitLabPushConfinement`) and recorded in
`details.pushConfinement`:

1. **`no_internal_visibility`: gitlab.com.** GitLab does not offer Internal
   visibility there: "Internal projects and groups" is a Self-Managed and
   Dedicated feature (user/public_access). A project access token then
   reads its own project, and public projects that anyone can read. This is
   verified by the base URL. Project access tokens there need Premium or
   Ultimate. In a Free namespace GitLab refuses to create one; that is a
   refusal for the repository, so the request is answered with a deploy
   token instead (below).
2. **`external_bot`: any other GitLab, with the admin's opt-in**
   (`pushThroughExternalBots` at registration). GitLab confines an External
   user: it "can access internal or private groups and projects where they
   are members" (administration/external_users), and a token's bot is a
   member of its own project only.
   - **Checked at each connection check:** the connected user is an
     administrator (`GET /user`: `is_admin: true`), and the authorization
     granted `admin_mode`, which the admin API needs on an instance with
     Admin Mode (administration/settings/sign_in_restrictions). Otherwise
     the limitation is `admin_required`.
   - **Checked for each token, before it is handed out:** the server marks
     the token's bot user External with the admin API
     (`PUT /users/:user_id` with `external=true`; `user_id` is in the token's
     create answer), then reads it back (`GET /users/:user_id`, where an
     administrator sees `external`). If either step fails, the server
     revokes the token, and the request is answered with a deploy token
     (below). A bot never holds a token the sandbox has while the bot is
     still internal.
   - **The cost:** the server holds an administrator's token for that
     GitLab, sealed like every secret. That is why it is opt-in.

Without either confinement (a self-managed or Dedicated GitLab without the
opt-in), the connection declares `repository_fetch` only and lists the
limitation `push_not_confined`. **What the product does then:**

- a worker's `push` request (its runner asks `push` for every git
  operation) gets read access (`grantableRepositoryAccess`), so it clones
  and fetches;
- GitLab refuses its push;
- no worker of that host pushes a branch or opens a merge request itself;
- the settings page and the project show "Workers cannot push to this
  GitLab" with the reason.

**Issuing and revoking.** Deploy tokens use the API's timestamp expiry.
Project access tokens use a UTC date.

- **The project access token's date:** the server sets the first date whose
  midnight is at least two hours away. The answer advertises `expiresAt`
  one hour after issuance.
- **Revocation at `expiresAt`:** the server schedules a revocation for every
  sandbox token, in the transaction that records its issuance (pg-boss, at
  `expiresAt`):
  - `DELETE /projects/:id/deploy_tokens/:token_id` for a deploy token;
  - `DELETE /projects/:id/access_tokens/:token_id` for a project access
    token.

  The job is retried until the revocation is settled
  (`sandboxTokenRevocationState`):
  - **Confirmed:** a 2xx answer.
  - **A 404 that identifies the token as missing.** GitLab also answers
    `404 Project Not Found` when the connection's user can no longer see the
    project, before it looks the token up, and the token, which has its own
    authorization, may still work. So after a 404 the server looks: the
    project must answer (`GET /projects/:id`), and the token lookup
    (`GET /projects/:id/access_tokens/:token_id` or
    `…/deploy_tokens/:token_id`) must answer 404, or show the token revoked
    or expired (`SandboxTokenLookup`: `absent` or `inactive`).
  - **Anything else stays pending:** a project that does not answer, a
    lookup that fails, a token still active. The job keeps retrying, so a
    restored access lets it finish, until the token's provider expiry (its
    `expires_at`) passes.

  The `git_credential_issuances` row holds the provider token ID, the token's
  SHA-256, the advertised expiry and the provider expiry. The job and the
  per-session Postgres lock serialize revocation with rotation across replicas.

- **The next push request:**
  - Before its token's revocation, the session's project access token is
    **rotated** (`POST /projects/:id/access_tokens/:token_id/rotate`, which
    revokes the previous token at once and keeps the same bot). The new
    token gets its own revocation at its `expiresAt`.
  - After the revocation, a **fresh** project access token is created, with
    a new bot, made External again under `external_bot`.
  - Rotations and creations of a session run one at a time, since rotating
    a token that was already rotated revokes the whole family.
- **Access ends:** terminal session transitions, deletion, sandbox sleep,
  handoff, project access loss and connection removal invalidate existing
  and pending issuances transactionally. Provider tokens are queued for
  immediate revocation. A pending issuance that finishes afterward records
  its token for cleanup and withholds it from the runner.
- **If revocation keeps failing,** GitLab still expires deploy tokens within
  an hour and project access tokens at their UTC date, at most about 26
  hours after issuance.
- **A push credential refused: read access, for that request at least.** A
  worker asks `push` for every git operation, clones included. So a refusal
  of the push credential must not leave it without any credential. The
  server applies `pushCredentialFailureScope` to GitLab's failure:
  - **Every refusal:** the same request is answered with a deploy token
    (read).
  - **`repository`** (`REPOSITORY_PUSH_REFUSAL_KINDS`: `forbidden`,
    `not_found`) establishes that the repository cannot get write
    credentials through this connection. Examples: a Free namespace on
    gitlab.com, a user who is not a Maintainer. The refusal is recorded in
    Postgres for the connection and the repository, with its time and
    reason. While it is active (`isPushRefusalActive`, one hour,
    `REPOSITORY_PUSH_REFUSAL_RETRY_MS`), push requests for that repository
    get read access without asking GitLab (`grantableRepositoryAccess` with
    `pushRefused`).
  - **`request`** (`REQUEST_PUSH_FAILURE_KINDS`: `validation`) concerns that
    request alone. GitLab answers 400 when a trial namespace already holds
    its one project access token, which another worker may be using and
    rotating. Nothing is recorded: the next request asks again, and other
    workers keep their write credentials.
  - **An External flag that does not stick** (`external_bot`) is
    request-scoped too: the token is revoked, this request gets read access,
    and the server runs the connection's check at once. If the admin rights
    are gone, that check drops `repository_push` for the whole connection
    (`admin_required`).
  - **The project shows a recorded refusal:** `Project.sourceControl` drops
    `repository_push` and lists `push_refused`, with the reason in its
    message. After the hour the server tries again, so an upgrade or a new
    role is picked up.
  - **What does not count:** an outage (`rate_limited`, `server`,
    `transport`, `timeout`) and a rejected connection token (`unauthorized`).
    These are answered as they are, with no fallback and nothing recorded.
  - **If the deploy token is refused too** (the user is not a Maintainer),
    the answer is `forbidden`.

**Not used:** fine-grained personal tokens (no API to issue them) and deploy
keys (SSH only). A read-write deploy key per session is the way to push on
a GitLab without either confinement. It needs an SSH credential path in the
runner and a credential response for a key, a later change.

What this does not give, compared with GitHub, is listed in
[gitlab.md](gitlab.md), "Credentials for sandboxes".

### Merge requests on GitLab

A GitLab merge request is the session's change request. It uses the same
`PullRequestDetail`, board inputs, toggles and routes, with `host: gitlab`.
The UI uses the provider's words (`changeRequestTerms`: "merge request",
`MR`, `!95`); the protocol and the API keep "pull request". The server's
GitLab implementation returns the same shapes as its GitHub one, through the
mapping functions of `packages/protocol/src/merge-requests.ts`:

| Field                    | From GitLab                                                                                                                                                                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repository`             | the project's namespace path (`owner`, nested groups kept) and path (`name`)                                                                                                                                                                  |
| `number`, `url`          | `iid`, `web_url`                                                                                                                                                                                                                              |
| `state`, `draft`         | `gitLabMergeRequestState(state)` (`locked` and unknown states read as `open`), `draft`                                                                                                                                                        |
| `author`                 | `author.username`                                                                                                                                                                                                                             |
| `head`, `base`           | `source_branch` and `sha`; `target_branch` and `diff_refs.start_sha` (the target's head when the diff was computed)                                                                                                                           |
| `changedFiles`           | `changes_count` (null for `"1000+"`); `additions` and `deletions` are null: GitLab does not count them                                                                                                                                        |
| `commits`, `commitCount` | `GET /projects/:id/merge_requests/:iid/commits`, reversed to oldest first                                                                                                                                                                     |
| `checks.items`           | the merge request's **head pipeline** only (`head_pipeline.id`, in `head_pipeline.project_id`), read as `gitLabCheckSource(version)` says (below); each job or status through `gitLabJobCheckRun(status, allow_failure)` then `checkRunState` |
| `reviews.items`          | reviewers (`GET /projects/:id/merge_requests/:iid/reviewers`) through `gitLabReviewState`, plus an `approved` review for each approver who is not a reviewer (`GET …/approvals`, `approved_by`)                                               |
| `mergeability`           | `gitLabMergeability({ detailedMergeStatus, hasConflicts })` then `mergeabilityOf`                                                                                                                                                             |
| review comments          | diff notes of the discussions (`GET /projects/:id/merge_requests/:iid/discussions`), unresolved threads only                                                                                                                                  |

- **Checks come from the head pipeline, never from a commit's statuses at
  large.** A branch pipeline and a merge request pipeline can run the same
  commit with the same job names and different results. Listing the latest
  statuses by commit could show a passing branch job while the merge
  request's own job failed (GitLab:
  ci/pipelines/mr_pipeline_troubleshooting). So the server reads only the
  merge request's `head_pipeline`, in that pipeline's project
  (`head_pipeline.project_id`), on that pipeline's own commit
  (`head_pipeline.sha`, a temporary merge commit for a merged-results
  pipeline, never the source branch's `sha`). `getPullRequest` reports it
  as the pull request's `checksSource` (`gitLabChecksSource`), and
  `listPullRequestChecks` receives it back ("The server side").
  - **GitLab 17.9 and later** (`pipeline_statuses`):
    `GET /projects/:project_id/repository/commits/:sha/statuses?pipeline_id=:id`,
    with `sha` = `head_pipeline.sha`, the latest of each name. The
    `pipeline_id` filter was introduced in 17.9 (api/commits). This covers
    the pipeline's jobs, its trigger jobs, and the statuses other tools
    posted to it.
  - **Older or unknown versions** (`pipeline_jobs`):
    `GET /projects/:project_id/pipelines/:id/jobs`, which leaves retried
    jobs out by default, plus its trigger jobs (`…/bridges`; `…/trigger_jobs`
    from 19.2, which deprecates `bridges`). Statuses posted by other tools
    cannot be scoped to the pipeline there, so they are left out.
  - `gitLabCheckSource(version)` chooses between the two, from the version
    the connection's check read (`details.version`).
  - A failed job that may fail (`allow_failure`) is `neutral`, shown as
    skipped: it neither fails nor holds the merge request, as on GitLab.
  - A blocking manual job holds it (`pending`) until someone runs it.
  - An unknown status is never a success.
  - Without a head pipeline (none ran, or the user cannot see pipelines:
    GitLab only shows `head_pipeline` to users who can view them) there are
    no checks.
- **Reviews.**
  - GitLab keeps one state per reviewer and no review text, so `summary` is
    empty and `url` is the merge request's page.
  - Approvals name no commit (a project can have GitLab reset them on
    push), so `commitSha` is null.
  - `submittedAt` is GitLab's `approved_at` when it gives one, else when the
    server first saw the approval; `decidingReviews` needs it.
  - `required` is decided as for GitHub.
- **Mergeability.**
  - `unchecked`, `checking`, `preparing` and `approvals_syncing`: not
    computed yet.
  - `conflict` (or `has_conflicts`): conflicts.
  - `need_rebase` is `behind`; `draft_status` is `draft`; `ci_must_pass`
    and `ci_still_running` are `unstable`.
  - Every other status is a rule of the project, `blocked`. That includes
    approvals, discussions, blocking rules, and statuses GitLab adds later.
- **Opening.** `POST /projects/:id/merge_requests` opens one from the
  session's branch to the project's default branch; a draft is a title
  prefixed with `Draft: `. GitLab answers 409 when the branch already has an
  open merge request. That leads to the same lookup as on GitHub
  (`GET /projects/:id/merge_requests?source_branch=…&state=opened`), with
  merge requests from forks left out. On a connection without
  `repository_push`, a sandbox cannot push the session's branch: opening
  answers `no_branch` until the branch reaches GitLab another way (someone
  pushes it), and a merge request of that branch is then followed as
  `detected`.
- **Polling, no webhook yet.** GitLab webhooks are per project (Maintainer)
  or per group (Premium), so a GitLab connection does not declare
  `webhooks`. It is polled on the schedule of [github.md](github.md), "Pull
  request sync". GitLab's REST API has no general conditional requests, so
  each read costs its requests, within the connected user's rate limit.
- **Review comments** are discussions, and GitLab says which threads are
  resolved. So "Automatically fix review comments" can skip resolved ones,
  which GitHub's REST API does not allow.

## Single sign-on

People sign in with an identity provider over OpenID Connect
(`packages/protocol/src/sso.ts`; setup and provider steps in
[sso.md](sso.md), security model in ARCHITECTURE.md). An admin configures
the providers; the login page offers one button per provider. The server is a
confidential client: authorization code flow with PKCE (`S256`), `state` and
`nonce`, scopes `openid email profile`, client authentication
`client_secret_basic` (or `client_secret_post` when the provider offers only
that), and it validates the ID token itself.

### Providers

A provider (`SsoProviderSchema`, strict: never a secret) has an `id`, a
`slug` (`SSO_PROVIDER_SLUG_PATTERN`, it names its routes), a `displayName`,
the `issuer` its discovery document announces, a `clientId`, its
`allowedDomains`, `passwordLogin`, its `callbackUrl` (the redirect URI to
register at the provider: `ssoCallbackPath(slug)` on the server's
browser-facing origin), how many accounts are linked to it
(`linkedAccounts`), and its times. At most `MAX_SSO_PROVIDERS` (10). The
slug, the issuer and the client id never change (account links are per
provider and subject); the display name, the client secret, the domains and
`passwordLogin` do.

The client secret is write-only. It is sealed like a source control secret
("Secrets at rest" above), with the HKDF info `sso-secrets-v1` and the
additional data `<provider id>\0client_secret`; without
`ORCH_ENVIRONMENT_KEY` no provider can be added (`encryption_key_missing`).

### Settings routes

Admins only (403 `admin_required`); errors are `SsoApiError` bodies (the
code, its status in `SSO_ERROR_HTTP_STATUS`); answers carry
`Cache-Control: no-store`.

| Method and path                 | Body                       | Response                                                                                                   |
| ------------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `GET /api/sso/options`          |                            | `SsoOptions`: `publicOrigin` (for callback URLs), `encryptionAvailable`                                    |
| `GET /api/sso/providers`        |                            | `SsoProvider[]`, oldest first                                                                              |
| `POST /api/sso/providers`       | `CreateSsoProviderRequest` | 201 `SsoProvider`; 422 `discovery_failed`; 409 `already_exists`, `limit_reached`, `encryption_key_missing` |
| `PATCH /api/sso/providers/:id`  | `UpdateSsoProviderRequest` | `SsoProvider`; 404 `not_found`                                                                             |
| `DELETE /api/sso/providers/:id` |                            | 204; removes its account links and its sign-ins in progress (the accounts stay)                            |

Adding a provider reads `<issuer>/.well-known/openid-configuration` first.
`discovery_failed` (with the reason) when it cannot be read, its `issuer`
differs from the one entered (up to a trailing slash), it does not offer the
`code` response type, it lists PKCE methods without `S256`, it signs ID
tokens with no asymmetric algorithm, or an endpoint is not `https:` (`http:`
only on a loopback host, `isAllowedSsoUrl`).

### Sign-in

1. The login page reads `GET /api/auth/sso` (no login):
   `{ providers: [{ slug, displayName }] }`.
2. A button posts `POST /api/auth/sso/:slug/start` with
   `{ redirect? }` (a same-site path, `isSafeRedirectPath`). The server
   stores the sign-in (SHA-256 of a 256-bit `state`, of a `nonce` and of the
   browser's binding cookie; the PKCE verifier sealed; the redirect URI; the
   path; ten minutes, `SSO_FLOW_TTL_MS`), sets the binding cookie `orch_sso`
   (HTTP-only, `SameSite=Lax`, path `/api/auth/sso`, ten minutes; reused when
   the browser already has one) and answers `{ authorizationUrl }`. 404
   unknown provider, 429 past 10 starts a minute from one address or IPv6
   `/64` (with `Retry-After`), 502 the provider's discovery failed, 409 no
   encryption key.
3. The web app sends the browser to `authorizationUrl`; the provider sends
   it back to `GET /api/auth/sso/:slug/callback?code=&state=` (or
   `error=`), with `iss` when it supports RFC 9207.
4. The callback consumes the sign-in (single use, alive, of this provider,
   from the browser holding the binding cookie), exchanges the code with the
   client secret and the verifier, validates the ID token (signature with the
   provider's keys, `iss`, `aud` and `azp`, `exp` and `iat` with 60 s of
   skew, `sub`, `nonce`), and reads the email (`email` with `email_verified`,
   or Entra ID's `xms_edov`; from the userinfo endpoint when the ID token
   lacks them and its `sub` matches).
5. It finds the account (below), opens a login session exactly like a
   password login (the `orch_sid` cookie) and redirects (303) to the path
   of step 2, or to `/login?sso_error=<code>` (`ssoLoginErrorUrl`).

`SSO_LOGIN_ERROR_CODES`: `state_invalid` (unknown state, another provider's,
or another browser), `state_expired`, `state_used`, `denied` (the provider
answered `access_denied`), `provider_error` (another error from the
provider), `provider_unavailable`, `token_invalid` (code refused, ID token
invalid, or a callback `iss` that differs or is missing when announced),
`email_missing`, `email_unverified`, `email_not_authoritative` (the provider
is not authoritative for the address, see "Accounts"), `domain_not_allowed`,
`identity_conflict`, `provider_removed`, `internal`. Clients read an unknown
code as `internal` (`SsoLoginErrorCodeSchema`). The URL never carries the
email or a detail; the server logs the detail.

### Accounts

In one transaction, under an advisory lock on the email:

1. the account linked to (provider, `sub`) in `sso_identities`, whatever its
   email is now (the link keeps the last verified email for the record);
2. else, only when the provider is authoritative for the address
   (`isAuthoritativeEmail`; refused with `email_not_authoritative`
   otherwise), the account with that email, linked now; refused with
   `identity_conflict` when it is already linked to another subject of this
   provider (one identity per account and provider);
3. else, when the email's domain (`emailDomain`) is one of the provider's
   `allowedDomains`, a new account without a password (`users.password_hash`
   null) and its link, then `SsoUserProvisioning.userCreated` gives the
   account the `member` role in the default organization and selects it in
   the same transaction. The default organization keeps its identity when
   renamed. If it has been deleted, provisioning rolls back;
4. else `domain_not_allowed`.

A provider's rule (`sso_providers.email_authority`) is set from its issuer
when it is added: `google` for `https://accounts.google.com`, under which
only a `gmail.com` address or an ID token with `hd` (Google Workspace) is
authoritative (Google's "Verify the Google ID token" rules); `provider` for
the others, which are authoritative for every address they mark verified.

`Me.admin` stays the first account's. Password login treats an account
without a password as an unknown email. A provider whose `passwordLogin` is
false refuses a verified password login (403, `code: 'sso_required'`, "Password
login is off for this account: sign in with <name>.") for the accounts linked
to it and those whose email domain is one of its `allowedDomains`, except the
first account.

## SAML 2.0 and SCIM 2.0

Browser settings schemas and paths live in `packages/protocol/src/saml-scim.ts`.
See [sso.md](sso.md) for identity provider setup and deprovisioning semantics.

| Method and path                                           | Request and response                                                                   |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `GET /api/sso/saml`                                       | `SamlProvidersSchema`, including ACS URLs and audiences                                |
| `POST /api/sso/saml`                                      | `SamlProviderInputSchema`; 201 `SamlProviderSchema`                                    |
| `PUT /api/sso/saml/:id/metadata`                          | `SamlMetadataUpdateSchema`; 200 `SamlProviderSchema`                                   |
| `DELETE /api/sso/saml/:id`                                | 204                                                                                    |
| `POST /api/auth/saml/:slug/start`                         | `SsoStartRequest` → `SsoStart` and the SAML binding cookie                             |
| `POST /api/auth/saml/:slug/callback`                      | Form-encoded `SAMLResponse` and `RelayState` → 303 with login result                   |
| `GET /api/organizations/:id/provisioning`                 | `ScimSettingsSchema` with service URL, status, role mappings and allowed email domains |
| `POST /api/organizations/:id/provisioning/credential`     | 201 `ScimCredentialSchema` with the credential this once                               |
| `DELETE /api/organizations/:id/provisioning/credential`   | 204                                                                                    |
| `PUT /api/organizations/:id/provisioning/role-mappings`   | `ScimRoleMappingsSchema`; 204                                                          |
| `PUT /api/organizations/:id/provisioning/allowed-domains` | `SsoAllowedDomainsSchema`; 204                                                         |

`GET /api/auth/sso` includes a `saml: true` flag on SAML login options.
A SAML provider's ACS URL is also the SP entity ID and assertion audience.
The callback accepts only a response to a request the browser started in
the last five minutes. It rejects unsigned assertions, reused assertion IDs,
an untrusted issuer, absent or mismatched audience or bearer recipient,
and invalid assertion time bounds. The endpoint answers with the same
login cookie and safe redirect as OIDC.

The SCIM base is `/api/scim/v2/:id`, with the organization UUID.
Clients authenticate with `Authorization: Bearer <provisioning credential>`
and use `application/scim+json`. Responses include SCIM schemas and
status codes. The authenticated `GET /ServiceProviderConfig` advertises
capabilities. `/Users` and `/Groups` support collection GET (ListResponse)
and POST (201 and Location), plus GET, PUT, PATCH and DELETE (204) at
`/:resourceId`. Lists accept one equality expression on `id`, `externalId`,
User `userName` or `emails.value`, or Group `displayName`, and the one-based
`startIndex` and `count` (maximum 200 per page).

SCIM rejects a new account or a change to an existing account's email with
400 `invalidValue` unless the resulting email has an exact domain approved
by the instance admin for this organization. An empty list blocks all new
email claims.

User writes accept `userName`, `externalId`, `displayName`, basic `name`
fields, `emails` and boolean `active`. Groups have `displayName`,
`externalId` and direct User `members`. `PatchOp` applies add, replace and
remove sequentially to writable attributes, including direct membership
removal with `members[value eq "<id>"]`. Out-of-directory members are
refused. Bulk operations, nested groups, sorting and ETags are unsupported.

Deactivation disables the account, revokes its sessions and tokens, and
queues stops for its running sessions. The organization membership remains
stored. Reactivation updates that same membership with the current
directory role and the user signs in again.

Security-relevant SAML settings and provisioning mutations are recorded in
`audit_events`. SAML logins use `auth.login` with the method and outcome.
SAML provider settings use `saml.provider_*`. Provisioning uses `scim.*`
for credential, role mapping, email domain, user and group changes and credential
refusals. The SCIM credential is never included in the audit log.

## Git credentials

A sandbox never holds a long-lived git secret. When git needs a credential
(clone, fetch, push), the runner asks the server for one that is valid for
the session's repository only and for about an hour
(`packages/protocol/src/git.ts`). Over HTTP, with the runner token, like an
attachment download:

```
POST /api/runner/sessions/:sessionId/git-credential     (runnerGitCredentialPath)
Authorization: Bearer <runner token>
Content-Type: application/json

{ "requestId": "5d1e…", "operation": "push", "repoUrl": "https://github.com/example/cctf-2.git" }
```

```json
{
  "requestId": "5d1e…",
  "username": "x-access-token",
  "token": "<the secret>",
  "expiresAt": "2026-12-10T23:00:00.000Z"
}
```

- `requestId`: a UUID the runner chooses. The answer and the error body echo
  it; it is what both sides log about a request, never the token.
- `operation`: `fetch` (clone, fetch, pull: read access to the repository's
  content) or `push` (write access).
- `repoUrl`: the repository git asks about, as its credential helper
  received it (`https`, a domain name, no credentials).
- `repositoryId`: selects an entry of the session's repository snapshot.
  Omitting it targets the primary and keeps older runners compatible.
- `cli`: optional `github` or `gitlab` when asking for read-only access to
  that provider's API. CLI credentials are separate from transport tokens.
- `fresh` (default false): git rejected the credential the runner held for
  this repository and operation, so the server must issue a new one, not
  one it has cached.
- `token`: the secret, git's HTTPS password with `username`. 8 to 4,096
  characters without control characters.
- `expiresAt`: when the helper must stop using the credential. For GitLab
  push credentials the server schedules revocation at that time.

### Rules

What keeps a credential where it belongs (`decideGitCredential` for rules 2
to 4):

1. **One route, one caller.** Only a runner token opens the route, never a
   browser cookie, so the answer cannot reach a browser. It is answered with
   `Cache-Control: no-store`.
2. **The session's own sandbox.** The session must be attached to the
   sandbox of the token; anything else answers `not_found`, whatever the
   reason. A session that ended answers `session_closed`.
3. **The session's own repositories.** The server selects a checkout from
   `sessions.repository_snapshot`, using `sessions.repo_url` for legacy
   sessions. It verifies `repoUrl` against that checkout (`sameRepository`:
   same host and path without `.git`, case ignored), and an unknown id or
   different URL returns `repository_mismatch`. An explicit connection in
   the snapshot is used exclusively and must still have a current grant
   for that repository. A project-less session gets `not_configured`.
   The same rule applies to workers, reviewers and orchestrators. Review
   checkouts fetch their pinned commit over the session's remote. Git sends a
   credential to the host it asked about, so this also keeps a credential
   from ever reaching another host. A runner applies the same comparison
   before it reuses a credential it holds (`canReuseGitCredential`).
4. **The least access.** `fetch` gets read access to the content. `push`
   gets write access, and only a worker session that has a branch may ask
   it (`forbidden` otherwise): an orchestrator or a reviewer never writes to
   the repository. The transport credential carries contents access only.
   CLI credentials carry read-only repository API permissions. The server
   opens pull requests itself.
5. **Short-lived.** The server only answers a credential that stays valid
   for more than a minute and advertises at most one hour, and a runner
   stops handing one to git at that margin (`isGitCredentialUsable`), then
   asks again.
6. **Dropped when rejected.** A credential the git host rejects before its
   `expiresAt` (a revoked token) is not handed out again: the runner drops
   it when git erases it (`mustEvictGitCredential`) and asks with
   `fresh: true`, and the server then asks its git host client for a new
   credential (`issueRepositoryCredential` with `fresh: true`), never one it
   has cached. The server issues at most one fresh credential per session,
   repository, connection and operation per minute (`GIT_CREDENTIAL_FRESH_INTERVAL_MS`) and answers
   `rate_limited` with `retryAt` to a sooner one, so a sandbox cannot make
   it ask the git host for tokens in a loop.
7. **Nowhere else.** `GitCredentialResponseSchema` is the only schema of the
   protocol with a field for the credential. It is not an event, not a
   runner command (commands are stored in `runner_commands` and resent) and
   not a WebSocket message (frames are buffered and can be logged): none of
   them can carry it.
8. **Always redactable, never an injection.** A token shorter than the
   redactor's minimum (`MIN_SECRET_LENGTH`) or with a control character is
   not a valid answer: git's credential helper protocol is line based, and a
   line break would let a value add attributes.

### In the runner

- The runner gives the credential to git through a credential helper of its
  own (`credential.helper`, with `credential.useHttpPath` so git tells the
  repository), which answers `get` from memory and ignores `store`; `erase`
  is never ignored (below). It builds `repoUrl` as `https://<host>/<path>` from what git gave
  the helper, and answers nothing for another protocol than `https` or when
  git gave no path (it never assumes the session's repository).
- It never writes the credential to a remote URL, git's configuration, a
  credential store or cache, a file of the volume (`events.jsonl`,
  `state.json`), the agent's baseline environment, a command line, an event
  or a log line. The provider CLI wrappers get credentials through the same
  socket, pass the token only in that invocation's environment and redact
  the CLI's output before forwarding it.
- It registers the token with its `SecretRedactor` before handing it to
  git, so the token is replaced by `[redacted]` in every event, log line
  and frame it sends afterwards. The server registers it when the git host
  issues it. Both redact, so a token an agent prints never enters the
  history.
- It keeps a credential in memory together with the `repoUrl` and the
  `operation` of the request it answered, per session, checkout and purpose, and reuses it only
  under `canReuseGitCredential`: git must ask about the same repository
  (`sameRepository`), for the same operation, and the credential must stay
  valid long enough (`isGitCredentialUsable`). Git asks its helper about
  every HTTPS remote of a session (another remote, a submodule) and sends
  the answer to that remote's host, so a credential is never looked up by
  session and operation alone. A request about anything else goes to the
  server, which answers `repository_mismatch`, and git gets no credential.
- Git calls the helper's `erase` when the git host rejected a credential.
  The runner then drops the credential it holds for that repository when
  git erased that very token, or erased without naming a password
  (`mustEvictGitCredential`); an older token, already replaced, drops
  nothing. The next `get` finds nothing to reuse and asks the server with
  `fresh: true`. A token git erased is never handed to git again, even if
  the server answers it once more: the helper then answers nothing.
- It sets the helper for the repository's URL only
  (`credential.<repository URL>.helper`), so git does not even ask it about
  another remote. The check above holds whatever git's configuration says:
  an agent can change that configuration.
- Git's helper protocol does not say whether git fetches or pushes. A worker
  session with a branch asks `push` for every operation (write access
  includes read); any other session asks `fetch`.
- It waits 30 s for the answer (`GIT_CREDENTIAL_TIMEOUT_MS`). Without one,
  git goes on without a credential: a public repository still works, as
  before, and a failed private clone reports safe git diagnostics and guidance
  for fixing its connection or grant, when available.

### Errors

`GitCredentialError` bodies: the API error plus `code`, `requestId` (null
when the server could not read it) and `retryAt` (set for `rate_limited`).
An optional `reason` distinguishes `connection_missing`, `grant_missing` and
`github_app_not_installed` for the session's repository. The message never
contains a credential.

| Code                     | HTTP | Meaning                                                         | Ask again    |
| ------------------------ | ---- | --------------------------------------------------------------- | ------------ |
| `unauthorized`           | 401  | missing or invalid runner token                                 | no           |
| `token_superseded`       | 401  | the runner token is of an earlier generation of its sandbox     | no           |
| `insufficient_scope`     | 403  | the runner token lacks the `git` scope                          | no           |
| `not_found`              | 404  | no such session, or not attached to the token's sandbox         | no           |
| `session_closed`         | 410  | the session ended                                               | no           |
| `repository_mismatch`    | 403  | the request names another host or repository path               | no           |
| `forbidden`              | 403  | the session may not do this operation, or the git host refuses  | no           |
| `not_configured`         | 501  | no serving connection or the session has no project             | no           |
| `repository_unavailable` | 422  | the server's identity on the git host cannot see the repository | no           |
| `rate_limited`           | 429  | the git host's rate limit, or fresh credentials asked too often | at `retryAt` |
| `host_unavailable`       | 502  | the git host failed or did not answer                           | yes          |
| `internal`               | 500  | anything else                                                   | yes          |

`isRetryableGitCredentialError` gives the last column. The server gets the
credential from the git host client of the connection that serves the
session's repository ("Source control", "Which connection serves a
repository"). First it caps the access `decideGitCredential` allowed by what
that connection declares, and by what the provider refused for that
repository (`grantableRepositoryAccess`):

- `write` needs `repository_push` and no active refusal of push credentials
  for the repository (`isPushRefusalActive`), and becomes `read` otherwise;
- `read` needs `repository_fetch`;
- with nothing left, the answer is `not_configured`.

A provider declares a capability only for credentials it confines to the one
repository itself, reads included. When the provider refuses the push
credential itself (`pushCredentialFailureScope` is not null; an outage
never is), the server answers that same request with a read credential. It
records the refusal for the repository only when the failure establishes
that the repository cannot get write credentials (`repository`: `forbidden`,
`not_found`), never for a failure of that request alone (`request`:
`validation`). A worker, whose runner asks `push` even to clone, thus keeps
reading a repository it cannot write. This holds on GitHub too, for an App without write access to
contents ("Repository credentials on GitLab"). Then it calls `issueRepositoryCredential`
with `contents: read` or `contents: write`: an installation token on GitHub
([github.md](github.md)); a deploy token to read, or a project access token
to push under a verified confinement, on GitLab ("Repository credentials on
GitLab", [gitlab.md](gitlab.md)). It maps the client's failures
(`GitHostError.kind`): `not_configured` as is, `not_found` to
`repository_unavailable`, `forbidden` as is, `rate_limited` as is with
`retryAt`, and `unauthorized`, `validation`, `server`, `transport` and
`timeout` to `host_unavailable`. The `username` is the host's: GitHub's
`x-access-token`, a GitLab deploy token's own, or `project-access-token`.

### Why HTTP, and what it does not cover

A credential in a runner command would be stored in Postgres and resent on
every connection; in a WebSocket frame it would sit in send buffers and in
any frame log, next to events. An HTTP answer is read once by the code that
asked. The route also works while the WebSocket reconnects, any server
instance can answer it, and a server that does not know it answers a plain
404: an answer that is not a `GitCredentialError` body counts as
`not_configured`.

- **Capability.** `git.credentials`: the runner asks this way and follows
  the rules above.
- **Not limited to a branch.** A git host limits a credential to a
  repository, not to the session's branch: protect the default branch on
  the host.
- **Revocation.** Session end or deletion, sandbox sleep, ownership transfer,
  project access loss and connection removal persist revocation intent and
  queue immediate provider cleanup. GitLab accepts the provider token ID.
  GitHub's `DELETE /installation/token` uses that token as its bearer.
  The server seals the GitHub bearer with `ORCH_ENVIRONMENT_KEY` before
  delivery and binds the envelope to its issuance ID and original GitHub
  API base. Only the revocation worker opens it, using the configured
  current or previous key. The worker deletes the ciphertext upon
  revocation or expiry. The ledger retains the token hash and expiry.

What the server adds to these rules (`apps/server/src/git-credentials/`, see
[github.md](github.md), "Credentials for sandboxes"):

- **Every answer is a new token.** The server asks its git host client for a
  credential of the session's own (`exclusive`): never a cached one, never
  one another sandbox holds. `fresh` therefore changes nothing in what is
  issued; its limit of one per minute still applies.
- **A limit per session.** At most 10 requests of a session reach the git
  host in any 10 minutes, both operations together; the next one answers
  `rate_limited` with `retryAt`. A runner that keeps its credential, as
  above, asks a few times an hour.
- **`not_configured` for another host.** A session whose repository no
  connection serves ("Source control", "Which connection serves a
  repository") gets
  `not_configured`, like every session of a server without one: a
  credential of one host is never issued for a URL on another.
- **A request that is not one** (no `requestId`, an unknown `operation`)
  answers a plain 400 without a `code`, which a runner reads as "no
  credential". A `repoUrl` that is not a repository URL is another
  repository: `repository_mismatch`.
- **Recorded.** Every request that reaches the git host is a row of
  `git_credential_issuances` (who, when, which repository, which operation,
  the outcome, and the credential's hash and expiry when issued).
  `git_credential.issue` audits the response or refusal, and
  `git_credential.revoke` audits provider revocation settlement and GitLab rotation.

## Agent credential

A direct Gemini CLI credential carries `GEMINI_API_KEY` in the same sealed
payload used by other agents. The runner puts it in the Gemini process
environment. Existing `GEMINI_API_KEY` and `GOOGLE_API_KEY` project variables
and MCP references remain valid. The sealed account key takes precedence in
the Gemini CLI process, which clears its alternate `GOOGLE_API_KEY` variable.
The server refuses this credential in gateway-only mode or under a model
data-residency allowlist.

What an agent CLI needs to reach its model (the Claude subscription token
of `claude-code` sessions, or a model gateway token when the session's agent
account is an API key, see "Model gateway") never goes into a sandbox's environment, a
runner command, a WebSocket frame or an event, and never crosses the network
in clear. The runner asks the server for it before each agent start, and
gives it to the agent process only (`packages/protocol/src/agent-credential.ts`).
Over HTTP, with the runner token, like the environment; the answer is
sealed to a key of the sandbox, because the default runner channel is plain
`http://` on a network the sandboxes share:

```
POST /api/runner/sessions/:sessionId/agent-credential     (runnerAgentCredentialPath)
Authorization: Bearer <runner token>
Content-Type: application/json

{ "requestId": "5d1e…00e1" }
```

```json
{
  "requestId": "5d1e…00e1",
  "sealed": {
    "algorithm": "X25519-HKDF-SHA256-A256GCM",
    "ephemeralPublicKey": "MCowBQYDK2VuAyEA…",
    "nonce": "…",
    "ciphertext": "…",
    "tag": "…"
  }
}
```

- `requestId`: a UUID the runner chooses. The answer and the error body echo
  it; it is what both sides log about a request, never a value.
- `sealed`: the credential, sealed to the sandbox's key (below); `null` when
  the session's driver needs no credential from the server (`codex` without
  an account logs in with a device code inside its sandbox, an agent signed
  in with its CLI reads its own files on the account's credential volume,
  `fake` needs none), which is an answer, not a failure. Opened, it is the JSON `{ "variables": [...] }`
  (`AgentCredentialPayloadSchema`): what to set in the agent process's
  environment, and in no other; with `"modelGateway": { "api": "anthropic" }`
  (or `"openai"`), the only variable is a model gateway token in the API's
  `MODEL_GATEWAY_TOKEN_ENV` and the runner points the CLI at the gateway
  (see "Model gateway"). Names are among
  `AGENT_CREDENTIAL_ENV_NAMES` (`CLAUDE_CODE_OAUTH_TOKEN`,
  `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`,
  `CODEX_API_KEY`), all of them `SECRET_ENV_NAMES`, each at most once. A
  value has 8 (`MIN_SECRET_LENGTH`, so it can be redacted) to 16,384
  characters, without NUL.
- **Who may ask.** Only a runner token of the sandbox's current generation,
  with the `agent_credential` scope, presented from its sandbox's address,
  for a session attached to that sandbox (`SandboxesService.authorizeRunner`,
  see "Runner tokens"). The route ignores login cookies and answers
  `Cache-Control: no-store`.
- **Errors** are `AgentCredentialError` bodies (`code`, `requestId` or null,
  and a message that quotes no value): `unauthorized` 401 (missing or
  invalid runner token), `token_superseded` 401 (a token of an earlier
  generation of the sandbox), `insufficient_scope` 403 (the token lacks
  `agent_credential`), `not_found` 404 (no such session, or not this
  sandbox's: one code for both), `session_closed` 410 (the session ended, is
  stopping, or has a detach queued: Cleanup may still run in the sandbox,
  and gets no credential), `not_configured` 409 (the driver needs a
  credential the server does not have; the message says what, for example
  "CLAUDE_CODE_OAUTH_TOKEN is not configured on the server"),
  `no_sandbox_key` 409 (the sandbox's container was created without a key,
  by an older server; a new session gets a new container with one) and
  `internal` 500. A body that is not a request answers a plain 400.
- **Capability.** A runner that fetches the credential announces
  `agent_credential.fetch`. The sandbox image compatibility check applies
  before a new sandbox attaches any session.

**The sandbox key and the seal.** When the server creates a sandbox's
container it creates an X25519 key pair for it, and delivers the private
key the way it delivers the runner token: in the container's environment
only (`ORCH_AGENT_CREDENTIAL_KEY`, PKCS#8 DER in base64, one of
`SECRET_ENV_NAMES`; the runner removes it from its own environment at
start). It stores only the public key, on the sandbox's row
(`sandboxes.agent_credential_key`, SPKI DER in base64, not a secret). The
key pair lives as long as the container: a new container gets a new one. To
answer, the server creates an ephemeral X25519 key pair, derives a shared
secret with the sandbox's public key, expands it with HKDF-SHA256 (empty
salt, `info` = `agent-credential/v1` then the ephemeral then the sandbox
public key, SPKI DER) into an AES-256-GCM key, and encrypts the payload
with a random 96-bit nonce and, as additional data,
`agent-credential/v1\n<sessionId>\n<requestId>` (`agentCredentialAad`). The
runner opens it with the sandbox's private key. The server never trusts a
key from a request.
`packages/protocol/test/fixtures/agent-credential-seal-v1.json` is a
known-answer test vector both implementations are checked against.

What this protects against, and what it does not:

- **The credential response is closed to a network attacker, passive or
  active.** The sandbox's private key never crosses the network, so another
  container on the sandbox network, even one with raw sockets that captures
  or rewrites traffic, sees only ciphertext and cannot have the answer
  sealed to a key of its own. The credential cannot be replayed to another
  session or request, and a changed byte fails the tag.
- **The runner channel uses TLS by default.** Runners verify the
  server with their provisioned public CA. TLS protects tokens, events,
  commands, git credentials and environment values in transit. Older
  sandboxes can still use their original plaintext endpoint in
  compatibility mode. See [Runner channel TLS](runner-tls.md).
- **What can read the container’s environment can open it.** This includes
  the sandbox’s own processes and infrastructure operators with access to
  the container.

**When the runner asks.** Before Setup, at attach and again whenever it
restarts the agent (runner restart recovery), so every value is registered
with its redactor before any output of the sandbox's own processes is
captured. A model gateway credential is asked for once more after Setup,
for the driver (a token can go idle during a long Setup; the new one
revokes the first); any other credential is asked for once. It holds the
opened variables in memory until the driver starts, then drops them (also
when Setup fails). Each attempt waits 10 s;
`internal`, a status without a code, an answer that does not open or parse,
or no answer is asked again, at most 3 times (1 s, then 2 s apart), within
the agent's startup deadline. Any other code stops at once. Without a
credential the agent does not start: the runner writes a fatal
`agent.error`, `agent_credential_missing` (`not_configured`, with the
server's message) or `agent_credential_unavailable` (anything else,
including the startup deadline, a sandbox without a key and an answer that
does not open), and the
session fails as described in "Stop and driver failure". A server older
than the route answers its default 404, which the runner reads as no
credential.

**Never persisted.** The runner registers each value with its redactor as
soon as it opens the answer, then keeps the variables in memory only: never
in its own environment, `state.json`, the event buffer, a log line, a file
or a command line. It removes `ORCH_AGENT_CREDENTIAL_KEY` from its own
environment at start, as it does the runner token. The driver sets the
variables in its CLI's environment, over every other variable (a token in
the runner's own environment is dropped); git, the credential helper, Setup
and Cleanup scripts, command cues and the browser never receive them. On
the server the credential comes from an `AgentCredentialProvider` at each
request (a gateway token when `apiKeyFor` answers a key for the session,
else the server's own environment) and is registered for
redaction; it is never written to Postgres (a gateway token only as its
hash), a log line (only the request id, session, driver, variable names and
gateway API) or an event.

## Model gateway

OpenCode and Aider use the existing session- and provider-bound gateway
grants. The OpenAI relay also accepts `POST /api/model-gateway/openai/v1/chat/completions`
under the same sandbox token and organization routing checks as Responses.
When upstream reports usage, the relay reads Chat Completions prompt,
completion and cached token counts.

A session with a configured model upstream or an API key reaches its model
through the server. The agent gets the gateway's URL and a short-lived token.
The server authenticates and relays each request to the selected provider
(`packages/protocol/src/model-gateway.ts`, `apps/server/src/model-gateway/`).
Subscription logins still use the default account flow when no explicit
upstream or residency restriction applies. See "Agent accounts" for
credential delivery and the CLI sign-in flow.

| Driver        | API                    | Token variable         | Points the CLI at the gateway with                                                               |
| ------------- | ---------------------- | ---------------------- | ------------------------------------------------------------------------------------------------ |
| `claude-code` | `anthropic` (Messages) | `ANTHROPIC_AUTH_TOKEN` | `ANTHROPIC_BASE_URL=<server>/api/model-gateway/anthropic`                                        |
| `codex`       | `openai` (Responses)   | `OPENAI_API_KEY`       | `codex -c model_provider="model_gateway" -c model_providers.model_gateway.base_url=… app-server` |

**Where the key comes from.** Direct routes using the operator-configured
base URL without a credential alias ask the `AgentCredentialProvider` (`apps/server/src/agent-credentials/`),
the interface that also serves the agent credential:

```ts
interface AgentApiKey {
  vendor: 'anthropic' | 'openai';
  value: string; // a secret
  accountId: string | null; // null: from the server's environment
}
apiKeyFor(subject: { sessionId: string; driver: AgentDriverId }): Promise<AgentApiKey | null>;
```

It answers the key of the session owner's default account for the driver
(`claude-code`: Anthropic, `codex`: OpenAI) when that account is an API key,
and null when it is a subscription or there is no key; the value is registered with the redactor before
it is returned. The server asks when the runner starts the agent (a key: a
gateway token, and `credentialFor` is not asked) and again at each request
the gateway relays (no key, or one of another vendor: `key_not_configured`),
so a changed or removed key takes effect at once. `DatabaseAgentCredentialProvider` (see "Agent accounts") answers the key of the user's default API-key account, and falls back to `EnvAgentCredentialProvider`, the server's `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` (registered for redaction at start), when the user has no default account. Configured cloud providers and
direct credential aliases instead use server environment credentials. A
direct route with a different base URL requires a server credential alias.

**The gateway token.** When the runner asks for the agent credential (see
"Agent credential") of a session that uses the gateway, the server
issues a token, `mgw_` then 32 random bytes in base64url,
and answers it sealed, with `modelGateway`. It stores only the SHA-256
(`model_gateway_tokens`) with what the token is bound to: the session, the
API, the sandbox and its generation (of the runner token that asked), and
the address the runner asked from. Issuing a token revokes the session's
older ones, so a session has one live token: the runner asks again at every
agent start. A token holds while all of these hold, read from Postgres at
each request:

- it is not revoked, and was used within the last 24 hours (each request pushes the expiry back, and a request
  in flight counts as use until it ends, so a long stream is never cut for
  idleness);
- its session is attached to its sandbox, neither ended nor stopping, and
  has no detach queued;
- its sandbox is at its generation (a stop, crash, failure or new
  provisioning moves it on, as for runner tokens) and accepts runners;
- the request comes from the address the token was issued to (its
  sandbox's: the runner's request was checked against the sandbox provider);
- the route is of its API.

The token is otherwise opaque and carries no scope of its own: it opens the
gateway, for one session's model requests, and no other route. The server
also redacts any text shaped like a token. The retention job
(`model_gateway.retain`, hourly) deletes the tokens that no longer hold.

**Routes.** Under `/api/model-gateway`, with the token in
`Authorization: Bearer` (or `x-api-key`), outside the login: the routes take
no cookie, and a request with an `Origin` (a browser) is refused.

| Method and path                                              | Relayed to                       |
| ------------------------------------------------------------ | -------------------------------- |
| `POST /api/model-gateway/anthropic/v1/messages`              | `POST /v1/messages`              |
| `POST /api/model-gateway/anthropic/v1/messages/count_tokens` | `POST /v1/messages/count_tokens` |
| `POST /api/model-gateway/openai/v1/chat/completions`         | `POST /v1/chat/completions`      |
| `POST /api/model-gateway/openai/v1/responses`                | `POST /v1/responses`             |

Those are what the CLIs call with a custom base URL
(code.claude.com/docs/en/llm-gateway-protocol.md;
learn.chatgpt.com/docs/enterprise/gateway-compatibility.md). Claude Code's
connection-warming `HEAD /api/hello` and its opt-in model discovery
(`GET /v1/models`) get `not_found`, which it tolerates. The query string
(`?beta=true`) is relayed to the direct providers, including the default
addresses of Settings, Agents and models, Providers.

**Admin settings.** `GET /api/settings/model-routing` reads and
`PUT /api/settings/model-routing` replaces a `ModelRoutingSettings`
document (`packages/protocol/src/model-routing.ts`). Both require an admin
session. The `anthropic` and `openai` fields select one provider for each
client API, or `null` for the server default. Each provider has a
`modelMap` from client model IDs to provider IDs, plus the endpoint and
credential reference fields specific to that provider. No secret is part of
the document. Postgres stores one document per scope. The gateway resolves the
organization from the session's project. A session without a project uses the
instance settings. For a project session, a missing or null organization route
inherits the instance route, and both scopes' allowlists apply.

`allowedRegions: null` disables the list for that scope.
`allowedRegions: []` blocks every upstream. Any enabled list must include
all processing locations for the selected provider before the gateway
relays a request. Unclassified defaults, global routes and Bedrock
cross-region model selections are denied. A denied route does not fall
back to another provider or subscription. See [regional routing setup](real-agents.md#regional-model-routing-and-data-residency).

**Model access and sign-in settings.** `GET /api/settings/agents` returns
`AgentsSettings` (`packages/protocol/src/agents-settings.ts`): `gatewayOnly`,
`anthropicBaseUrl` and `openaiBaseUrl`, each as `{ value, defaultValue,
source }`, where `source` is `default` (nothing stored), `environment`,
`imported` or `user` (see [Installation settings](settings-store.md)).
`PATCH /api/settings/agents` takes `AgentsSettingsUpdate`: the settings to
change, at least one, `null` putting one back to its default. An address is
trimmed, at most 2048 characters, an http(s) URL without credentials, query
or fragment, stored without its trailing slashes. `GET` and
`PATCH /api/settings/sign-in` do the same for `sessionHours`
(`packages/protocol/src/sign-in-settings.ts`, 1 to 8760 hours from the app):
a change applies to the next login. Both require an admin; each change
records one `settings.update` audit event naming the settings, never their
values. Readers take the values from Postgres at each use: the gateway-only
switch and the direct addresses come with `readModelAccessRouting`, the login
lifetime with each login (`openLoginSession`). A value saved in the app or
imported decides; without one, the default applies once the area is marked
as imported, and the environment's value until then (a first import that
failed leaves the server running as before the move).

**What is relayed.** Direct providers receive the body unchanged unless a
model is mapped, and the headers as an open list
(vendors add `anthropic-*` headers and `anthropic-beta` values with each
release) minus hop-by-hop headers, `Authorization`, `x-api-key`, cookies,
`Origin`, `Referer` and the forwarding headers; `Accept-Encoding: identity`
is asked so the gateway can read the usage. The key goes in the vendor's own
header: `x-api-key` for Anthropic, `Authorization: Bearer` for OpenAI. The
answer comes back with its status, its body unchanged and its headers
(`retry-after`, `x-should-retry`, `anthropic-ratelimit-*`, `request-id`…),
minus hop-by-hop headers and `Set-Cookie`, with `Cache-Control: no-store`.
Vertex and Azure receive provider-native requests with server credentials.
Bedrock receives SigV4-signed inference or count requests. Its event-stream
frames and errors are adapted to the Anthropic API. HTTP redirects are
refused while a residency policy is in effect.

**Streaming and limits.** Direct requests without a model map stream
upstream with back-pressure. Request conversion buffers bounded JSON.
Response events stream with back-pressure as they arrive, including
`ping` events. A request body
over `MAX_MODEL_GATEWAY_REQUEST_BYTES` (32 MiB) or slower than 60 s is
refused; a response is cut after 64 MiB, 10 minutes without its headers, 10
minutes without a byte, or an hour in all. At most 32 requests per session
are in flight on one server instance.

**Cancellation.** When the agent's connection closes (the CLI cancelled, the
sandbox stopped), the vendor request is aborted at once. When its token
stops holding (the session stops or ends, the sandbox ends or moves to
another generation), a request in flight is stopped: the gateway checks
again on the bus's `sandbox.ended`, `sandbox.commands` and `session.changed`
signals and every 15 s. A response stopped after its headers ends with a
broken stream, never a clean end the CLI could take for a complete answer.

**Errors of the gateway** take the shape of the API's own errors, so the CLI
shows them as it would the vendor's: `{ "type": "error", "error": { "type":
"authentication_error", "message": "…" }, "code": "unauthorized" }` on the
Anthropic routes (`ModelGatewayAnthropicErrorSchema`), `{ "error": {
"message": "…", "type": "invalid_request_error", "code": "unauthorized",
"param": null } }` on the OpenAI route (`ModelGatewayOpenAiErrorSchema`).
Codes (`MODEL_GATEWAY_ERROR_CODES`): `unauthorized` 401 (every token
refusal, one code for all), `not_found` 404, `payload_too_large` 413,
`request_timeout` 408, `too_many_requests` 429 (with `retry-after: 1`),
`key_not_configured` 409 (the selected provider lacks credentials),
`residency_denied` 403, `invalid_request` 400 (unsupported request body for
a configured upstream), `upstream_unavailable` 502, `upstream_timeout` 504
and `internal` 500. No message quotes a value.

**Usage.** Each relayed request is a row of `usage_model_requests`: the
user, the session (kept after the session is deleted), the API and
operation (`messages`, `count_tokens`, `responses`, `chat_completions`), the model the vendor
answered with, its status, the outcome (`completed`, `cancelled`, `failed`)
and the tokens the vendor reported, read from the response as it passes:
Anthropic's `message_start` and last `message_delta` events (or the body
when it does not stream), OpenAI's `response.completed` (or `incomplete`,
`failed`) event (or the body). Counts are the vendor's own: Anthropic's
`input_tokens` excludes the cached tokens (`cache_read_input_tokens`,
`cache_creation_input_tokens`), OpenAI's includes them (`cached_tokens` in
`cache_read_input_tokens`) and its `output_tokens` include the reasoning
tokens. A count the vendor did not report is null, and token counting uses
none. Rows older than the organization's usage period, or the installation's
default when it sets none (`data.usageRetentionDays`, 400), are deleted by
the retention job. A log line per request says the same, without a header,
a body or a value.

**What a compromised sandbox can still do** with its token: send model
requests billed to its owner's key, from its own address, while its session
is live (bounded by the limits above, not by a budget yet). It cannot read
the key, use the token from another container or after its session ends,
or reach another route.

## Agent accounts

An agent account belongs to a user or the organization. Both can add several
accounts for the same agent. Each user can set one default per agent and
model provider, including an account shared with them or available through the
organization. If that preference is unavailable, the newest usable personal account
is preselected when one exists. Migration preserves account IDs, sealed keys,
sign-in volumes and existing default choices, including an unset default.
Rolling back to the personal account schema requires personal owners and at
most one active CLI account per owner and agent. Rollback removes account
grants, saved selections and per-account turn usage.

The agent credentials of the server's environment (`CLAUDE_CODE_OAUTH_TOKEN`,
`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`) are imported once, at start, as
organization accounts with fixed ids, sealed and open to every member; a row
of `installation_settings_imports` (`agents.credentials`) records it and the
variables are ignored from then on. An imported account is what a session
without an account uses, whatever the sandbox sharing switch says: the API key
before the subscription token, after the member's own default. A user's
summary keeps reporting it as `source: environment` with no default account.
The import needs `ORCH_ENVIRONMENT_KEY` and an organization; until then the
variables are served as before.

Gemini CLI takes a pasted Google AI Studio key. OpenCode and Aider take
Anthropic and OpenAI keys and support one default for each model provider.
Their listed accounts include the key's provider.

| Agent         | Paste a key or token                                                        | Sign in with the CLI        |
| ------------- | --------------------------------------------------------------------------- | --------------------------- |
| `claude-code` | Anthropic API key through the gateway, or a token from `claude setup-token` | `claude auth login`         |
| `codex`       | OpenAI API key through the gateway                                          | `codex login --device-auth` |
| `gemini-cli`  | Google AI Studio API key delivered to the sandbox                           |                             |
| `opencode`    | Anthropic or OpenAI API key through the gateway                             |                             |
| `aider`       | Anthropic or OpenAI API key through the gateway                             |                             |

An account response carries `id`, agent, kind (`api_key`, `oauth_token` or
`cli_login`), label, status and timestamps. `isDefault` is relative to the
caller. Management responses include an optional sign-in email for CLI
accounts and retain the masked hint field for pasted secrets. The settings
list shows the email for CLI accounts and the existing masked hint for pasted secrets.
The session picker omits identities and hints and gives each result a
`source` of `personal`, `shared` or `organization`.

The personal routes keep `GET` and `POST /api/agent-accounts`,
`PUT /api/agent-accounts/default`, `DELETE /api/agent-accounts/:id`, and the
sign-in routes below. Add accepts `{ agent, secret, label?, makeDefault? }`.
Default accepts `{ agent, accountId }`; null clears the preference. The first
ready personal account becomes the default if the user has no preference.
When an account is removed, each member who chose it as their default gets
their newest ready personal account for that agent, if they have one.

Organization routes are relative to `/api/organizations/:id/agent-accounts`.

| Method and suffix                                    | Operation                                                                 |
| ---------------------------------------------------- | ------------------------------------------------------------------------- |
| `GET /options`                                       | Lists accounts the caller can use in this organization                    |
| `GET /`, `POST /`                                    | Lists or adds organization accounts, for owners and admins                |
| `POST /logins`                                       | Starts a CLI sign-in for an organization account, for owners and admins   |
| `PUT /default`                                       | Sets the caller's default with `{ agent, accountId }`                     |
| `GET /policy`, `PUT /policy`                         | Reads or updates `{ allowSandboxSharing }`; writes require owner or admin |
| `PATCH /:accountId`                                  | Sets `{ label }` on a managed account                                     |
| `DELETE /:accountId`                                 | Removes a managed account                                                 |
| `GET /:accountId/sharing`, `PUT /:accountId/sharing` | Reads or replaces `{ everyone, memberIds }`                               |
| `GET /:accountId/usage`                              | Lists usage totals grouped by member for a managed account                |

Account-specific routes act on the caller's personal accounts unless
`?owner=organization` is supplied by an owner or admin. Personal grants name
selected members and apply while both the owner and recipient have active
organization memberships.
Organization accounts also support `everyone`
for all members. Only the owner (or organization owners and admins for
organization accounts) can manage access. The API never replies with an
unmasked key, token or CLI credential.

Each user can store up to 50 personal agent accounts. The organization can
store up to 200 organization accounts. Each limit counts all account kinds,
including accounts awaiting cleanup. Adding a key, token or new CLI account
at capacity returns 409 `limit_reached` with the applicable limit.

**Session selection.** Session creation, orchestrator startup and manual
review requests accept optional `accountId`. Automation definitions can set
`agent.accountId`. Omit the selection to resolve the session owner's default
at launch. The resolved ID is stored with the session, and appears as
`accountId` on its summary. The selected ID stays in place if its account is
removed, so the session cannot silently fall back to another credential.
Handoff saves a recipient-owned account for the selected agent and model
provider. A change to the CLI credential mount recreates compute on the
existing workspace before the agent starts with the recipient's account.

`PUT /api/sessions/:id/agent-account { accountId }` switches an idle,
gateway-backed session to another API key for the same agent. Null resolves
the current default. Session detail includes `modelGatewayApi`, the chosen
gateway API or null, so clients can offer matching keys even on the default
model. A session must finish its queued turns before switching.
A CLI sign-in uses a volume selected when provisioning the sandbox, so a change
of login requires a new sandbox. `GET /api/drivers` accepts optional
`organizationId` and `accountId` to return the selected account's model
catalog. The project-scoped `GET /api/projects/:id/drivers?accountId=…` also applies project policies. Catalogs learned with an account are keyed by its ID. The session summary includes `accountSelectionSeq` so clients can ignore model reports from before the last switch.

**Credentials and usage.** Pasted keys and tokens are encrypted using
`ORCH_ENVIRONMENT_KEY` with the account ID as authenticated data. Gateway API
keys stay on the server. Each gateway request resolves the selected key and records
the session user and account ID with vendor-reported usage. Runner-reported
turn usage also carries both IDs. Account owners can see usage totals by
member. Account mutations and sessions started with a shared or organization
account write audit entries.

**Sandbox credential policy and revocation.** `allowSandboxSharing` defaults to
false. When enabled it permits personal grants and access to organization accounts
for sandbox-delivered credentials, including Gemini API keys. A session operator has root in the sandbox and can
copy a credential delivered there. Consumer subscription terms prohibit
sharing a personal subscription. Owners see this warning before enabling
access from the share dialog. Turning the policy off blocks existing
sandbox credential grants too.

Revoking access or removing an account refuses future delivery and new
gateway requests. The server records each sandbox that received or mounted
a credential. Its reconciliation pass queues a durable
`session.detach` with reason `agent_account_revoked`, then stops and removes
the compute unit through the sandbox provider. The runner closes the agent
without running project cleanup scripts. If the runner cannot answer, the
stop job removes the compute unit after the detach deadline. A request
already in flight may finish, and revocation cannot recall copies made by
a sandbox operator. An idle sandbox rechecks access before mounting a sign-in
credential when it wakes. Removing a CLI account also cancels its sign-in and
retires the credential volume once released.

### Recovering a failed chat turn

`GET /api/sessions/:id/agent-recovery/:turnId` returns the selected account's
label, whether it has reconnected since the failure, and the sign-in action
available to the viewer. Personal sign-in belongs to the account owner.
An organization account uses the existing organization management permission.

`POST /api/sessions/:id/agent-recovery/:turnId` accepts a retry from a session
writer once the account is connected. The server finds the failed turn in the
event history and reads the text, original author and attachment references
from the server's original prompt command. The new prompt is attributed to the
caller. Requests for the same failed turn return the same command receipt.
The prompt command and its audit entry commit together.

### Signing in with the CLI

The unmodified CLI runs its own login, through the vendor's real sign-in
page, in a short-lived sandbox; the server relays the page's address (and
Codex's one-time code) to the user, and the code the user pastes back to the
CLI. The CLI writes its credentials to the account's volume. Credential files
stay inside the sandbox during sign-in, sessions and model refreshes.

1. `POST /api/agent-accounts/logins { agent, label?, accountId? }` starts
   sign-in. Omit `accountId` to add an account. Supply an owned account ID
   to sign in again on its credential volume and replace any active login.
   The equivalent organization route manages organization accounts. New
   requests return `409 limit_reached` once an owner has two unfinished accounts
   for that agent, including any awaiting credential volume cleanup.
   Each admitted request inserts an `agent_logins` row (`starting`, expiring
   after 15 minutes, `AGENT_LOGIN_TTL_MS`). The server creates a container
   `orch-sbx-<sign-in id>` of the agents image with a random token
   (`ORCH_RUNNER_TOKEN`, only its SHA-256 stored on the row),
   `ORCH_SANDBOX_ID=<sign-in id>`, `ORCH_AGENT_LOGIN=<agent>` and
   `ORCH_AGENT_HOME=/agent-home`, and the account's credential volume
   `orch-home-<account id>` mounted at `/agent-home` (created at first use,
   labelled `orch.role=agent-home`, `orch.agent-account.id`). The token is committed before the
   container starts, since its runner may ask at once. Admissions are
   serialized (a transaction lock): at most 8 sign-ins run on the server, a
   sign-in being replaced aside.
2. The runner sees `ORCH_AGENT_LOGIN` and runs in sign-in mode: no session,
   no WebSocket. It starts `claude auth login` (under a pseudo-terminal,
   `script`, with `CLAUDE_CONFIG_DIR=/agent-home`) or
   `codex login --device-auth` (`CODEX_HOME=/agent-home`, file credential
   store), in its own process group, with no secret in its environment.
3. It reads what the CLI prints, in memory only, until it finds an address
   on the vendor's own site (`isAgentLoginUrl`: HTTPS on `claude.ai`,
   `claude.com`, `anthropic.com` or `openai.com`, `chatgpt.com`, and their
   subdomains; for Codex, the one-time code printed after it), within 60 s,
   and reports only that:

   ```
   POST /api/runner/agent-logins/:id/prompt     { "url": "https://…", "userCode": null }   → 204
   ```

   The server checks the site again and stores it (`waiting`). Nothing else
   the CLI prints is sent, logged or stored.

4. Claude: the user opens the page, signs in, and pastes the code it shows:
   `POST /api/agent-accounts/logins/:id/code { code }` (`verifying`). The
   server stores it sealed (`agent-login\0<id>` as authenticated data). The
   runner asks every second:

   ```
   POST /api/runner/agent-logins/:id/code       {}   → { "state": "waiting" | "code" | "closed", "code"? }
   ```

   The code is handed out once, then erased from the row; the runner writes
   it to the CLI's input. Codex needs no code: the user enters the one-time
   code on OpenAI's page and approves; the runner keeps asking, to learn of
   a cancellation.

5. After a successful login, the runner looks up the sign-in email and model catalog on the
   same account volume. Claude Code reports it via `claude auth status`;
   Codex reports it via the app-server's `account/read` with token refresh
   disabled. Codex lists models with `model/list`. Claude Code's ACP adapter
   returns its model options when the runner opens an empty ACP session
   without sending a prompt. The runner sends only a validated email and
   model entries when available. It discards the rest of the output and any
   lookup errors.

   ```
   POST /api/runner/agent-logins/:id/result     { "outcome": "succeeded", "email"?: "user@example.com", "models"?: AgentModel[], "modelsIncomplete"?: true } | { "outcome": "failed", "failure": "…" }   → 204
   ```

   Exit 0 is success: the account is signed in (`signed_in`,
   `lastSignInAt`). The accounts list includes the optional email for a
   connected CLI account. A successful sign-in with no email, including one
   from an older runner, clears any prior identity on that account. The
   email is omitted from session account choices and from API key accounts.
   The server replaces the account catalog and records its fetch time. With
   `modelsIncomplete`, the runner could not ask for the models outside the
   CLI's picker: the server keeps the `featured: false` models the account
   already had. A
   successful reconnect without models clears the old catalog so it cannot
   describe a previous login.
   The same runner endpoints carry a catalog-only probe when
   `ORCH_AGENT_LOGIN` starts with `probe:` and `ORCH_AGENT_CATALOG_PROBE`
   specifies the account kind. Older runners refuse the prefixed mode.
   Its `code` request checks admission
   and answers `{ "state": "probe", "token": null }` for a native sign-in or
   carries the pasted Claude token for an OAuth account. The token response
   goes only to that probe's authenticated runner. A CLI probe holds an
   exclusive writable mount of the account home until cleanup, allowing the
   agent to persist token rotation. A competing session start waits for
   cleanup. In this mode the runner submits models or a bounded failure
   result and exits.
   The probe leaves the account's sign-in identity and default selection intact.
   A personal account becomes the user's default when there is no preference
   for its agent.
   Failures (`AGENT_LOGIN_FAILURE_CODES`): `cli_unavailable`,
   `no_login_url`, `code_rejected` (the CLI failed, or did not end within
   60 s, after it got the code), `cli_failed`, `sandbox_failed`, `code_lost` (the
   runner asked for the code again after it went out: the answer was lost,
   and the code is handed out once only).

6. The server's background pass (every 2 seconds) expires
   sign-ins past their deadline, fails those whose container stopped or
   which remained `starting` for `ORCH_RUNNER_CONNECT_TIMEOUT_SECONDS`
   (`runner_timeout`),
   removes the container and its data volume of every sign-in that ended
   (never the credential volume), and provisions sign-ins a crash left
   without a container.

The three runner routes take only the token provisioned for that sign-in,
from its container's address (the direct socket peer), while it runs;
`unauthorized` 401 otherwise, `login_closed` 410 once it ended (the runner
stops the CLI and exits), `internal` 500 (`RunnerAgentLoginError`). A
runner with a valid token and address but an incompatible epoch ends the
sign-in with `image_incompatible` and receives the closed response. They
ignore login cookies and answer `Cache-Control: no-store`. Cancelling
(`POST …/cancel`) ends it at once; the runner learns it at its next request,
and the container is removed. `GET /api/agent-accounts/logins/:id` never
carries the pasted code.

A session using a completed CLI sign-in mounts that account's credential
volume at `/agent-home`. The runner points the CLI at the configured home
and the credential route returns an empty credential response. A shared
account's volume is mounted read-only. The runner copies the credential file
to a temporary writable home, so an agent's login refresh and local settings
cannot change the shared volume. Credentials that need refreshing can be
renewed by signing in again on the account. Docker uses a named volume. Kubernetes uses an account-specific `ReadWriteMany` claim
so concurrent sandboxes can run on different nodes. The configured
`ORCH_KUBERNETES_STORAGE_CLASS` (or the cluster default) must provision
`ReadWriteMany` claims for CLI sign-in accounts.

## Branches, pushes and pull requests

A worker session works on its own branch, `<branchPrefix>/<slug>/root`
(`workerBranchName`), pushes it from the sandbox with a git credential, and
gets one pull request, which the server opens.

1. **Branch.** `session.attach` carries `branch` and `baseBranch`. Once the
   workspace is ready, a runner with `git.branches` creates the branch from
   the base, checks it out and writes `branch.created`.
2. **Push.** The agent commits and pushes with git. The runner notices that
   the branch moved on the remote and writes `branch.pushed`. Suggested
   detection: after each `execute` tool result and at the end of each turn,
   compare `refs/remotes/origin/<branch>` with the commit it last reported
   (kept in `state.json`), and list the commits in between. For a forced
   push, pair the commits it removed with the ones it added by the id of
   their diff (`git patch-id --verbatim`, never a whitespace-stripping
   comparison), and name each pair in `replaces`.
3. **Pull request, asked by the agent.** The agent uses a tool of the
   runner; the runner writes `pull_request.requested`. The server handles
   each request once (by session and `requestId`): it opens a pull request
   from the session's branch to the project's default branch, or finds that
   the branch already has an open one, stores it, and stores a
   `session.link_pull_request` command (origin `agent`, or `detected` when it
   existed) or a `session.fail_pull_request` command. The runner writes
   `pull_request.linked` or `pull_request.failed` and gives the tool its
   answer. The tool waits 60 s (`PULL_REQUEST_REQUEST_TIMEOUT_MS`); a later
   answer is still written.
4. **Pull request, asked by the user.** `POST /api/sessions/:id/pull-request`
   (below). The server opens it during the request, then stores a
   `session.link_pull_request` command (origin `user`) so the timeline shows
   it.
5. **Pull request, found.** When the server finds on the git host an open
   pull request for the session's branch that it did not open, it links it
   and stores the same command with origin `detected`.

### Who writes the events

Every event of this flow is written, and numbered, by the runner:

| Event                    | Written when                                                        |
| ------------------------ | ------------------------------------------------------------------- |
| `branch.created`         | the runner checked out the session's branch                         |
| `branch.pushed`          | the runner saw the branch move on the remote                        |
| `pull_request.requested` | the agent asked through the runner's tool                           |
| `pull_request.linked`    | the runner applied a `session.link_pull_request` command            |
| `pull_request.failed`    | the runner applied a `session.fail_pull_request` command            |
| `user.message` (source)  | the runner accepted a `session.prompt` command that has a `source`  |
| `review.submitted`       | the agent of a reviewer session submitted through the runner's tool |

The server could not write them itself: it appends to a log only while no
runner owns the session (ARCHITECTURE.md, "Event log and resend protocol"),
and all of this happens while one does. So its part travels as a command,
which is stored, resent until acked and applied once, and the event appears
when the runner has it.

Two consequences:

- **The rows are the truth, the events are the record.** The server keeps
  the pull request of a session, its state and the review runs in its own
  rows, from what the git host says. It never derives them from
  `branch.pushed` or `pull_request.linked`, which a sandbox writes: those are
  what the timeline and the Activity section show (a `branch.pushed` may at
  most make the server read the git host sooner). The two events it does act
  on are requests, and it checks them against its own state:
  `pull_request.requested` only ever opens a pull request for the session's
  own branch, and `review.submitted` only completes a run whose reviewer
  session is the one that wrote it.
- **Nothing after the end.** A pull request opened or found for a session
  that ended, or whose runner did not announce `pull_requests`, is linked in
  the server's rows and shown in `SessionSummary.pullRequest`; the log gets
  no event.

### Opening a pull request

`POST /api/sessions/:id/pull-request` with `OpenPullRequestRequest`:
`title` (trimmed, 1 to 256 characters), `body` (default empty, at most
65,536) and `draft` (default false). The head is always the session's
branch and the base the project's default branch: the body cannot name
another. 201 with the `PullRequestDetail` when opened, 200 when the branch
already had an open pull request, which is then linked. It also works for a
session that ended, as long as its branch is on the git host.

The answer is what the git host said about the pull request when it was
opened or found: its `commits` are empty, `checks.state` is `none` and
`reviews` has no item, until the pull request sync reads them (`GET
/api/sessions/:id/pull-request` and the `pull-request` frame, not built
yet). The `session.link_pull_request` command is stored when the link is
new: asking again for the same pull request writes no second
`pull_request.linked`.

An agent's `pull_request.requested` is handled only for a live session
whose runner announced `pull_requests`, and at most 10 of a session are
sent to the git host in any 10 minutes: the next ones get
`session.fail_pull_request` with `rate_limited` and, in the message, the
time to ask again, which is when a place is free. A request that the server
retries counts once. A sandbox writes these events, and each one makes the
server ask the git host.

Errors are `PullRequestApiError` bodies (the API error plus `code`); the
same codes are the `code` of `session.fail_pull_request` and
`pull_request.failed`:

| Code                     | HTTP | Meaning                                                                  |
| ------------------------ | ---- | ------------------------------------------------------------------------ |
| `not_configured`         | 501  | no source control connection serves the repository                       |
| `no_branch`              | 409  | the session has no branch, or the branch is not on the git host yet      |
| `repository_unavailable` | 422  | the server's identity on the git host cannot see the repository          |
| `forbidden`              | 403  | the session may not open one (only a worker does), or the host refuses   |
| `rejected`               | 422  | the git host refused it (no commit between base and head); see `message` |
| `rate_limited`           | 429  | the git host's rate limit                                                |
| `host_unavailable`       | 502  | the git host failed or did not answer                                    |
| `internal`               | 500  | anything else                                                            |

The command's `session.link_pull_request` carries the pull request's `url`
(optional: an older server does not send it, an older runner ignores it);
`orch-pr` and `gh pr create` print it.

### The agent edits its pull request

`PATCH /api/runner/sessions/:sessionId/pull-request` (runner token,
`RunnerPullRequestEdit`, `packages/protocol/src/pull-request-edit.ts`):
`title`, `body` and `draft` (at least one), and optionally what the command
named: `number`, `url` and `repository` (`--repo` / `-R`). Only the session's
own pull request changes (the one it opened or that is linked to it):
another `number`, a `url` that is not its page, or a `repository` that is not
the session's (the same number in another repository) is refused
(`not_own`), on the server whatever the wrapper did. An edit counts against the session's budget of git host calls,
the one opening a pull request uses (10 in any 10 minutes): past it,
`rate_limited` with the time to try again, before any call to the host. The rules are those of
opening one: a worker session of a project, through a connection on the
repository's host with its write access, not when the review policy refuses
the session's pull requests (`forbidden`). GitHub changes the title and
description with REST and the draft state with GraphQL (not on GitHub
Enterprise Server: a draft change there is refused before anything is
written); when the draft change fails after the text was written, the
answer says so (`partial`, "The title and description were changed, but
not the draft state"; the CLI prints "The pull request was changed in
part"; the audit event is a failure with `partial: true`); GitLab with
`PUT /projects/:id/merge_requests/:iid`, the draft state being the title's
`Draft:` prefix. The answer is `RunnerPullRequestEditOutcome`: `edited`
with the number, URL, title and draft state, or `refused` with `code`
(`no_pull_request`, `not_own`, `forbidden`, `closed`, `unsupported`,
`rate_limited`, `partial`, `host_error`) and `message`. Every attempt is audited
(`pull_request.edit`), and the stored copy is refreshed from the host.
Labels, reviewers, assignees, the base branch, closing and merging are not
editable this way.

### Provider CLIs in the sandbox

`gh` and `glab` run through the runner's wrapper with a temporary read
credential for one repository, asked for each command (`git-credential`
tool request with `cli`). The repository is the one `--repo` / `-R` names
when it is one of the session's checkouts; else the checkout that holds
the current directory; else the session's only checkout; otherwise the
command fails and lists the checkouts (several repositories are cloned side
by side under the workspace root, each with its `orch.repositoryId`). A
repository that is not the session's is refused without asking: the session
has no credential for it, and the message says to read a public one without
a credential (`curl` on the provider's API, egress rules permitting) or to
link its URL. When the server refuses the credential, the runner answers
the wrapper `refused <code> [<reason>]` on standard error (the code only,
never the server's text), and the wrapper says which: no connection, not
granted, the GitHub App not installed, unreachable, rate limited.

The sandbox never holds a write token. `gh pr create` and `glab mr create`
send the request `orch-pr` sends (title, description, draft); `gh pr edit`,
`gh pr ready` and `glab mr update` send the edit above. Options the app's
flow cannot honour (`--base`, `--head`, `--label`, `--reviewer`, `--repo`,
`--fill`, …) are refused by name. `gh pr merge` and `glab mr merge` point to
`orch-merge`; other write subcommands (`issue comment`, `pr close`, …) and
`api` calls other than `GET` are refused with one sentence.

## Pull request

`PullRequestDetail` (`packages/protocol/src/pull-requests.ts`) is what the
Info panel shows of a session's pull request: `GET
/api/sessions/:id/pull-request` and the `pull-request` frame of the session
stream. It is a copy of what the git host says, kept by the server and
refreshed by it (`syncedAt`); the browser never talks to the git host, and
the DTO carries links, names and counts, never a credential.

```json
{
  "host": "github",
  "repository": { "owner": "example", "name": "cctf-2" },
  "number": 95,
  "url": "https://github.com/example/cctf-2/pull/95",
  "title": "feat(osint_multi_speed-trap_qr): add Speed Trap motion-blur challenge",
  "state": "open",
  "draft": false,
  "author": "cctf-maintainer",
  "head": { "ref": "orch/speed-trap/root", "sha": "065ae1e0b01f91b314f59955a4e4d4e80d8edf22" },
  "base": { "ref": "main", "sha": "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d" },
  "changedFiles": 50,
  "additions": 862,
  "deletions": 0,
  "commitCount": 3,
  "commits": [
    {
      "sha": "065ae1e0b01f91b314f59955a4e4d4e80d8edf22",
      "subject": "fix(osint_multi_speed-trap_qr): limit the speed flag to 3 attempts",
      "authoredAt": "2026-12-10T20:13:00.000Z",
      "authorName": "cctf-maintainer",
      "url": "https://github.com/example/cctf-2/commit/065ae1e0b01f91b314f59955a4e4d4e80d8edf22"
    }
  ],
  "checks": {
    "state": "pending",
    "items": [
      { "name": "build", "state": "passing", "url": "https://github.com/example/cctf-2/runs/1" },
      { "name": "ci/legacy", "state": "pending", "url": null }
    ]
  },
  "reviews": {
    "state": "required",
    "items": [
      {
        "id": "4242",
        "source": "host",
        "author": "octocat",
        "state": "commented",
        "summary": "Looks promising.",
        "commitSha": "065ae1e0b01f91b314f59955a4e4d4e80d8edf22",
        "submittedAt": "2026-12-10T20:30:00.000Z",
        "url": "https://github.com/example/cctf-2/pull/95#pullrequestreview-4242"
      }
    ]
  },
  "mergeability": { "state": "unknown", "hostState": "unknown" },
  "autoFixInProgress": false,
  "createdAt": "2026-12-10T19:00:00.000Z",
  "updatedAt": "2026-12-10T21:00:00.000Z",
  "closedAt": null,
  "mergedAt": null,
  "syncedAt": "2026-12-10T21:00:02.000Z"
}
```

`host` is the provider of the connection that serves the repository,
`github` or `gitlab` (a merge request, see "Source control", "Merge requests
on GitLab"); on GitLab `repository.owner` is the namespace path and may hold
`/` (`group/subgroup`).

Every value is explicit: `null` means the git host did not report it.
Links are `https` only (`HttpsUrlSchema`); the server sends `null` for any
other URL, since the web app puts them in `href` attributes. The page of
the pull request itself (`url`) has one schema wherever it appears,
`PullRequestUrlSchema` (`https`, at most 500 characters): in this DTO, in
`SessionSummary.pullRequest` and in a notification, so a value copied from
one to another is always valid. At most 250
commits (oldest first), 200 checks and 100 reviews are listed.

`GET /api/projects/:id/pull-requests/lookup?url=…` accepts up to ten
GitHub pull request or GitLab merge request links in repeated `url`
parameters. It requires `project.read` and returns an array in the same
order. Each `PullRequestPreview` contains the title, state, head and base
branches, author, optional check and review states, and update time.
A missing, unavailable, or non-project PR returns `null` in its slot.

The server checks each link against the readable project's repository
before any provider call. It first uses a pull request tracked in that
project. For an untracked PR, it reads through the project's currently
granted connection. Concurrent copies of the same lookup share the
provider read and its result is cached for 30 seconds. When the provider
reports a rate limit, uncached reads of that host return null until its
retry time. The chat preserves the original link for
navigation, including any query or fragment.

How the server fills it from the provider of the connection that serves the
repository (`GitHostProvider`, see
[github.md](github.md); GitLab's answers first go through the mapping of
"Merge requests on GitLab"):

| Field               | From                                                                                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `state`, `draft`    | `pullRequestStateOf({ state, draft })`: an open draft is `draft`, else the host's `open`, `closed` or `merged`; `draft` is the flag      |
| `commits`           | `listPullRequestCommits`: `sha`, `commitSubject(message)`, `authoredAt`, `authorName`, `url`                                             |
| `checks.items`      | check runs (`name`, `checkRunState(status, conclusion)`, `url`) and commit statuses (`context`, `commitStatusState(state)`, `targetUrl`) |
| `checks.state`      | `combineCheckStates` over every check of the head commit, also beyond the listed ones                                                    |
| `reviews.items`     | the host's reviews (body cut to 2,000 characters), and each completed review run as a `built_in` review (below)                          |
| `reviews.state`     | `reviewStateOf(items, { headCommit, required })`                                                                                         |
| `mergeability`      | `state`: `mergeabilityOf({ mergeable, state })`; `hostState`: the host's merge state, which is the reason                                |
| `autoFixInProgress` | an automatic fix runs, see "Session automation"                                                                                          |

- **A check** is `pending` (queued or running), `passing` (`success`),
  `skipped` (`skipped`, `neutral`) or `failing` (anything else once
  completed: `failure`, `cancelled`, `timed_out`, `action_required`, `stale`,
  and a result the server does not know, which is never a success). The
  combined state is `none` without checks, `failing` when one failed, else
  `pending` when one runs, else `passing`. The git host client does not say
  which checks the repository requires, so every check counts.
- **A review** is `approved`, `changes_requested`, `commented`, `dismissed`
  or `pending`. The state of the pull request comes from the latest decision
  of each reviewer (`decidingReviews`): `changes_requested` when one asks for
  changes, else `approved` when one approves, else `required`, or `none` when
  the project needs no review. `commented` and `pending` reviews change
  nothing, and a `dismissed` one withdraws its author's decision. A completed
  review run is a review whose `id` is the run's id, `author` the label of
  its agent's model, `state` its verdict and `commitSha` the commit it
  reviewed; it counts only while that commit is the head, since the code
  changed after it. Until project settings say whether a review is needed (a
  later protocol change), the server uses `required: true`.
- **Mergeability** is `unknown`, `mergeable` or `conflicting`, with the
  host's state as its reason (`clean`, `unstable`, `blocked`, `behind`,
  `conflicting`, `draft`, `unknown`).

**Board.** `toSessionPullRequest(detail)` reduces the DTO to
`SessionSummary.pullRequest`: `number`, `url`, and the five inputs of
`deriveBoardPlacement` (`state`, `checks.state`, `reviews.state`,
`mergeability.state`, `autoFixInProgress`). The server stores both from the
same reading of the git host, so the card and the panel always agree.

**Merge row.** `mergeReadiness(pullRequest, hostState)` gives the last row of
the pull request card, the first that applies for an open pull request, in
the board's order:

| When                                    | State      | Reason              | Label, explanation                                                                       |
| --------------------------------------- | ---------- | ------------------- | ---------------------------------------------------------------------------------------- |
| a check failed                          | `blocked`  | `checks_failing`    | Not mergeable yet, "A check failed."                                                     |
| conflicts                               | `blocked`  | `conflicts`         | Not mergeable, "This branch has conflicts with its base branch."                         |
| checks running, or mergeability unknown | `checking` |                     | Checking merge readiness, "Waiting for the latest checks and review state."              |
| a review asked for changes              | `blocked`  | `changes_requested` | Not mergeable yet, "A review requested changes."                                         |
| a review is required                    | `blocked`  | `review_required`   | Not mergeable yet, "A required review must be completed before this PR can merge."       |
| the host says `behind`                  | `blocked`  | `behind`            | Not mergeable yet, "The branch must be updated with its base branch first."              |
| the host says `blocked`                 | `blocked`  | `host_rule`         | Not mergeable yet, "A rule of the repository blocks the merge."                          |
| otherwise                               | `ready`    |                     | Ready to merge, "All required checks pass and the review is approved." (or what applies) |

A merged, closed or draft pull request gives `merged`, `closed` or `draft`.

## Session automation

Four toggles on a session say what the server does by itself around its
pull request (`packages/protocol/src/automation.ts`): the "Session controls"
of the Info panel and the "Auto review" of the Review panel. They live in
`SessionSummary.automation` and change with `PATCH /api/sessions/:id`
(`{ "automation": { "archiveOnMerge": true } }`: the toggles named, at least
one; the others keep their value). `SESSION_AUTOMATION_INFO` has their
labels and tooltips.

| Toggle              | Label                             | New worker | What the server does when it is on                                                                                            |
| ------------------- | --------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `fixCiFailures`     | Automatically fix CI failures     | on         | when the checks of the open pull request fail on its head, or it conflicts with its base, sends the worker a prompt to fix it |
| `fixReviewComments` | Automatically fix review comments | on         | when a review asks for changes (a review run, or a review on the git host), sends the worker its comments                     |
| `archiveOnMerge`    | Archive on merge                  | off        | when the pull request is merged, archives the session, as `PATCH { "archived": true }` does                                   |
| `autoReview`        | Auto review                       | off        | starts a review when the pull request opens or becomes ready, and for each new head commit (see "Review")                     |

"New worker" is `DEFAULT_WORKER_AUTOMATION`, what a worker session starts
with once the server implements automation. In a response every toggle
defaults to off, so the answer of a server without automation parses
(`SESSION_AUTOMATION_OFF`), and servers of this version send every toggle
off. The toggles only matter for a worker session with a pull request.

Rules of the automatic prompts:

- One problem, one prompt: a `ci_failure` prompt per head commit whose
  checks failed, a `merge_conflict` prompt per time the pull request starts
  to conflict, and none while an automatic fix is already in progress.
- At most 3 in a row (`MAX_AUTO_FIX_ATTEMPTS`): `ci_failure` prompts are
  counted since the checks last passed, `merge_conflict` prompts since the
  pull request last merged cleanly. After the third the server stops, and
  the card stays on "Checks failed" or "Not mergeable".
- Only to a session that has not ended and whose runner announced
  `prompt.source`. Otherwise nothing is sent; the `ci_failed` notification
  still tells the user.

How the server applies `fixCiFailures`, `fixReviewComments` and
`archiveOnMerge`, at each reading of the git host (see
[github.md](github.md), "Pull request sync"). It reads the toggles from the
session row (`sessions.automation`), whoever stored them:

- **When.** The toggles are read at each reading, not only when something
  changes: a toggle switched on while the checks already fail, the pull
  request already conflicts, comments already wait or the pull request is
  already merged acts at the next reading. The server notices a session
  whose toggles changed within a few seconds and reads its pull request
  then, also one it no longer reads (closed or merged).
- **Failing checks.** The prompt is sent once every check of the head commit
  has ended and one failed, so it names them all: name, link, and what the
  check says of itself (its title and summary, or the status description).
  While a check still runs, nothing is sent.
- **Conflicts.** One prompt per head commit and conflict episode; an episode
  starts when the host reports a conflict after having reported none.
- **Review comments on the git host.** Every review comment of the pull
  request (a comment on a line of the diff, replies included) and the text
  of every submitted review that asks for changes, each once; a comment
  edited later is not sent again. They go in one prompt as far as they fit
  in its 20,000 characters; the rest follows in the next prompt, after the
  fix. The host does not say which threads are resolved.
- **One at a time.** While an automatic fix prompt is on its way or its turn
  runs, no other is sent.
- **On a current reading only.** When something asks for a new reading
  while the git host is being read (a push announced by a webhook, a toggle,
  the end of a fix), the reading in progress is stored and acted on by
  nothing: its head commit may no longer be the head, and a prompt cannot be
  taken back. The next reading, made at once, decides.
- **Runner capability.** Git host automation prompts and links generated
  by sync wait for a runner that announces the
  capability. Before a prompt has been reserved for delivery, a fresh sync
  can retire it if its trigger has changed. A reserved prompt follows the
  outbox's normal acknowledgement and replay behavior.
- **Archive on merge** needs no runner. It archives once: a session the user
  takes out of the archive stays out.
- **Never** for an archived session (it is not read at all) nor for a
  stopped one, the archive included.
- **Once.** Each action is recorded in Postgres, under a unique key, in the
  transaction that stores the prompt: a restart, a retried job or two server
  instances cannot send it twice.

### Prompt sources

What the server writes when it acts is a prompt: a `session.prompt` command
with a `source`, which the runner copies into `user.message`. The text is
what the agent reads; the source lets the timeline show a line such as "CI
failed on PR #95" (`promptSourceLabel`) and not a bubble of the user. No
source means the user typed the prompt.

| `kind`            | Fields                                                          | Sent                                                                     |
| ----------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `ci_failure`      | `pullRequestNumber`, `headCommit`, `attempt` (1 to 3), `checks` | by "Automatically fix CI failures"; `checks` names up to 20 failing ones |
| `merge_conflict`  | `pullRequestNumber`, `baseRef`, `attempt` (1 to 3)              | by the same toggle, when the pull request conflicts with its base        |
| `review_comments` | `pullRequestNumber`, `origin`, `reviewId`, `commentCount`       | the comments of a review that asked for changes (see "Review")           |
| `review_request`  | `reviewId`, `pullRequestNumber`, `headCommit`                   | to a reviewer session, to start a review run                             |
| `orchestrator`    | `sessionId` (the orchestrator session)                          | to a worker: its first prompt, and each `message_worker`                 |
| `worker_waiting`  | `sessionId` (the worker), `title`, `reason`, `notificationId`   | to an orchestrator session, when a worker it created waits               |
| `automation`      | `automationId`, `runId`, `name` (1 to 100 characters)           | the first prompt of the worker an automation run created                 |

`review_comments.origin` is `built_in` for a review run (`reviewId` names
it) or `host` for reviews written on the git host (`reviewId` is null). A
runner that announced `prompt.source` must know the first four kinds; a
later kind needs its own capability, since a runner cannot parse a command
whose source it does not know: the last two need `orchestrator.prompts`
(`ORCHESTRATOR_PROMPT_SOURCE_KINDS`). `promptSourceLabel` gives
"Orchestrator" for the first, the author's name before the message, and a
line such as "speed-trap needs your input" for the second. Neither is an
automatic fix, and neither is a row of the Activity section. `automation`
needs `automation.prompts` (`AUTOMATION_PROMPT_SOURCE_KINDS`); its line is
"Scheduled run: Nightly triage" (see "Automations"), and it is not an
automatic fix either.

**Automatic fix in progress.** `SessionPullRequest.autoFixInProgress` is true
from the `user.message` of a prompt whose source is `ci_failure`,
`merge_conflict` or `review_comments` until its turn completes, the prompt
is cancelled, or the session is detached or ends. `activeAutoFix(events)`
computes it from a log; the server projects it event by event. The board
then shows `fixing_ci`, `fixing_conflicts` or `fixing_review`. Queued
prompts carry their source too (`queuedPrompts`).

## Activity

The Activity section of the Info panel is derived, not stored:
`sessionActivityEntries(events, session)` (`packages/protocol/src/activity.ts`)
builds its rows from the session's events, which the web app already holds
for the chat, and from the session for the first row. The server offers the
same rows ready-made, for a client that has not loaded the history:
`GET /api/sessions/:id/activity?limit=` (1 to 50 rows, 50 by default)
answers the `ActivityEntry[]` that function gives for the session's stored
events. Each row has a `verb`
(the label), a `detail` (muted, clipped; may be null) and a time `at`.

| Row                                            | From                                                                          |
| ---------------------------------------------- | ----------------------------------------------------------------------------- |
| "Idle", "Working", "Needs your input"…         | the session's `activity`, at `lastActivityAt`; always first (`current: true`) |
| "Created workspace"                            | the first `workspace.ready`                                                   |
| "Created branch" + the branch                  | `branch.created`                                                              |
| "Committed" + the commit's subject             | each commit listed by a `branch.pushed`, at its author date                   |
| "Opened PR #95", "Linked PR #95"               | `pull_request.linked` (origin `agent` or `user`; `detected`)                  |
| "Fixing CI failures" + the checks              | `user.message` with a `ci_failure` source                                     |
| "Resolving conflicts" + the base branch        | `user.message` with a `merge_conflict` source                                 |
| "Addressing review" + "2 comments"             | `user.message` with a `review_comments` source                                |
| "Reviewing PR #94"                             | in a reviewer session, `user.message` with a `review_request` source          |
| "Approved", "Requested changes" + "2 comments" | in a reviewer session, `review.submitted`                                     |

Rows after the first are sorted newest first, at most 50 in all
(`MAX_ACTIVITY_ENTRIES`). A commit is listed once, by its id, and commits
are told apart by their id only: two that share a subject and an author date
are two rows, in one push or in several, forced or not. A commit of a forced
push gets no row of its own when the event says it rewrites a commit already
listed (`replaces`): that row stays and takes the commit's subject, so a
rebase does not list its commits again and a reworded commit shows its
message of now. A commit that replaces nothing, or a commit never listed,
gets its row. A commit's time is
the push's when it has no author date or one later than the push. What happens on the git host without an event of the session (a
merge, a review by a person) is not a row: the pull request card shows it.

## Review

A built-in review is done by a session with the `reviewer` role: it reads
the head commit of a worker's pull request and submits a verdict, a summary
and comments (`packages/protocol/src/reviews.ts`). One such pass is a
**review run**, a row the server owns:

```json
{
  "id": "5d1e6a1d-0000-4000-8000-000000000009",
  "sessionId": "0190…2e5f",
  "reviewerSessionId": "0190…2e60",
  "pullRequestNumber": 95,
  "pullRequestTitle": "feat(osint_multi_speed-trap_qr): add Speed Trap motion-blur challenge",
  "headCommit": "065ae1e0b01f91b314f59955a4e4d4e80d8edf22",
  "agent": { "driver": "codex", "model": null, "effort": null },
  "trigger": "auto",
  "status": "completed",
  "verdict": "changes_requested",
  "summary": "The challenge works; two things to fix before merging.",
  "comments": [
    {
      "path": "osint_multi_speed-trap_qr/README.2.md",
      "line": 14,
      "body": "The flag format line still says 5 attempts; the challenge allows 3.",
      "severity": "blocking"
    }
  ],
  "delivery": { "commandId": "0190…2e04", "deliveredAt": "2026-12-10T21:00:00.000Z" },
  "reason": null,
  "requestedAt": "2026-12-10T20:30:00.000Z",
  "startedAt": "2026-12-10T20:30:32.000Z",
  "endedAt": "2026-12-10T20:58:00.000Z",
  "archivedAt": null
}
```

`sessionId` is the worker session whose pull request is reviewed,
`reviewerSessionId` the reviewer session (null until it exists), `agent` the
driver, model and effort the review runs with (null: the driver's
defaults). `verdict`, `summary` and `comments` are set exactly when the run
is `completed`. `trigger` is `manual` ("Trigger review"), `rerun` ("Re-run
review") or `auto` ("Auto review"). `reviewRunLabel` gives the state of the
summary card: Queued, Reviewing, Approved, Changes requested, Cancelled,
Failed.

### Lifecycle

```
requested ──▶ running ──▶ completed
    │            ├──────▶ cancelled
    └────────────┴──────▶ failed
```

| Status      | Means                                                                                                    |
| ----------- | -------------------------------------------------------------------------------------------------------- |
| `requested` | the run exists; its reviewer session is being created, or has not started the review prompt yet          |
| `running`   | the reviewer session started the turn of the review prompt                                               |
| `completed` | the reviewer submitted its result                                                                        |
| `cancelled` | stopped on request, or replaced because the pull request got a new head commit, was closed or was merged |
| `failed`    | the reviewer's turn ended without a result, or the reviewer session could not start, crashed or failed   |

The last three are final (`canTransitionReviewRun`); `reason` then says why
a run was cancelled or failed.

1. **Request.** The user posts `POST /api/sessions/:id/reviews`, or the
   server acts for the session's "Auto review" toggle. `decideReviewRequest`
   decides (below). The server creates the run for the pull request's head
   commit, with the request's `agent` or the session's reviewer.
2. **Reviewer session.** The server creates a session with the role
   `reviewer` in the worker's project, on the same repository and without a
   branch (a reviewer only ever gets a `fetch` credential), and sets
   `reviewerSessionId`. It sends it a `session.prompt` whose source is
   `review_request` (`reviewId`, `pullRequestNumber`, `headCommit`). Only a
   runner that announced `reviews` gets one.
3. **Running.** The reviewer session's `turn.started` names that prompt: the
   run is `running`. Before the turn, the runner fetches `headCommit` and
   checks it out.
4. **Submission.** The agent submits through a tool of the runner, which
   writes `review.submitted` with the `reviewId` of the turn's prompt, once
   per turn.
5. **Completion.** The server completes a run with a `review.submitted`
   only when the event comes from the run's own reviewer session, names the
   run, and the run is `requested` or `running`. Anything else changes
   nothing. A reviewer turn that completes without a submission fails the
   run.
6. **Afterwards.** The run counts as a `built_in` review of its commit in
   the pull request's review state (see "Pull request"), a
   `review_completed` notification is created, and the comments go to the
   worker (below).

### Starting a review

`POST /api/sessions/:id/reviews` with `RequestReviewRequest`: `rerun`
(default false) and `agent` (default null: the session's reviewer). 201
with the `ReviewRun`, or 409 with a `ReviewApiError` (the API error plus
`code`). `decideReviewRequest` gives the first that applies:

| Case                                                                     | Outcome                           |
| ------------------------------------------------------------------------ | --------------------------------- |
| the session has no pull request                                          | `no_pull_request`                 |
| it is closed or merged                                                   | `pull_request_closed`             |
| it is a draft, and the automation asks                                   | `pull_request_draft`              |
| a run of the session is `requested` or `running`                         | `review_in_progress`              |
| the automation asks, and the head commit already had a run, even failed  | `already_reviewed`                |
| the user asks, the head commit has a completed run, and `rerun` is false | `already_reviewed`                |
| the user asks with `rerun`, and the head commit has a completed run      | a run, trigger `rerun`            |
| otherwise                                                                | a run, trigger `manual` or `auto` |

So the automation tries a head commit once (a review that keeps failing is
not started again and again), and the user can always ask again after a
cancelled or failed run. **Auto review**: with `automation.autoReview` on,
the server asks when the pull request is linked or marked ready and for
each new head commit; for a new head commit it first cancels a run still in
progress for the older one.

`GET /api/sessions/:id/reviews` and the `reviews` frame of the session
stream give `SessionReviews`: `reviewer`, the agent the next run uses when
the request names none, and `runs`, newest first, at most 50. For a worker
session these are the runs of its pull request, for a reviewer session the
runs it performs. `reviewer` is the driver, model and effort of the
project's reviewer agent (`settings.agents.reviewer`, see "Agents"); for a
session without project, the worker session's own driver with its default
model and effort. The reviewer session runs with the reviewer agent's
approval mode.

| Route                           | Effect                                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `POST /api/reviews/:id/cancel`  | cancels a run that is not final (the server cancels the reviewer's turn); 409 `already_finished`        |
| `POST /api/reviews/:id/deliver` | sends the run's comments to the worker now; 409 `not_completed`, `already_delivered`, `session_closed`  |
| `PATCH /api/reviews/:id`        | `{ "archived": true }` hides a final run ("Archive review"), `false` brings it back; 409 `not_finished` |

Every refusal is a 409 (`REVIEW_ERROR_HTTP_STATUS`) with one of
`REVIEW_ERROR_CODES`.

### Comments to the worker

A comment has a `path` (relative to the repository root, a workspace path),
a `line` (1-based, null for the whole file), a `body` (Markdown, at most
4,000 characters) and a `severity`: `blocking` (must be fixed before the
merge), `suggestion` (the author may decline) or `nit`. An approval has no
`blocking` comment; that is the only rule between verdict and comments, and
one that leaving comments out cannot break (redaction leaves out a comment
whose path holds a secret).

Comments reach the worker as a prompt: a `session.prompt` whose source is
`review_comments` (`origin: built_in`, the `reviewId`, `commentCount`). Its
text carries the summary and each comment with its file, line and severity,
within the prompt's 20,000 characters (it says how many comments it left
out when they do not fit). The run's `delivery` then names the prompt
("2 comments, sent to the agent").

- With "Automatically fix review comments" on, the server sends them as soon
  as a run completes with `changes_requested`.
- Otherwise, and for an approval that has comments, the user sends them
  with `POST /api/reviews/:id/deliver`.
- Reviews written on the git host are sent the same way by that toggle, with
  `origin: host` and no `reviewId`.

The review is not written to the git host: posting it there as a pull
request review needs a write operation the git host client does not have
yet.

## Notifications

A notification belongs to one user, the owner of the session it is about,
and is a row the server owns (`packages/protocol/src/notifications.ts`):

```json
{
  "id": "9e6b6a1d-0000-4000-8000-000000000001",
  "type": "review_completed",
  "title": "Review complete for PR #95",
  "description": "The reviewer requested 2 changes.",
  "context": "cctf-2 · OSINT multi : radar et plaque floutée (speed-trap)",
  "projectId": "7c1d…",
  "sessionId": "0190…2e5f",
  "pullRequest": { "number": 95, "url": "https://github.com/example/cctf-2/pull/95" },
  "readAt": null,
  "createdAt": "2026-12-10T20:58:01.000Z"
}
```

| Type               | Created when (once per)                                                                              | Title, description                                                                                  |
| ------------------ | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `needs_input`      | a session's activity becomes `needs_input` (each time it starts waiting)                             | "`<session name>` needs your input", "Your agent is waiting on you to continue."                    |
| `review_completed` | a review run completes (run)                                                                         | "Review complete for PR #94", "The reviewer approved this pull request." or "…requested 2 changes." |
| `ci_failed`        | the checks of a session's pull request fail (head commit)                                            | "CI failed on PR #90", "A check failed. The agent is fixing it." when a fix prompt was sent         |
| `pr_opened`        | a pull request is opened through the product (pull request; not when detected)                       | "PR #96 opened", "A worker opened a pull request against main."                                     |
| `action_blocked`   | the agent refused an action in Auto (`action.refused`; one per session while younger than 5 minutes) | "`<session name>`: action blocked", "In Auto, the agent refused 3 actions it judged dangerous."     |

- `action_blocked` is raised for the session's owner at a refusal when the
  session has none younger than 5 minutes (the server's clock), anchored on
  that refusal's seq, and delivered like the others (in the app, chat,
  push). A later refusal while it is younger delivers nothing new: it
  rewrites that notification's count (the refusals stored from its anchor,
  by seq) and marks it unread, and the stream sends the changed row. The
  one exception to texts that never change.
- A session has at most one unread `needs_input` notification: a
  permission request made while it is unread adds none (and no push). It
  stays unread while a request made since the one that raised it waits.
- The texts are written by the server when the notification is created
  (`notificationText`, `notificationContext`) and never change: a title of
  at most 200 characters, a description of 500, a context line of 300
  ("project · session title", null when there is none). They never quote a
  prompt or a tool output.
- **Link target** (`notificationTarget`): the pull request's page when the
  notification has one (the title then shows the "external" icon), else the
  session; nothing once the session was deleted (`sessionId` null).
- **Read state**: `readAt`, null while unread.
- `NOTIFICATION_TYPE_TONES` gives the icon's colour family: orange for
  needs input, green for review complete, pink for CI failed, blue for PR
  opened.

| Route                                   | Effect                                                                                                                      |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/notifications?limit=&before=` | `NotificationList`: a page, newest first (default 50, at most 100; `before` is the id of the last one of the previous page) |
| `POST /api/notifications/read`          | `{ "ids": [...] }` (1 to 100) or `{ "all": true }`, exactly one; answers `NotificationCounts`. Unknown ids are ignored      |
| `DELETE /api/notifications`             | 204: deletes every notification of the user ("Clear all")                                                                   |

`NotificationList` is `{ notifications, unreadCount, total, hasMore }`.
`unreadCount` is the bell's badge, `total` the count next to the popover's
title. The server keeps the newest 500 per user
(`MAX_STORED_NOTIFICATIONS`).

### Notification stream

`GET /api/notifications/stream` (`text/event-stream`), one per signed-in
user, keeps the bell live. As on the project stream, the EventBus only
carries a signal (a user's notifications changed); the server re-reads its
rows and sends the data. Frames have no id and are never replayed: a client
that reconnects gets a new `snapshot`. A comment line every 15 s keeps
proxies from closing the stream.

| Event          | Data                                   | Sent                                                                                        |
| -------------- | -------------------------------------- | ------------------------------------------------------------------------------------------- |
| `snapshot`     | `NotificationList` (the newest page)   | first, on every connection; again after a change to many at once (mark all read, clear all) |
| `notification` | `{ notification, unreadCount, total }` | one notification was created or read; upsert by id                                          |

### Session groups

The web inbox folds the newest-first rows by `sessionId`. Rows with a null
session stay independent. The bell still counts unread notices. When a list
request includes `groupCounts=true`, its response includes counts
(`unreadCount` and `total`) keyed by session ID across all pages. Stream
frames include the same counts when the inbox spans more than one page.

- `POST /api/notifications/read` also accepts `{ "sessionId": "…" }` as a
  third selection. It marks that session's notices read across all pages.
- `DELETE /api/notifications/groups/:sessionId` returns 204 after clearing
  that session's notices from the caller's inbox.
- A live `notification` frame can include `arrived`, and a live `snapshot`
  can include `arrivals`, the IDs of newly raised unread notices in the
  page. Connection snapshots do not signal arrivals.
- A worker's `worker.report` with state `done` raises a `worker_finished`
  notice, deduplicated by the report ID. A newer completion replaces the
  worker's previous unread completion. A new review or CI failure marks
  earlier unread notices for the same kind and pull request read. Permission
  requests continue to use the existing `needs_input` path.
- A visible tab on the destination session skips the toast and marks its
  new notices read. Its permission requests remain unread. The service
  worker skips native display in Chromium when a focused client is already
  on that session's live route. It requests quiet display on that route
  when the browser's visible-tab exemption is unknown.

### Web Push

- `GET /api/push/public-key` answers `{ "publicKey": "B…" }`: the server's
  VAPID public key (the 65 bytes of the P-256 point in base64url), which the
  browser passes as `applicationServerKey`. `null` when the server has no
  `ORCH_ENVIRONMENT_KEY`: the app then offers no push. The private key never
  leaves the server: it is stored sealed (AES-256-GCM) with a key derived from
  `ORCH_ENVIRONMENT_KEY` (HKDF-SHA-256, info `web-push-vapid-v1`), and
  `push_vapid_keys.sealed_with` records which key sealed it. At start-up the
  server reseals a key stored under a former `ORCH_ENVIRONMENT_PREVIOUS_KEYS`
  entry or under the retired `ORCH_PUSH_ENCRYPTION_KEY`; a key from before
  the derivation that the retired variable no longer opens is replaced by a
  new VAPID pair, and the existing subscriptions are removed (their browsers
  subscribed to the old public key). A derived-key row that no configured key
  opens is kept, and the route answers 503 until the right key is back.
- `POST /api/push/subscriptions` registers the browser's subscription for
  the user. The body is what `PushSubscription.toJSON()` returns:

  ```json
  {
    "endpoint": "https://updates.push.services.mozilla.com/wpush/v2/gAAAA…",
    "expirationTime": null,
    "keys": { "p256dh": "B…", "auth": "…" }
  }
  ```

  `endpoint` is `https` with a domain name and no credentials; `p256dh` the
  browser's public key; `auth` its 16-byte authentication secret. 201 with
  `{ id, createdAt }`: no response ever returns an endpoint or a key. The
  same endpoint again replaces its keys. The server keeps the newest
  10 subscriptions of a user:
  registering one more drops the oldest, and a notification first drops those
  of a user still above it (after an upgrade or a lowered setting). The server posts to the endpoint,
  so it must also refuse one that resolves to a private address.

- `POST /api/push/unsubscribe` with `{ "endpoint": … }` removes it. 204,
  also when it was not registered.

For each new notification the server pushes one encrypted `PushMessage` to
every subscription of the user (`toPushMessage`):

```json
{
  "notificationId": "9e6b6a1d-0000-4000-8000-000000000001",
  "type": "review_completed",
  "title": "Review complete for PR #95",
  "body": "The reviewer requested 2 changes.",
  "context": "cctf-2 · OSINT multi : radar et plaque floutée (speed-trap)",
  "sessionId": "0190…2e5f",
  "unreadCount": 1
}
```

Its texts are cut to 120, 240 and 160 characters and it carries no URL, so
the message fits the 4 KiB of a push service whatever the characters. The
service worker shows it, sets the app badge to `unreadCount`, and on click
opens the app on the session (on the notifications when `sessionId` is
null). A push service that answers 404 or 410 means the subscription is
gone: the server deletes it.

### Slack and Microsoft Teams

Configure account defaults at `/api/notifications/chat` and per-project
overrides at `/api/projects/:id/notifications/chat`. Account defaults use
the current account's login. Project overrides require the project's
organization admin role. A Bearer token also needs the route scope.
The DTOs live in `packages/protocol/src/chat-notifications.ts`.

| Relative route         | Effect                                                                                                                                               |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                | Reads `ChatNotificationSettings`.                                                                                                                    |
| `PUT /:provider`       | Replaces the destination or records an explicit project opt-out. Returns 204.                                                                        |
| `DELETE /:provider`    | Disconnects an account destination or restores project inheritance. Returns 204.                                                                     |
| `POST /:provider/test` | Sends a sample through the current effective destination. Returns 204 on provider acceptance, 404 without a destination, or 502 on delivery failure. |

`provider` is `slack` or `teams`. The settings response includes
`available` (whether settings encryption is configured),
`interactionUrl` (the Slack callback at the public HTTPS origin, or null),
and a status for each provider. A status is `"unconfigured"`,
`"inherited"`, `"disabled"`, or `{ kind, approvals }`. Credentials are
write-only.

- Slack webhook: `{ kind: "slack_webhook", webhookUrl }`.
- Slack app: `{ kind: "slack_bot", botToken, channelId }`.
- Either Slack form can include `approvals: { signingSecret, workspaceId, userId }`.
- Teams: `{ kind: "teams_webhook", webhookUrl }`.
- Project opt-out: `{ kind: "disabled" }`.

Each new centre notification enqueues one job per effective provider in the
notification transaction. An explicit project destination or opt-out takes
precedence over that provider's account default. The job carries the notice
ID and the selected destination ID. Before sending, the worker checks that
the notice and destination still apply. The webhook requests use HTTPS
without redirects and with a checked and pinned public DNS address. A
transient provider failure is retried and a response lost after provider
acceptance can result in a duplicate message.

Slack posts to `POST /api/webhooks/slack/interactions` with
`application/x-www-form-urlencoded`. The server verifies the
`X-Slack-Signature` v0 HMAC over the raw body and
`X-Slack-Request-Timestamp` within five minutes, then matches the workspace
and authorized Slack user (also the channel for bot delivery). The button
identifies the destination version and a notification owned by that
destination's user. The session command transaction rechecks the destination,
the user's current permission in the project, the exact pending permission
event and whether another answer has been accepted.
Only explicit one-time options are offered in Slack. A stale permission or
a repeat click has no further effect. Teams cards link to the session for
approvals in the web app. See [setting up chat notifications](chat-notifications.md).

## Orchestrator agent

Each project member with session creation access has one current conversation
with the `orchestrator` role in that project. Its agent creates worker sessions
and talks to them. It uses the same event log and composer as a worker.

### Home

| Route                                        | Effect                                                                                                                |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `GET /api/projects/:id/orchestrator`         | `OrchestratorHome`: the current conversation (null before first open) and suggestions.                                |
| `POST /api/projects/:id/orchestrator/open`   | Reserves the conversation without starting a sandbox. Returns `OrchestratorHome` (200).                               |
| `POST /api/projects/:id/orchestrator`        | Starts the sandbox on demand and returns `OrchestratorHome` (201 if it also created the conversation, 200 otherwise). |
| `POST /api/projects/:id/orchestrator/clear`  | Accepts `{ "sessionId": "…" }`. Archives that conversation and returns a fresh dormant one (200).                     |
| `GET /api/projects/:id/orchestrator/archive` | Returns up to 500 `{ sessionId, archivedAt }` entries for the owner's archived conversations, newest first.           |

- A dormant conversation has `sandboxId: null`, `lastSeq: 0` and `status:
"stopped"`. The first prompt starts its sandbox and writes `session.created`
  at seq 1. Opening the page or choosing a suggestion leaves it dormant.
- The start request takes the usual driver, model, effort and approval mode
  choices for the first start. An optional `sessionId` guards against starting
  a different conversation when a concurrent Clear replaced it (409).
- After a stop or crash, start allocates a fresh sandbox, appends the
  server-written `session.restarted` event (payload `{ sandboxId }`), and
  attaches the runner at the following seq. The existing session ID, history
  and agent choices carry forward. If a restart omits `accountId` and the saved
  account was removed or is no longer permitted, the owner's current default
  applies. The server credential can serve the session when no default account
  is available. The optional `conversationContext` field
  on `session.attach` is a bounded excerpt of prior chat text for the new
  agent's first turn. The server reads recent user prompts and their replies
  and removes the previous workspace after the sandbox stops. Current clients
  keep the event stream open through a sandbox stop and restart.
- Clear requires the confirmed conversation ID. Archiving, requesting its
  stop and workspace removal, and reserving the replacement commit together.
  Retrying Clear for an
  already archived conversation returns the current one. Workers continue
  with their existing parent linkage and archived history remains readable
  at its original session URL.
- Ordinary active and archived session lists, project session streams, and
  the board omit the project's orchestrator conversations. The activity dot
  reads the home. Use the archive endpoint for previous conversations.

See [Project orchestrator](orchestrator.md) for the UI.

### Tools

The agent runs `orch-worker` in the sandbox, with subcommands `list`,
`create`, `send`, `stop`, and `output` in the operation order below.
Each call is one `orchestrator.request` on the runner
WebSocket, answered by one `orchestrator.response` with the same
`requestId`. They are not events and not stored commands.

| `op`                 | Request                                                                | Response (`status: "ok"`)                                                   |
| -------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `list_workers`       | `includeArchived`                                                      | `workers` (newest first, at most 200), `truncated`                          |
| `create_worker`      | `title`, `name`, `prompt`, `driver`, `model`, `effort`, `approvalMode` | `worker`                                                                    |
| `message_worker`     | `workerSessionId`, `text`                                              | `worker`, `commandId` (the prompt queued for the worker)                    |
| `stop_worker`        | `workerSessionId`                                                      | `worker` (current projection at the time of the reply)                      |
| `read_worker_output` | `workerSessionId`, `maxChars` (1 to 50,000)                            | `worker`, `entries` (oldest first, at most 200), `truncated`, `textOmitted` |

- **A worker** (`OrchestratorWorker`, `toOrchestratorWorker`) is what the
  agent needs to follow it: `sessionId`, `name`, `title`, `driver`, `model`,
  `effort`, `approvalMode`, `status`, `activity`, `branch`, `pullRequest`
  (number, link, state, checks, review, mergeability), `spawnedByCaller`,
  `archived`, `createdAt`, `lastActivityAt`. Nothing about the sandbox, the
  repository's address or the owner.
- **`create_worker`** starts a worker session of the project, on its own
  branch, with the orchestrator session as its parent, and queues `prompt`
  as its first prompt. `title` is 1 to 200 characters. Every other setting
  may be `null`: `name` (the source of the branch's slug; null: from the
  title); `driver`, `model` and `effort`, where a null is "not chosen": the
  server resolves them with `resolveSessionAgent` against the project's
  worker agent (see "Agents"), so a worker gets the model the project
  configured; `approvalMode` (null: the orchestrator session's own, and
  never more than it, `capWorkerApprovalMode`).
- **`message_worker`** sends the worker a prompt. It is queued like any
  prompt when the worker is busy.
- **`stop_worker`** stops the worker session, as the user's "Stop" does.
  Stopping a worker that is stopping or ended is not an error.
- **`read_worker_output`** returns the end of the worker's conversation
  (`recentWorkerOutput`, which the server applies to the worker's last 2,000
  stored events): one entry per prompt (`user_prompt`,
  `orchestrator_prompt`, `automatic_prompt`), per run of the agent's text
  (`assistant`), per tool call (`tool`: its latest title, followed by
  ` (failed)` when it failed), per permission request that still waits
  (`permission`) and per error (`error`). Reasoning, tool inputs and tool
  outputs are left out. A `session.recovering` event clears permission
  requests left by the interrupted turn. The newest entries fit within `maxChars`; an
  entry longer than 8,000 characters keeps its end (`truncated: true` on the
  entry).
- **Partial output.** `truncated` is true when the entries are not all of
  the worker's output: older ones did not fit, or events were missing from
  what the fold was given. The fold is given consecutive events (the whole
  log, or its last 2,000) and sees the second case by itself, since `seq`
  starts at 1 and has no gaps: no caller has to pass a flag, and none can
  forget to.
- **The agent's text needs its runner's guarantee.** The output leaves the
  worker's sandbox for the orchestrator's, which holds less: a worker may
  push to the repository, an orchestrator may not. Stored events are
  redacted one at a time, and a secret that spans two chunks is in neither
  of them: joining the chunks would rebuild it. Only the runner that wrote
  the text can prevent that for good, by never writing a secret it holds in
  two pieces of a turn, including across tool events and message IDs
  (see "Text redacted as a stream"). The server cannot: its
  registry lives in memory, and after a restart it no longer knows a token
  it issued, which is still valid and still in the log in two pieces. So
  `recentWorkerOutput` returns the agent's text only when the server says
  that every event it passes was written by a runner that announced
  `redaction.stream` (`streamRedacted`; when in doubt, false). Otherwise the
  `assistant` entries are left out and `textOmitted` is true. Prompts, tool
  titles, permission requests and errors are single events, redacted whole
  when they were stored: they stay.
- **Secrets in the output, second line.** For what the server knows and the
  runner did not, `recentWorkerOutput` also takes the server's secret
  registry as a required argument. Its unit is the text of a turn, in the
  order the agent wrote it, whatever lies between two runs of it (a prompt
  queued meanwhile, a tool call, a new message id):
  - every text is joined first, redacted next and cut last (a cut made
    first could leave half of a secret);
  - text that may have stopped in the middle of a secret loses an ending
    that is the start of one (`redactPartialTail`): the last run of text of
    a turn, unless the agent ended the turn itself (`end_turn`). It may
    still be written, or its turn was cancelled, failed or cut off, or the
    session was detached or ended, or the events after it are missing;
  - text whose beginning may be missing loses a beginning that is the end
    of a secret (`redactPartialHead`): the first run of text after missing
    events (the start of a log the fold was given the end of), unless the
    `turn.started` of its turn comes after them and before it;
  - when a secret, or such a beginning or ending, spans the gap between two
    runs of a turn's text, the runs go out as one entry, at the first of
    them. Otherwise they stay apart, in the order of the conversation.
- **Texts.** A first prompt and a message are 1 to 20,000 characters after
  trimming (`MAX_ORCHESTRATOR_MESSAGE_LENGTH`, the limit of a prompt of the
  user).

**Idempotent by `requestId`.** A request is lost with its connection, and
its answer can be lost after the server acted. So for `create_worker`,
`message_worker` and `stop_worker`, the same `requestId` from the same
session has the effect of the first request once and gets its answer again,
for at least 10 minutes (`ORCHESTRATOR_REQUEST_REPLAY_MS`). The server looks
for a stored outcome first and answers it as it is, before the rules of
"What an orchestrator may do": replaying an answer changes nothing. A runner waits
30 s for an answer (`ORCHESTRATOR_REQUEST_TIMEOUT_MS`), then may repeat the
request with the same id; it never asks again under a new id for one tool
call. The server keeps what this needs in Postgres, not in memory.

**Limits.** An orchestrator session has at most 16 workers alive among
those it created (`MAX_ORCHESTRATOR_LIVE_WORKERS`; a server may enforce
fewer); the server handles at most 8 requests at once per runner connection
(`busy` beyond).

#### Worker start

Before creating a worker, queuing its first prompt or provisioning its
sandbox, the server calls `decideWorkerPromptSupport` with capabilities
established by its own configuration for the selected runner. Missing or
unknown support answers `unsupported` and uses no worker slot. A successful
response confirms the worker and initial prompt were recorded. The runner
may still be starting.

The server checks the connected runner's `orchestrator.prompts` announcement
before dispatch, even if the configured runner passed the first check. If
the capability is absent or the runner rejects the first prompt, the server
settles that prompt as rejected and persists a terminal failed start with a
reason. It releases the worker's sandbox slot, exposes the failed state in
worker reads and the project stream, and queues a `worker_waiting` prompt with
`reason: "failed"` for its parent according to the notice rules below. The
notice identifies the worker and states that its initial prompt failed.
The server uses the failure cleanup path to end runner ownership before
appending `session.failed` (`protocol_error`). Reconnection, duplicate
rejection and tool replay must not repeat this transition or its notice.
A replay returns the original tool result.

### What an orchestrator may do

The server decides, from its own rows, after it checked that the asking
session is attached to the sandbox of the runner connection
(`decideOrchestratorTool`). Nothing a runner sends is trusted: a request
names no project, no owner and no role, and such fields are dropped.

1. A session that ended gets nothing, and one that is stopping can only
   read (`session_closed`). Once the user asked to stop the orchestrator, its
   agent creates, messages and stops no worker, although its runner stays
   attached until it detaches (`ORCHESTRATOR_MUTATING_TOOL_OPS`).
2. Only a session with the `orchestrator` role, in a project, may ask
   (`forbidden`). A worker or a reviewer that sends the message gets no
   tool, whatever its runner claims.
3. A request reaches only a session that is a **worker**, of the **same
   project** and of the **same owner**. Anything else answers `not_found`,
   with no detail: another project, another user, an orchestrator or a
   reviewer session (so never the asking session itself), an unknown id.
4. A worker that is stopping or ended takes no message (`worker_closed`).
5. No more workers alive than the limit (`limit_reached`).

What an orchestrator has no tool for, and so cannot do: read or change a
project or its settings; see or reach sessions of another project or of
another user; answer a permission request of a worker (only the user does);
change a worker's model, effort or approval mode after its creation;
archive or delete a session; open, merge or close a pull request; write to
the repository (it gets a `fetch` credential only, see "Git credentials");
read notifications or credentials.

**Approval.** Each tool has the most cautious approval mode in which it runs
without asking the user (`ORCHESTRATOR_TOOL_MIN_APPROVAL_MODE`):

| Tool                                 | `approve_for_me` | `auto` | `auto_approve` |
| ------------------------------------ | ---------------- | ------ | -------------- |
| `list_workers`, `read_worker_output` | runs             | runs   | runs           |
| `create_worker`, `message_worker`    | asks             | runs   | runs           |
| `stop_worker`                        | asks             | asks   | runs           |

A permission request about an orchestrator tool call is decided by
`decideOrchestratorToolApproval`, not by the kind of the tool call (an agent
reports a tool it does not know as `other`, which every mode but
`auto_approve` would ask about, before each worker). The rest is the usual
rule: an allowed request is resolved with its one-time option only, and
recorded as `permission.requested` then `permission.resolved` with source
`approval_mode`.

**A worker never gets more freedom than its orchestrator has**
(`capWorkerApprovalMode`, with `approvalModeRank`): the server gives the
worker the mode asked for, or the orchestrator session's own mode at that
moment when the one asked for is more permissive or `null`. An agent cannot
hand a worker a freedom the user did not give the agent itself.

**Known limits.** What a worker wrote reaches the orchestrator's agent
through `read_worker_output`, and a worker reads files and pages nobody
checked. Text there can try to steer the orchestrator. The rules above
bound what that can do to workers of the same project, up to the limit,
under the session's approval mode and the creator's current organization role.

A redactor only knows the values it holds. A secret that the worker's
runner did not hold when it wrote the text, and that the server does not
hold when it answers, is not recognised: for example one the agent read
from a file. At either end of a text, a part of a secret shorter than four
characters is not recognised.

### Text redacted as a stream

A runner that announces `redaction.stream` keeps a `SecretStream` for each
ordered writer and text kind (`assistant.delta` or `reasoning.delta`) within
a turn. It carries the state across tool events and message IDs. The Claude
adapter can change its fallback message ID at a tool call while the agent
continues the same text.

| Call          | When                                             | Returns                                                       |
| ------------- | ------------------------------------------------ | ------------------------------------------------------------- |
| `push(chunk)` | a piece of the text arrives                      | redacted text to write under its message ID                   |
| `pause()`     | an intervening event or a message-ID change      | a replacement under the previous ID if text was still pending |
| `end()`       | the turn completes with `end_turn`               | remaining text with any previously masked prefix still masked |
| `cut()`       | the turn is cancelled, failed or cut off, detach | remaining text with suspicious prefixes masked                |

Write each nonempty result in order. `pause` masks every pending prefix,
including one character, before forwarding the intervening event. The
stream remembers the original prefix, so it can also mask the continuation
if it completes a registered secret. A pause can therefore mask harmless
text that happens to start like a secret. For example, a token split
after `ghp` by a tool call produces a replacement on each side of the event.

A secret registered while text arrives is known from the next piece on.
When writers interleave, the runner must be able to identify each logical
writer and keep its state independently of synthetic IDs. If the runner
cannot guarantee this behavior for every driver it can attach on the
connection, it omits the capability and worker assistant text is withheld
from the orchestrator.

The server keeps, per session, whether its runner announced the capability
on every connection since the session was attached, and passes that to
`recentWorkerOutput`. The current runner does not announce it: until it
does, `read_worker_output` returns no text of the agent.

### Errors

`{ status: "error", error: { code, message } }`; the message is for the
agent.

| Code                 | From   | Meaning                                                                         |
| -------------------- | ------ | ------------------------------------------------------------------------------- |
| `forbidden`          | server | the asking session is not an orchestrator, or belongs to no project             |
| `not_found`          | server | the named worker is outside the project or the creator lost project access      |
| `session_closed`     | server | the asking session ended, or is stopping and the request would change something |
| `worker_closed`      | server | the worker is stopping or ended; it takes no message                            |
| `limit_reached`      | server | a live-worker limit, sandbox limit, usage budget or quota was reached           |
| `driver_unavailable` | server | the server cannot start a session with the driver asked for                     |
| `unsupported`        | server | worker runner capabilities are unknown or lack `orchestrator.prompts`           |
| `invalid_request`    | server | the request cannot be served as asked                                           |
| `busy`               | server | already 8 requests in progress for this connection                              |
| `internal`           | server | anything else                                                                   |
| `server_unavailable` | runner | no connection to the server; never sent, the tool reports it                    |
| `timeout`            | runner | no answer within 30 s; never sent, the tool reports it                          |

A runner treats a response whose `op` differs from the request's as
`internal`, and ignores one it no longer waits for.

On `limit_reached`, the message identifies the limit that blocked the request.
Both `create_worker` and `message_worker` report the applicable monthly budget
when it prevents a prompt from being queued. `create_worker` also reports
organization or member quotas when they prevent provisioning.

### In the timelines

Every line is an event of the session whose timeline shows it, written and
numbered by that session's runner, as always:

| What the chat shows                                    | Event                                       | Log                | Written when                                                              |
| ------------------------------------------------------ | ------------------------------------------- | ------------------ | ------------------------------------------------------------------------- |
| "Spawned N agents", with a row per worker              | `worker.spawned`                            | the orchestrator's | its runner got the `ok` answer of a `create_worker`                       |
| A message with the orchestrator as author, in a worker | `user.message` with source `orchestrator`   | the worker's       | the worker's runner accepted the `session.prompt` the server stored       |
| A line that says a worker waits, linking to the worker | `user.message` with source `worker_waiting` | the orchestrator's | the orchestrator's runner accepted the `session.prompt` the server stored |

The server writes none of them itself: it appends to a log only while no
runner owns the session. Its part travels as a prompt command, which is
stored, resent until acked and applied once. As for pull requests, the rows
are the truth and the events the record: a worker's parent
(`parentSessionId`) and its state live in the server's rows. A worker that
exists without a `worker.spawned` (the runner stopped between the answer and
the event) is still in the sidebar and on the board; only the block lacks
its row.

**Spawned agents.** `spawnGroups(events)` groups the `worker.spawned` events
of an orchestrator's log: a block is a run of them in one turn. The agent's
text or reasoning, a prompt, an error, the turn's boundaries, runner
recovery and the end of the session end a run. Several approved tool calls
that create workers in the same turn can share one block.

**The state of a row is not in the event**, since it changes afterwards.
The web app resolves it live without a new stream: it looks each
`workerSessionId` up in the sessions of the project stream, which the server
keeps current (at most one frame per session per second), and shows
`spawnedWorkerStatus(session)`: the state of the worker's board card
("Working", "Awaiting review", "Needs your input"). A worker missing from
the stream's list is archived, deleted, or older than the sessions the
stream lists (it is bounded to the newest 500): the app asks
`GET /api/sessions/:id` once and shows that state, "Archived", or "Removed"
after a 404. Such a row is not live.

**A message of the orchestrator** is a prompt whose source names the
orchestrator session. The worker's first prompt has it too. The chat shows
the orchestrator as its author (`SESSION_ROLE_LABELS.orchestrator`), never
a bubble of the user.

**A worker waits.** The server tells an orchestrator session about a worker
it created (the worker's `parentSessionId`) that no longer goes on by
itself, with a prompt whose source is `worker_waiting`. `reason` is the
worker's activity then:

| `reason`      | Sent when the worker's activity becomes                               |
| ------------- | --------------------------------------------------------------------- |
| `needs_input` | `needs_input`: a permission request waits for the user                |
| `idle`        | `idle` after a turn, with no prompt queued: it waits for instructions |
| `failed`      | `failed`: its first prompt, a turn or the session failed              |

Once per change, only while the orchestrator session has not ended and its
runner announced `orchestrator.prompts`, and not while a notice about the
same worker is still queued there. The prompt's text is what the agent
reads; `title` is the worker's title then, so the line reads without a
lookup; the line links to the worker (`sessionId`). For `needs_input` the
server also creates the user's `needs_input` notification (see
"Notifications"), as for any session; `notificationId` names it, so the app
can mark it read when the user follows the line. It is `null` for the other
reasons, which have no notification.

**Worker reports.** A worker records meaningful progress with
`orch-report <checkpoint|needs_input|stuck|done|waiting|blocked>`. It accepts a
note of at most 1000 characters, an HTTPS pull or merge request link with
`--pr`, and an optional duration of 1 minute to 24 hours for a waiting
report. The runner buffers each report as `worker.report` and sends it in a
sequenced `worker.update` frame. The server acknowledges it with the usual
event watermark. The report row and the timeline event commit together, and
the report ID prevents a retry from producing another delivery.

The same frame carries `worker.activity`, with state `active`, `idle`,
`waiting_input`, `blocked`, or `exited`. The runner observes structured
turns and permissions, preserving a pending permission until it resolves.
The session projection distinguishes a permission decision from a request
for instructions. A disconnected runner, or one last heard from 45 seconds
ago, no longer presents its last activity as live. A normally sleeping sandbox
shows idle activity and keeps its pull request state on the board. The server enables these
frames with `welcome.workerUpdates` for runners advertising `worker.updates`.

The parent receives pending reports together in a `worker_report` prompt,
identified by a durable batch delivery ID. Blockers are eligible immediately.
Done reports wait up to five minutes. If other workers have settled, the batch
can flush 15 seconds after the last completion or worker activity change.
Checkpoints and waiting reports join a batch as it becomes due and have a
one-hour fallback. An idle turn with only informational reports still sends
the ordinary worker-waiting notice. The prompt and delivery receipts commit
together, and a pending prompt can wake a sleeping orchestrator sandbox.

Before `create_worker` starts a worker, the server checks what the runner of
the worker's configured sandbox image announced at its last hello: the
server stores each hello's capabilities per image reference
(`runner_image_capabilities`, only for sandboxes that run the configured
image, not a project image). Announcements are merged: once any runner of an
image announced `orchestrator.prompts`, the image counts as supported, so an
older container still running after its tag was rebuilt cannot make the
record worse. An image none of whose runners announced it is refused
(`unsupported`). An
image no runner has announced yet is started once and learned: delivery
still requires the receiving runner to announce the feature, and a refused
first prompt fails the worker with a notice to the orchestrator. The former
`ORCH_ORCHESTRATOR_PROMPT_RUNNER_IMAGES` allowlist is ignored, with one
warning at start-up.

## Live browser

A session's agent can drive a browser inside its sandbox, and the Browser
panel shows it live (`packages/protocol/src/browser.ts`). Three channels, by
what each carries:

| Channel  | Carries                                         | Stored              | Transport                                                        |
| -------- | ----------------------------------------------- | ------------------- | ---------------------------------------------------------------- |
| State    | opened, navigated, agent browsing, closed       | yes, session events | the event log                                                    |
| Commands | navigate, back, forward, reload; stream control | no                  | `browser.request` and `browser.response` on the runner WebSocket |
| Frames   | the pictures                                    | never               | binary frames: runner to server, then server to each viewer      |

How the agent drives the browser (its tool, the DevTools protocol) is the
runner's business and not part of the protocol.

### State

Four runner events, small and durable, so the URL bar, the navigation
buttons and the "Agent is browsing" indicator work without a live viewer:

| Event                    | Written when                                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------- |
| `browser.opened`         | the runner started the session's browser: the agent's first use of its tool, or a user's `navigate`   |
| `browser.navigated`      | the page shown changed: a navigation committed, the agent moved to another page, or the title changed |
| `browser.agent_browsing` | the agent started driving the browser (`active: true`), or stopped (`false`)                          |
| `browser.closed`         | the browser closed while the session goes on                                                          |

- One browser per session at a time. It shows one page: the one the agent
  last acted on.
- `browser.navigated` is written at most once per second
  (`BROWSER_NAVIGATED_MIN_INTERVAL_MS`), with the latest state: a chain of
  redirects or a title that animates costs one event. None is written after
  `browser.closed`.
- `browser.agent_browsing` turns on at a browser tool call of the agent while
  it was off, and off 10 s after the last one (`BROWSER_AGENT_IDLE_MS`) or
  before `turn.completed`.
- `url` and `title` are free-form text for the redactor: a known secret in
  them is replaced, then they are cut back to their limits, and the event
  stays valid. That is why `url` is not a checked URL.

`browserState(events)` folds a log into `{ open, url, title, canGoBack,
canGoForward, agentBrowsing, viewport, seq }`. `session.detached` and the
terminal events close the browser too, and `turn.completed` clears the
indicator, so a missing "off" event never leaves it on. Events of a browser
that is not open are ignored. `browserUrlLabel` gives the address as the
URL bar and the timeline show it (`localhost:8080/challenges/speed-trap`),
`browserUrlHost` the host of the status line (`localhost:8080`).

The agent's own actions ("Opened …", "Clicked …") are its tool calls, as for
any tool: `tool.call` and `tool.result`.

### Commands

`POST /api/sessions/:id/browser/commands` with a `BrowserCommand`; 204 when
the runner did it. What it changed arrives as events, for every client of
the session.

| `op`       | Body  | Effect                                                                    |
| ---------- | ----- | ------------------------------------------------------------------------- |
| `navigate` | `url` | opens the address in the page shown; opens the browser first when none is |
| `back`     |       | goes back in the page's history                                           |
| `forward`  |       | goes forward                                                              |
| `reload`   |       | reloads the page                                                          |

The last three need an open browser (`no_browser`). There is no command to
click or type in the page, and none to take control: the agent drives the
browser, and the design shows no such control. A user's command may arrive
while the agent browses; the page then changes under the agent, as it would
for two people sharing a screen.

**Addresses** (`BrowserNavigateUrlSchema`, `isBrowserNavigateUrl`): `http`
or `https` only (`BROWSER_URL_SCHEMES`), written out with `//` and a host,
at most 2,048 characters, without whitespace, control characters or
backslashes, and without credentials. Refused, never repaired: `file:`
(the sandbox's disk), `javascript:` and `data:` (text run in the open
page), `about:`, `chrome:`, `view-source:`, `blob:`, `ws:`, `ftp:`. Any host
is allowed, `localhost` and private addresses included: the request runs in
the sandbox's browser, with the reach the agent's tools already have, and
the server never fetches the address itself.
`normalizeBrowserUrlInput(text)` turns what a user typed into such an
address or null: it keeps a full `http` or `https` URL, adds `http://` to
`localhost`, an IP address or a single name with a port (`web:3000`), adds
`https://` to a name with a dot, and gives null for another scheme or for
words (the app decides what a search is).

The server forwards a command as one `browser.request`, which the runner
answers with one `browser.response`, as for the workspace RPC: not stored,
not resent, lost with its connection. So a "Back" is never applied minutes
later. The server waits 15 s (`BROWSER_RPC_TIMEOUT_MS`). A user's `navigate`
that starts Chromium has 14 s for both startup and navigation. Once the
browser is ready, a page gets at most 10 s (`BROWSER_NAVIGATION_TIMEOUT_MS`)
within the remaining budget. Back and forward have one 10 s budget for
reading, going to, and confirming the requested history entry. Reload must
commit the document it started within 10 s. The runner answers
`navigation_failed` if the deadline expires or another navigation
supersedes the command. At most 8 requests wait per runner connection.

**Errors.** `{ status: "error", error: { code, message } }`. The REST route
answers the usual error body plus `code` (`BrowserApiError`) with the status
of `BROWSER_ERROR_HTTP_STATUS`; the viewer stream uses the same codes.

| Code                  | From   | HTTP | Meaning                                                                         |
| --------------------- | ------ | ---- | ------------------------------------------------------------------------------- |
| `invalid_request`     | runner | 400  | the runner cannot handle the request                                            |
| `no_browser`          | runner | 409  | `back`, `forward` or `reload` without an open browser                           |
| `navigation_failed`   | runner | 422  | the page did not answer in time, or the browser refused the address             |
| `browser_unavailable` | runner | 409  | the session is not attached, or its browser cannot start                        |
| `internal`            | both   | 500  | anything else                                                                   |
| `unsupported`         | server | 501  | the runner did not announce `browser`                                           |
| `runner_unavailable`  | both   | 503  | no runner connection on this instance, or a viewer's session is still attaching |
| `timeout`             | server | 504  | no answer within 15 s                                                           |
| `busy`                | server | 429  | already 8 requests waiting on this runner connection                            |
| `too_many_viewers`    | server | 429  | the session's browser already has 4 viewers                                     |
| `session_closed`      | server | 410  | the session ended                                                               |

### Frames

A frame is one picture of the page, in a binary WebSocket frame
(`encodeBrowserFrame`, `decodeBrowserFrame`). Integers are in network byte
order:

| Bytes        | Content                                                        |
| ------------ | -------------------------------------------------------------- |
| 0            | kind: `0x01`, a browser frame (`BROWSER_FRAME_KIND`)           |
| 1            | version of the layout: `1` (`BROWSER_FRAME_VERSION`)           |
| 2 to 3       | length `n` of the metadata, unsigned 16 bits                   |
| 4 to 3 + `n` | the metadata: `BrowserFrameMeta` as UTF-8 JSON, at most 16 KiB |
| the rest     | the picture, exactly `size` bytes                              |

```json
{
  "sessionId": "0190…2e72",
  "streamId": "9e6b…00b1",
  "seq": 7,
  "ts": "2026-12-12T10:02:02.000Z",
  "format": "jpeg",
  "size": 48213,
  "viewport": { "width": 1280, "height": 800 },
  "url": "http://localhost:8080/challenges/speed-trap",
  "title": "cctf-2 · Challenges"
}
```

`streamId` is the stream the frame belongs to. `seq` grows with every frame
the runner sends on a stream, from 1; a gap is a dropped frame. `ts` is when
the browser produced the picture. `format` is `jpeg` or `png`
(`BROWSER_FRAME_MEDIA_TYPES`). `viewport` is the page's, in CSS pixels; the
picture may be scaled down. `url` and `title` are plain text, as in the
events, redacted by the runner. A receiver ignores metadata fields it does
not know, so a later version can add optional ones; it drops a frame of a
kind or version it does not know (`BrowserFrameError`).

**Start and stop.** Frames flow only while somebody watches:

1. A viewer opens the viewer stream (below). For the first viewer of a
   session, the server sends the runner `browser.request` with
   `{ "op": "screencast_start", "streamId": … }`, a UUID it chooses.
2. The runner answers, then sends frames of the session's browser under
   that stream id, the current picture first. With no browser open it sends
   none, and begins when one opens.
3. When the last viewer leaves, the server sends
   `{ "op": "screencast_stop", "streamId": … }`.

A `screencast_start` replaces a stream already started for the session. A
runner also stops a stream when its connection to the server closes and
when the session is detached; the server starts a new one when the runner
is back and viewers remain. A runner never sends a binary frame without a
started stream.

**Latest frame only.** No hop queues frames (`canSendBrowserFrame`):

- A sender sends a frame only while its socket has at most 256 KiB waiting
  (`BROWSER_FRAME_BACKPRESSURE_BYTES`), and a runner at most 10 a second per
  stream (`MAX_BROWSER_FRAME_RATE`). A frame that may not be sent is
  dropped, or kept as the single latest one and replaced by the next.
- The server does not rely on the runner's rate: it relays at most
  20 frames and 8 MiB a second per
  watched session, in bursts of up to one second's worth, and drops the
  excess (without keeping it). A picture that overtook the answer to
  `screencast_start` counts when it is shown, with `ready`. The defaults are above what a runner
  sends, so a runner that follows the rules above never meets them.
- The server relays the bytes it checked, unchanged, to each viewer whose
  socket is free, and skips the frame for the others. It keeps the latest
  frame of a session in memory while the session has a viewer, to show a
  viewer who joins a page that does not change. It handles frames outside
  the queue that orders a runner's events.
- A receiver drops a frame whose `streamId` is not the current stream's or
  whose `seq` is not greater than the last one it showed.

**Nothing is stored.** A frame never enters `session_events`, Postgres, the
BlobStore or the EventBus, and is in no log line. The bus keeps carrying
signals only.

**Limits.** A picture is at most 512 KiB (`MAX_BROWSER_FRAME_BYTES`); a
runner lowers the quality or the size of one that does not fit. A session's
browser has at most 4 viewers (`MAX_BROWSER_VIEWERS_PER_SESSION`).

**What the server checks** on a binary frame from a runner: the layout and
the metadata; that `sessionId` is a session attached to the sandbox of that
connection; that `streamId` is the stream it started for that session.
Anything else is dropped, so a sandbox cannot show its pictures to the
viewers of another session. A frame that passes these checks but exceeds the
stream's rate cap is dropped too; the connection stays open.

**Why the existing connection.** A second connection per sandbox would need
its own authentication, its own reconnection and its own place in the
writer fence, and with several server instances the two could land on
different ones. The existing rules already make room: runners plan frames
by size (about 1 MiB) and a browser frame, prefix and metadata included,
stays under that; a runner pauses its event frames at 4 MiB in the socket's
write queue, and browser frames stop at 256 KiB, so they yield long before
events would wait and can delay an event by half a planned frame at most.
Attachments went over HTTP for the opposite reasons: up to 250 MiB, as
base64, that must all arrive. Frames are binary, small and droppable.

**Not covered.** The picture cannot be redacted: a secret a page displays
is visible to the viewers, which is one reason frames are shown and never
stored. With several server instances, frames are relayed by the instance
that holds the runner's socket: a viewer that reaches another one has its
upgrade handed over to that instance, which checks it again, and the two
sockets are joined; commands are forwarded the same way. Never over the
EventBus. When the runner comes back on another instance, the viewers of the
old one get `runner_unavailable` and their retry reaches the new one.

### Viewer stream

`GET /api/sessions/:id/browser/stream` (`browserStreamPath`) is a WebSocket,
opened by the web app with the login cookie. A WebSocket and not
server-sent events: pictures are binary (as text they would grow by a third
and be parsed as strings), and the server needs each viewer's send buffer
to drop frames for a slow one.

- The server accepts the upgrade only for the owner of the session, and
  only from its own origin: a WebSocket upgrade is not subject to the
  same-origin policy, so the server checks `Origin` itself, as for a
  mutating request. It revalidates the login session while the stream is
  open, as for the session stream, and closes it on revocation or expiry.
- Text frames from the server are `BrowserViewerMessage`s:
  `{ "type": "ready", "sessionId": …, "streamId": … }` once the runner
  accepted the stream (a later `ready` names a stream that replaces the
  previous one), and `{ "type": "error", "code": …, "message": … }` when the
  stream cannot start or ended, after which the server closes the socket.
  `runner_unavailable`, `timeout` and `busy` are worth trying again later.
- Binary frames from the server are browser frames, in the layout above.
- The client sends nothing. It draws a frame as a picture (a `Blob` with
  the media type of its `format`), never as markup.
- Whether a browser is open, its address and the indicator come from the
  session's events (`browserState`), which the app already holds; the
  stream only adds the pictures.

## Project settings

The project settings modal includes settings for agents, scripts, environment
variables, MCP servers and cues. What the project stores with itself is
`Project.settings` (`packages/protocol/src/project-settings.ts`):

```json
{
  "agents": {
    "worker": {
      "driver": "claude-code",
      "model": "opus",
      "effort": "high",
      "approvalMode": "auto"
    },
    "orchestrator": {
      "driver": "claude-code",
      "model": "opus",
      "effort": "high",
      "approvalMode": "auto"
    },
    "reviewer": { "driver": "codex", "model": null, "effort": null, "approvalMode": "auto" }
  },
  "workerAutomation": {
    "fixCiFailures": true,
    "fixReviewComments": true,
    "archiveOnMerge": false,
    "autoReview": true
  },
  "sandboxImage": null,
  "mcpServers": [],
  "scripts": {
    "setup": [
      {
        "name": null,
        "command": "pnpm install --frozen-lockfile",
        "timeLimitMinutes": 30,
        "enabled": true
      }
    ],
    "cleanup": [
      { "name": null, "command": "docker compose down", "timeLimitMinutes": 2, "enabled": true }
    ]
  },
  "egress": { "allowedHosts": ["pkgs.example.com", "*.cdn.example.com:8443"] }
}
```

Every field has a default: a stored `{}` parses to
`DEFAULT_PROJECT_SETTINGS`, where each role has `FALLBACK_ROLE_AGENT` (the
fake driver, default model and effort, `approve_for_me`: what a session got
before settings existed; a new session of such a role gets `auto`, see
"Approval modes"), `workerAutomation` is `DEFAULT_WORKER_AUTOMATION`
and the defaults leave scripts and additional egress hosts empty and use
the server's sandbox image. `egress.allowedHosts`
(up to 100 rules, see "Network egress") has no tab yet: set it with
`PATCH`. Nothing in settings is secret: they go to the
browser with the project. Environment variables and cues are resources of
their own (a value must never reach the browser; a cue has an id).

`PATCH /api/projects/:id` with `settings` (`ProjectSettingsPatch`, at
least one part) changes them; `applyProjectSettingsPatch` gives the result:
a role in `agents` is replaced whole (the tab sends its four choices),
`workerAutomation` changes the toggles it names, a phase in `scripts`
replaces that phase's whole list ("Save changes"), and `egress.allowedHosts`
replaces the whole list. `mcpServers` also replaces the whole list. The answer
is the `Project`. Running agents keep the MCP configuration they started with.

### MCP servers

Project settings → **MCP servers** configures the Model Context Protocol servers
available to the project's agents. The owner can also set these declarations
with `PATCH /api/projects/:id`:

```json
{
  "settings": {
    "mcpServers": [
      {
        "name": "local-tools",
        "type": "stdio",
        "command": "node",
        "args": ["tools/mcp.mjs"],
        "env": [{ "name": "TOOL_MODE", "from": "PROJECT_TOOL_MODE" }]
      },
      {
        "name": "docs",
        "type": "http",
        "url": "https://tools.example.com/mcp",
        "headers": [{ "name": "Authorization", "from": "MCP_AUTHORIZATION" }]
      }
    ]
  }
}
```

- A project can hold up to 16 servers and 32 Ki characters of serialized MCP
  settings. Names are unique regardless of case. An empty list clears them.
- Use `stdio` for an executable in the sandbox. Arguments are passed individually.
  Any server dependencies must already be installed in the image or by Setup.
- Use `http` for Streamable HTTP or `sse` for the older HTTP+SSE transport.
  Use an absolute HTTP(S) URL with no credentials, query or fragment. With
  restricted egress, listing an endpoint grants no access. Add its host and
  port to an applicable allowlist. Denied external connections are reported
  by the proxy using `network.denied`.
- Values in `env` and `headers` come from `from`, the name of a project
  environment variable. Enter the complete value in **Environment**, including
  any authentication scheme such as the `Bearer ` prefix. Commands, arguments
  and URLs are public project settings and must contain only non-secret literals.
- The runner requests declarations with `includeMcp: true` in its environment
  request. It uses that same snapshot to resolve references before agent
  startup. A missing variable, invalid header value or unsupported transport
  skips that server and reports a nonfatal `agent.error` (`mcp_configuration`).
  An older runner without the `project.mcp` capability cannot attach a project
  session with MCP declarations.
- The organization's policy can limit the exact MCP declarations.
  A disallowed configuration blocks new sessions and is reported on
  **Settings → Network** (MCP servers). The runner environment route checks again when
  delivering declarations.
- Agents report MCP tool activity using the existing `tool.call` and
  `tool.result` events. See [Real agents](real-agents.md#project-mcp-servers)
  for driver support.

### Sandbox image

`settings.sandboxImage` is replaced as a whole. It accepts
`{"kind":"image","reference":"registry.example.com/team/tools:v1"}`,
`{"kind":"dockerfile","path":"dev/Dockerfile"}`, or `null` to restore the
server default. An omitted setting keeps its previous value. A reference
outside the installation allowlist or a Dockerfile selection when builds
are disabled yields 400. Selecting a Dockerfile requires an administrator
(403). At provisioning, a pull, build or runner verification failure
ends the session with `session.failed` (`provision_failed`).

The owner can manage pull credentials at
`/api/projects/:id/sandbox-registry/:registry`. `GET` returns
`{ "configured": boolean }`. `PUT` takes `{ "username": string,
"password": string }` and returns `{ "configured": true }`. It requires
an allowlisted registry and returns 409 without a server encryption key.
`DELETE` clears the login and returns 204. Credentials are write-only
and separate from `Project.settings`.

`SandboxSummary.buildLog` is null until a Dockerfile build is resolved.
It then contains `{ status, output, truncated }` with status
`built`, `cached`, or `failed`. `output` contains at most 16,384 characters
and `truncated` indicates dropped earlier output. Session REST details and
SSE status snapshots carry this field. See [Project sandbox images](sandbox-images.md).

### General

| Row of the tab  | Field                                                |
| --------------- | ---------------------------------------------------- |
| Project name    | `name`                                               |
| Repository      | `repoUrl`, read-only                                 |
| Default branch  | `defaultBranch`; "auto" is `defaultBranchAuto: true` |
| Session prefix  | `branchPrefix` (branches are `<prefix>/<slug>/root`) |
| Auto review PRs | `settings.workerAutomation.autoReview`               |

"Auto review PRs" is the toggle new workers start with; a session changes
its own afterwards (`PATCH /api/sessions/:id`, `automation`). The other
toggles of `workerAutomation` have no row on the tab yet and keep their
defaults. Not modelled: the mockup's "Project folder" (a sandbox clones the
repository; there is no folder of the user's machine) and "Workers request
a built-in review" (a worker has no tool that starts a review; the server's
auto review covers "once ready, and after each fix"). The colour and the
initial stay in `PATCH`. The tab has no danger zone: archiving is
`PATCH { "archived": true }`, and deleting a project is not defined.

### Agents

One `RoleAgent` per role (`driver`, `model`, `effort`, `approvalMode`;
`null` model or effort is the driver's default): `worker` for new workers
(the "New task" dialog, `create_worker`, automation runs), `orchestrator`
for the project's orchestrator session, `reviewer` for built-in review runs
(`SessionReviews.reviewer`).

**How a new session gets its agent.** Every way of creating a session
applies `resolveSessionAgent(choice, roleAgent)`, where `roleAgent` is the
role's agent in the session's project (`projectRoleAgent`;
`FALLBACK_ROLE_AGENT` without project, which gives what such a session got
before) and `choice` holds what the creation chose:

- `driver`: the choice, else the role's;
- `model`: the choice, else the role's when the driver is the role's, else
  `null` (a model belongs to its driver);
- `effort`: the choice, else the role's when driver and model are the
  role's, else `null` (an effort belongs to its model);
- `approvalMode`: the choice, else the role's.

A `null` model or effort is a choice ("Default"), not an absence.

| Creation                              | Role         | Its choice                                                                                    |
| ------------------------------------- | ------------ | --------------------------------------------------------------------------------------------- |
| `POST /api/sessions`                  | `role`       | the agent fields the raw body holds (`chosenAgentFields`: a key that is present, even `null`) |
| `POST /api/projects/:id/orchestrator` | orchestrator | the same, for `EnsureOrchestratorRequest`                                                     |
| `create_worker`                       | worker       | its non-null `driver`, `model`, `effort`; the approval mode stays `capWorkerApprovalMode`'s   |
| a review run                          | reviewer     | `RequestReviewRequest.agent` when given (driver, model, effort), else nothing                 |
| an automation run                     | worker       | `Automation.agent`                                                                            |

The request schemas fill absent fields with their defaults, so the server
reads the choice from the raw body (`chosenAgentFields(body, parsed)`), as
it already does for the approval mode. A session overrides its agent later
with `POST /api/sessions/:id/config` (model, effort, approval mode; never
the driver).

**Checked against the catalog.** `checkAgentSettings(agent, drivers, role)`
checks an agent against the owner's `GET /api/drivers` catalog, with no model name written in
the protocol: `driver_unavailable` when the driver is not available,
`unknown_model` when the driver reported its models (`modelsSource:
"reported"`) and the model is not among them (a static list is not trusted
to be complete), `unsupported_effort` when the catalog lists the model (for
a `null` model, the driver's default one) and its `supportedEfforts` lack
the effort. The server checks each role a settings change names. It checks
an automation's resolved agent when creating the automation or when a
`PATCH` includes `agent` or sets `enabled: true`. Any problem refuses the
request with 422 `AgentSettingsApiError` (`code: "invalid_agent"`, and every
problem with its `role` and `field`).

### Scripts

Shell commands the runner runs in a session's workspace that the agent did
not ask for (`packages/protocol/src/scripts.ts`): the project's Setup steps,
its Cleanup steps, and command cues (see "Cues").

| Limit                       | Setup        | Cleanup     |
| --------------------------- | ------------ | ----------- |
| Steps                       | 20           | 20          |
| A step's time limit         | 1 to 120 min | 1 to 15 min |
| A new step's time limit     | 30 min       | 5 min       |
| Enabled steps, all together | 240 min      | 15 min      |
| A command                   | 4,000 chars  | 4,000 chars |
| A step's name               | 100 chars    | 100 chars   |

A step has a `name` (`null`: "Step N", its place in the list,
`scriptStepTitle`), a `command`, a `timeLimitMinutes` and `enabled` (a
disabled step stays in the list and never runs). The command must contain
non-whitespace text. It keeps its original whitespace from the settings
request through `session.attach`.

**How a run works.** The runner runs `/bin/sh -c <command>` as the agent's
user, in the workspace, with standard input empty. It starts with the
sandbox environment with credentials and runner internals removed. It
adds the project's variables (see "Environment") and `ORCH_WORKTREE` (the
workspace), `ORCH_PROJECT_ROOT` (the same path: a sandbox has one checkout)
and `ORCH_BRANCH` (the session's branch, empty when none)
(`SCRIPT_PATH_VARIABLES`). Standard output and error are kept together, the
last 1 Mi characters at most (`MAX_SCRIPT_OUTPUT_CHARS`, after a line
`[earlier output dropped by the runner]`). At its time limit the runner
sends `SIGTERM` to the run's process group, then `SIGKILL` 10 s later, and
the outcome is `timed_out`. Each run is a `script.started` and a
`script.finished` (see "Payload examples"); the timeline shows one block
per run. A long output goes to the blob store as for `tool.result`, and
`GET /api/sessions/:id/events/:seq/output` serves it for a `script.finished`
too.

**What the runner receives.** The enabled steps of the project when the
session was created, in `session.attach.scripts` (`toRunnerScripts`: titles
resolved, disabled steps left out, each step keeping the title of its place
in the list). Only runners that announced `scripts` receive them. A later
change of the project's scripts does not reach a session that exists.

**Setup** runs once per workspace: after `workspace.ready` and
`branch.created`, before the agent starts and so before `session.ready`.
Steps run in order. When a step fails or times out, the next ones do not
run, and the runner writes a fatal `agent.error` (`setup_failed`, naming the
step) and does not start the agent: the session stays `provisioning` with
the activity `failed`, as when a driver cannot start. Prompts it receives
are written as `user.message`, and their turns end at once with
`driver_unavailable`. The user stops the session, fixes the step and starts
another. A runner that reloads a session reads where the setup stands from
its log (`setupProgress`): `none` runs it, `running` runs again the step
that was interrupted (it writes that step's `script.finished` with
`interrupted` first), `succeeded` starts the agent, `failed` and `stopped`
do not.

**Cleanup** runs on `session.detach`, after the turn was cancelled, queued
prompts dropped and the agent closed, and before `session.detached`. Every
step runs, also after one failed: a cleanup is best effort. The server
waits for `session.detached` its usual detach deadline plus the cleanup's
time limits (`cleanupTimeLimitMs`). A crash or a forced stop runs no
cleanup.

### Environment

Variables for the agent's processes, the scripts and the command cues of a
project's sessions (`packages/protocol/src/environment.ts`). A value is
write-only: the browser sends one (create, replace, import) and never gets
one back, and no event, runner command or WebSocket message has a field
for one. The built-in provider seals values at rest. External providers hold
the values and the database keeps only their references.

| Route                                        | Body                                 | Answer                                     |
| -------------------------------------------- | ------------------------------------ | ------------------------------------------ |
| `GET /api/projects/:id/environment`          |                                      | `EnvironmentVariable[]`, by name           |
| `PUT /api/projects/:id/environment/:name`    | `PutSecretVariable`                  | 201 (created) or 200 `EnvironmentVariable` |
| `POST /api/projects/:id/environment/import`  | `{ "variables": [{ name, value }] }` | the whole list after the import            |
| `DELETE /api/projects/:id/environment/:name` |                                      | 204                                        |

```json
[
  { "name": "GZCTF_TOKEN", "set": true, "updatedAt": "2026-12-11T18:00:00.000Z" },
  { "name": "OPTIONAL_FLAG", "set": false, "updatedAt": "2026-12-11T18:00:00.000Z" }
]
```

- **The list cannot hold a value.** `EnvironmentVariableSchema` is strict:
  `name`, `set` (a non-empty value or external reference is configured) and `updatedAt`, and a body
  with any other field fails to parse.
- **Names** are POSIX shell names (`[A-Za-z_][A-Za-z0-9_]*`, at most 128
  characters). Refused, case ignored: the prefix `ORCH_` (the product's
  own variables), the sandbox's `PATH`, `HOME`, `USER`, `LOGNAME`,
  `SHELL`, `PWD`, `OLDPWD`, `SHLVL`, `HOSTNAME`, and the credential
  variables of `SECRET_ENV_NAMES` (`isReservedEnvName`).
- **Values** are text without a NUL character, up to 32 KiB, several lines
  allowed. An empty value is a variable that is not set (`set: false`): it
  is not passed to the sandbox. A project entry overrides the shared
  entry of the same case-sensitive name, including when its value is
  empty. Deleting the project entry restores inheritance.
- **Limits.** Each scope holds at most 100 variable names and 256 Ki
  characters of names and sealed values. A change past these limits is
  refused with 409 `EnvironmentApiError` (`limit_reached`). The effective
  environment is checked against the same limits at delivery, after applying
  overrides and resolving external values.
- **No key.** A server without `ORCH_ENVIRONMENT_KEY` refuses a change that
  sets a value with 409 `EnvironmentApiError` (`encryption_key_missing`);
  it still lists and deletes entries and stores empty variables and external references. The web app then
  says how to set the key (README.md, "Encryption key").
- **Paste .env.** The browser reads the paste with `parseDotEnv` (a
  documented subset: comments, `export`, single and double quotes,
  multi-line double-quoted values, the last of a repeated name wins) and
  sends the result to the import route. Skipped lines are reported by
  number, never with their value.

**External references.** Project and organization writes accept either
`{ "value": "…" }` or
`{ "reference": { "provider": "vault" | "aws", "path": "app/build", "key": "password" } }`.
`path` is relative to the owning organization's UUID namespace. The server
adds that UUID as the first path segment. The operator sets the Vault
address and mount or AWS region on the server. An organization admin sets a
relative path and a field. Vault requires a key. AWS reads the whole
`SecretString` when the key is omitted and otherwise reads an exact
top-level JSON string field.

Only the effective references are fetched, when the runner asks for its
environment. The server caches successful reads in memory for up to 30
seconds, keyed by organization, provider, path and field. It keeps no
external value in Postgres and delivers the entire environment or an error.
See [external provider configuration](../apps/server/README.md#external-environment-providers).

**How values reach the sandbox.** Over HTTP, with the runner token, as a
git credential does (and for the same reasons: a runner command is stored
and resent, a frame is buffered and can be logged):

```
POST /api/runner/sessions/:sessionId/environment     (runnerEnvironmentPath)
Authorization: Bearer <runner token>

{ "requestId": "5d1e…00e1" }
```

```json
{ "requestId": "5d1e…00e1", "variables": [{ "name": "GZCTF_TOKEN", "value": "<the secret>" }] }
```

- Only a runner token opens the route, for a session attached to its
  sandbox (`not_found` otherwise, `session_closed` once it ended), answered
  with `Cache-Control: no-store`. The answer lists the set variables of the
  session's effective environment. A session without a project gets none. Errors are
  `RunnerEnvironmentError` bodies (`unauthorized` 401, `token_superseded`
  401, `insufficient_scope` 403: the route needs the `events` scope;
  `policy_violation` 403: the requested MCP declarations are outside the current allowlist;
  `not_found` 404, `session_closed` 410, `environment_limit` 409,
  `secret_unavailable` 502, `internal` 500). The provider's error body stays
  on the server side and is discarded.
- The runner asks once per session start, before the setup and the agent
  start (and again after a runner restart), waits 30 s per try, and tries 3
  times. It waits 1 s before the first retry and 2 s before the second.
  Policy is checked before any variable is opened or any external provider is called.
  A policy or quota error fails immediately. If delivery fails, the runner writes a fatal `agent.error`
  (`environment_unavailable`) and starts neither. So a running session
  keeps the values it started with; restarting the session picks up a
  change.
- **Redaction on both sides.** The runner registers every value with its
  `SecretRedactor` before it hands any to a process; the server registers
  sealed values it stores or serves, and on start the effective sealed
  values of live sessions. The server registers external values briefly
  during delivery. They are never published on the EventBus. A value shorter than 8 characters
  (`MIN_SECRET_LENGTH`) cannot be redacted (it would match ordinary text);
  the tab warns before saving one (`isRedactableEnvValue`).
- The runner keeps the values in memory only: never in `state.json`, an
  event, a log line or a command line. It passes them as environment to the
  agent's processes, the scripts and the command cues, never to its own
  process or git's credential helper.

A shared variable change commits with its `environment.variable_set` or
`environment.variable_delete` audit event. Each successful non-empty
delivery records `environment.delivered` before returning values. Its
sandbox and session identify the actor, and metadata contains the names
delivered and the subset inherited. `environment.delivery_failed` records
the failure code and, when available, the variable name. Audit metadata
contains neither values nor external paths.

### Cues

Reusable shortcuts of a project, shown in the composer's "+" menu
(`packages/protocol/src/cues.ts`): a `prompt` cue is sent to the agent as
the user's message, a `command` cue runs in the session's sandbox.

```json
{
  "id": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ec1",
  "projectId": "7c1d…",
  "name": "Run checks",
  "kind": "command",
  "body": "python3 tools/gzctf.py check",
  "description": null,
  "createdAt": "2026-12-11T18:05:00.000Z",
  "updatedAt": "2026-12-11T18:05:00.000Z"
}
```

- Fields: `name` (1 to 100 characters), `kind`, `body` (a prompt of up to
  20,000 characters, or a command of up to 4,000, `isValidCueBody`) and
  `description` (up to 500, or null). A body must contain non-whitespace
  text. The request keeps its original whitespace, including escaped spaces
  in shell commands. At most 50 cues per project
  (`limit_reached`). `GET /api/projects/:id/cues` lists them oldest first.
- **Running one.** `POST /api/sessions/:id/cues/:cueId/run` (202
  `CueRunAccepted`, `{ commandId, kind }`); the cue must belong to the
  session's project (404 otherwise). A prompt cue becomes a
  `session.prompt` with its body as the text and no source: the prompt
  path, unchanged, so it queues and shows as the user's message. A command
  cue becomes a `session.run_script` with the cue's name, command and a 30
  minute limit, recorded as a script run whose origin names the command and
  the cue. Either kind is refused (409 `CueApiError`) once a stop is
  requested or the session ends (`session_closed`). A command cue is also
  refused before its agent started (`session_not_ready`),
  while another command cue runs (`script_running`, from `runningScripts`),
  or when its runner did not announce `scripts` (`unsupported`).
- `POST /api/sessions/:id/scripts/:commandId/stop` stops a command cue
  that runs (`session.stop_script`; `script.finished` with `stopped`).
- The command cue's output is for the user: the agent does not read it.

## Automations

A project's prompts that run by themselves, under "Automations" in the
sidebar (`packages/protocol/src/scheduled-automations.ts` and
`automation-events.ts`; not the session toggles of "Session automation"):
on a cron schedule, or when an event happens (see "Event triggers"). Each
run creates a worker session of the project and sends it the prompt.

An automation has exactly one trigger: `schedule`, or `event`; the other
is null (`hasOneAutomationTrigger`). A request names one of them:
`CreateAutomationRequest` exactly one (400 otherwise), and
`UpdateAutomationRequest` at most one, which replaces the trigger (a
`schedule` makes it a scheduled automation, an `event` an event automation).

```json
{
  "id": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ea0",
  "projectId": "7c1d…",
  "name": "Nightly triage",
  "schedule": { "cron": "0 6 * * *", "timeZone": "Europe/Paris" },
  "event": null,
  "prompt": "Trie les issues ouvertes de la nuit et résume-les.",
  "agent": { "approvalMode": "auto" },
  "enabled": true,
  "nextRunAt": "2026-12-13T05:00:00.000Z",
  "lastRun": { "…": "an AutomationRun" },
  "createdAt": "2026-12-11T18:10:00.000Z",
  "updatedAt": "2026-12-11T18:10:00.000Z"
}
```

**Schedule.** A cron expression read in an IANA time zone (the browser
sends the user's). The subset (`parseCronExpression`): five fields, minute
(0-59), hour (0-23), day of month (1-31), month (1-12), day of week (0-7,
0 and 7 are Sunday); each a comma-separated list of `*`, `*/step`, `n`,
`a-b` or `a-b/step`; no value from two items (`1-5,3` and `0,7` are
refused, as the scheduler refuses them). Not accepted: seconds, names
(`MON`, `JAN`), `?`, `L`, `W`, `#`, `n/step`, macros (`@daily`), and an
expression that never runs (`0 0 31 2 *`). The cron expression must leave
at least 15 wall-clock minutes between fires, checked on its minutes and
hours with `cronMinIntervalMinutes`. Actual starts also require at least
`MIN_AUTOMATION_INTERVAL_MINUTES` elapsed minutes between them, including
when a time-zone transition or queue delay brings fires closer together.
Every expression of the subset is valid for pg-boss 12.41 (it reads cron
with `cron-parser` 5.10.7, checked over 20,000 random expressions with
identical fields), and means what it means there: with both the day of
month and the day of week restricted, a day matching either runs. Only a
literal `*` makes a day field unrestricted. A range like `0-6` remains
restricted even though it covers every weekday. The time zone is checked
with `Intl` (`TimeZoneSchema`), then by the scheduler, whose refusal is 422
`invalid_schedule`.

**Scheduling** is pg-boss on the server: one schedule per enabled
scheduled automation of a project that is not archived
(`schedule('automation.run', cron, { automationId }, { tz, key: automationId })`),
removed when it is disabled, deleted, given an event trigger, or its
project archived. A firing that finds its automation without a schedule
records nothing. `nextRunAt`
comes from the scheduler, as does `POST /api/automations/preview`, which
lists the next times of a schedule before it is saved (`SchedulePreview`,
up to 10, `previewSchedule`), so the editor shows when the schedule will fire.

**Limits.** 20 automations per project (`limit_reached`), a name of 1 to
100 characters, a prompt of up to 20,000.

### Event triggers

An event automation starts on events the server already observes, instead
of a schedule. Its trigger (`AutomationEventTrigger`):

```json
{
  "events": ["ci.failed", "pull_request.changes_requested"],
  "branchPattern": "orch/**",
  "providers": ["github"],
  "maxRunsPerHour": 4
}
```

| `events` item                    | Recorded when                                                                                                                                                                                                         | Event id                                                      |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `ci.failed`                      | a reading of a session's pull (or merge) request finds every check of its head commit finished, and some failed, and this result is not the last one stored (`pull_requests.ci_occurrence`: another head, or a rerun) | `ci.failed:<provider>:<repo>#<n>:<head>:<checks>`             |
| `ci.passed`                      | the same, every check passed                                                                                                                                                                                          | `ci.passed:<provider>:<repo>#<n>:<head>:<checks>`             |
| `pull_request.opened`            | a pull request is linked to the session (opened by the agent or the user, or found on its branch) while open or draft                                                                                                 | `pull_request.opened:<provider>:<repo>#<n>`                   |
| `pull_request.review_requested`  | it is ready for review: linked open (not a draft), or a draft marked ready                                                                                                                                            | `…review_requested:<provider>:<repo>#<n>:<head>:<updated>`    |
| `pull_request.changes_requested` | a review that requests changes appears (on the git host, or a built-in review)                                                                                                                                        | `…changes_requested:<provider>:<repo>#<n>:<review>#<episode>` |
| `pull_request.merged`            | it is merged (also when it is linked already merged)                                                                                                                                                                  | `pull_request.merged:<provider>:<repo>#<n>`                   |
| `session.finished`               | a worker session of the project reaches `stopped`                                                                                                                                                                     | `session.finished:<session>`                                  |
| `session.failed`                 | a worker session of the project reaches `failed` or `crashed`                                                                                                                                                         | `session.failed:<session>`                                    |
| `automation.run_failed`          | a run of an automation of the project becomes `failed` (`session_not_created`, `session_failed`, `turn_failed`), whoever reads it first (the tracker, an admission, or the deletion of its session)                   | `automation.run_failed:<run>`                                 |

`<repo>` is `owner/name` as the provider names it; an id longer than 400
characters has its scope replaced by its SHA-256. The last part names the
occurrence, the same at every reading of it, so a resync or a redelivery
finds the same id and a new occurrence gets a new one: `<checks>` is a
digest of the check runs' ids and the commit statuses' report times
(`checksOccurrence`: a rerun on the same head commit that fails again is
another event, even when it finished between two readings; whether a check
still ran is read from every check, not from the 200 a copy keeps; while
the server's identity may not read a check source, check runs or commit
statuses, the result is unknown: no CI event, and the last one stays),
`<updated>` the host's last change time, `<episode>` how many times the
review requested changes, counted per project and pull request
(`automation_review_states`): a reviewer who requests changes again after
an approval is another event (GitLab keeps one review per reviewer, with no
submission time), and a session that replaces a deleted one, or a second
session on the pull request, finds the same episode. The states are kept
whether or not an automation listens, and a reviewer a complete reading no
longer lists becomes `absent`: asked again, their request is a new one. "Review requested" is the
pull request becoming ready for review: the server does not read the
reviewers a pull request asks for.

**Filters.** An automation gets the events of its own project only (it
belongs to one). `branchPattern`, when set, must match the event's branch:
the pull request's source branch, or the session's branch
(`branchPatternMatches`: `*` matches any characters but `/`, `**` any
characters, every other character itself; at most 255 characters, no space,
at most two `*` in a row). `providers`, when not empty, must hold the
event's provider (`github`, `gitlab`): the pull request's, or that of the
session's pull request. An event without a branch (a run that failed before
creating its session) or a provider (a session without a pull request) does
not pass a filter that asks for one. `automationEventMatches` applies the
kind, branch and provider filters.

**Delivery.** The transaction that changes what an event is about (the
pull request copy, the session status, the run) records it, so it is
recorded exactly when its change commits:

1. it is kept only when an enabled event automation of its project lists
   its kind (an archived project's automations rest, as its schedules do),
   in `automation_events`, unique by project and id: the same
   event recorded again (a redelivered webhook, a resync, a retried job)
   does nothing, and two projects on one repository each keep theirs. The
   row keeps the automations that listened then (`listeners`);
2. a new row queues one `automation.event` job, which offers it to those
   automations only (one created while the job waited does not get it), in
   id order, under each one's row lock: an automation now disabled, one it
   no longer matches, or one whose own runs led to it, gets nothing;
3. an automation it matches records a receipt
   (`automation_event_deliveries`, unique per automation and event: a
   second delivery stops here) and a run with `trigger: "event"`, its
   `scheduledFor` the time the event was observed and `event` the event:
   `starting`, or `skipped` with `project_archived`, with
   `previous_run_active` while a manual or scheduled run of the automation
   is `starting` or `running`, or with `rate_limited` when the automation
   already started `maxRunsPerHour` runs in the last 60 minutes (1 to 20,
   default 4; counted over admitted starts kept on the automation, whatever
   the history keeps).

Event runs may overlap each other, never a manual or scheduled run: the
rate limit bounds them, and the minimum interval does not apply. A schedule
or manual run is still skipped while any run of the automation is
`starting` or `running`.

**Loops.** An automation never runs on an event its own runs led to. Each
event carries the chain of automations whose runs caused it: the session
an automation run created keeps the run's chain followed by the automation
(`automation_sessions`), every event about that session or its pull request
carries it, and the failure of a run carries the run's chain followed by its
automation. An event is never offered to an automation of its chain, so a
cycle (A's failure starts B, B's failure starts A) stops after one round.

**Variables.** A run an event started renders the prompt with the event's
details (`renderAutomationPrompt`), cut to 20,000 characters: each
`{{name}}` (spaces allowed inside the braces) of `AUTOMATION_PROMPT_VARIABLES`
becomes its value, on one line (control characters become spaces); a
variable the event has no value for becomes empty; any other `{{…}}` stays
as written. A value is never read again, so a pull request title holding
`{{…}}` stays text. A manual run sends the prompt as written. A prompt that
renders empty (only variables the event has no value for) fails the run
with `session_not_created` before any session is created: a runner refuses
an empty prompt.

| Variable                                                                                                      | Value                                                    |
| ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `event.kind`, `event.id`, `event.occurredAt`, `event.provider`, `event.branch`                                | the event                                                |
| `session.id`, `session.title`                                                                                 | the session it is about                                  |
| `pullRequest.number`, `pullRequest.url`, `pullRequest.title`, `pullRequest.headSha`, `pullRequest.baseBranch` | its pull request, or the session's                       |
| `checks.failing`                                                                                              | failing check names, comma-separated (`ci.failed`)       |
| `review.author`                                                                                               | who requested changes (`pull_request.changes_requested`) |
| `failedRun.automation`, `failedRun.reason`, `failedRun.message`                                               | the failed run (`automation.run_failed`)                 |

Titles, branch names, authors and check names come from the git host:
they are untrusted text inside the prompt.

**The run's event** (`AutomationEvent`, on `AutomationRun.event`; null for
the other triggers, and only then, `consistentAutomationRunTrigger`):

```json
{
  "id": "ci.failed:github:acme/widgets#12:2f0c1d3a8b9e4f5a6b7c8d9e0f1a2b3c4d5e6f7a",
  "kind": "ci.failed",
  "occurredAt": "2026-12-12T09:00:00.000Z",
  "provider": "github",
  "branch": "orch/fix-login/root",
  "session": { "id": "0190c6b2-…", "title": "Fix the login" },
  "pullRequest": {
    "number": 12,
    "url": "https://github.com/acme/widgets/pull/12",
    "title": "Fix the login",
    "headSha": "2f0c1d3a8b9e4f5a6b7c8d9e0f1a2b3c4d5e6f7a",
    "baseBranch": "main"
  },
  "failingChecks": ["build"],
  "review": null,
  "failedRun": null
}
```

The server keeps observed events and receipts 30 days
(`AUTOMATION_EVENT_RETENTION_DAYS`, the hourly `automations.retain` job):
a source records an event once, on a change of what it stored, so a
receipt only turns away a delivery that comes again within minutes.

### Runs

**A run** (`AutomationRun`): when the schedule fires (`trigger:
"schedule"`), on `POST /api/automations/:id/run` (`manual`, also for an
event automation), or for an event (`event`, see "Event triggers"), the
server:

1. skips a schedule or manual run when the project is archived
   (`project_archived`) or a run of the automation is still `starting` or
   `running` (`previous_run_active`): such runs never overlap, and a manual
   run then answers 409 `run_in_progress`. If a previous run is still `starting`
   with no pending launch job, mark it failed with `session_not_created`
   before checking for overlap. Under the same per-automation lock, compare
   the prospective start with the last admitted run's `startedAt` using
   `hasAutomationRunIntervalElapsed`. Between two scheduled runs, compare
   their starts at UTC minute precision so sub-minute pickup jitter does not
   skip an on-time firing. When either run is manual, compare the exact
   timestamps. If the interval has not elapsed,
   record `skipped` with `minimum_interval` and answer a manual request with
   409 `run_too_soon`. A skip leaves the last admitted start untouched, and
   pruning run history must preserve that timestamp. Otherwise reserve the
   new start by writing the `starting` run before releasing the lock;
2. creates a worker session of the project: named
   `sessionSlug(name)`, titled with the automation's name, its agent
   `resolveSessionAgent(automation.agent, project worker agent)`. When that
   fails (the sandbox limit, a driver unavailable) the run is `failed`,
   `session_not_created`, with the reason in `message`;
3. queues the prompt (rendered with the event's variables for an event
   run) with the source `automation` (`automationId`, `runId`, `name`; see
   "Prompt sources") and marks the run `running`;
4. follows the session (`automationRunOutcome(events, promptCommandId)`):
   the prompt's turn ending with `end_turn` gives `succeeded`; with
   `error`, `refusal` or `max_tokens`, `failed` (`turn_failed`); the turn
   cancelled, the prompt dropped or the session stopped first gives
   `cancelled` (`stopped`); a crash or a failure, `failed`
   (`session_failed`).

The session stays when the run ends: the user reads it, prompts it or stops
it like any worker. `consistentAutomationRun` checks that status, reason
and end agree; `sessionId` becomes null when the run's session is deleted,
and the run keeps parsing. `GET /api/automations/:id/runs` pages the history,
newest first (20 by default, 50 at most, `before` is the id of the last run
of the previous page); the server keeps the newest 200 runs per
automation. `Automation.lastRun` is the newest. Deleting an automation
deletes its runs, not their sessions.

## Artifacts

Files a session produced on purpose, under "Artifacts" in the sidebar
(`packages/protocol/src/artifacts.ts`). The agent saves one with the
runner's tool (it names a file of the workspace); the runner uploads the
bytes and writes `artifact.created`.

```json
{
  "id": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ef1",
  "name": "triage.md",
  "mediaType": "text/markdown",
  "size": 1834,
  "sha256": "9f2c…b4a3",
  "sessionId": "0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e81",
  "projectId": "7c1d…",
  "createdAt": "2026-12-12T06:00:12.000Z"
}
```

**Saving one (runner).** Over HTTP with the runner token, as an attachment
is downloaded, so 100 MiB never travel on the event socket:

```
POST /api/runner/sessions/:sessionId/artifacts?requestId=…&name=…&mediaType=…&sha256=…   (runnerArtifactUploadPath)
Authorization: Bearer <runner token>
Content-Type: application/octet-stream
Content-Length: 1834
```

- The query (`ArtifactUploadQuery`) names the file (`name`, a file name
  without path, 255 characters at most), its media type (lowercase
  `type/subtype`, the runner's guess from the extension, else
  `application/octet-stream`) and its SHA-256. `requestId` makes a retry
  safe: the same id from the same session answers the artifact already
  stored (200) instead of a second one.
- The server reads at most 100 MiB (`MAX_ARTIFACT_BYTES`), hashes while it
  stores the bytes in the BlobStore under a key it builds
  (`artifactBlobKey`: `sessions/<session>/artifacts/<artifact>`), redacts
  the name with its redactor, and answers 201 with the `Artifact`.
  Errors are `ArtifactUploadError` bodies: `unauthorized` 401,
  `token_superseded` 401, `insufficient_scope` 403 (the route needs the
  `events` scope), `not_found` 404, `session_closed` 410, `too_large` 413, `size_mismatch` 400 (the body
  is not its `Content-Length`), `digest_mismatch` 422, `limit_reached` 409
  (100 artifacts per session or a configured BlobStore object, session or
  store byte quota), `internal` 500. The runner tries a file 3
  times after `size_mismatch`, `digest_mismatch`, `internal` or a network
  error (`isRetryableArtifactUploadError`), gives each try 10 minutes, and
  runs 2 uploads at once at most; then the agent's tool fails.
- After the upload, the runner writes `artifact.created` with the
  reference the server answered. The server refuses the event (closing the
  connection, as for a runner-supplied blob key) when its `id` is not an
  artifact of the session, or its `size` or `sha256` differ from the row;
  the name and media type may differ only by redaction. The artifact's row
  is the truth. An upload is listed as soon as it succeeds, even if its event
  never arrives. After deletion, the server retains the upload metadata for
  delayed events and retries until the session is deleted.

**Reading them (browser).** `GET /api/artifacts` lists the user's
artifacts newest first, filtered by `projectId` (a project, or `none`) or
`sessionId` (`ArtifactListQuery`: 50 by default, 100 at most, `before` is
the id of the last one of the previous page). `GET
/api/artifacts/:id/content` answers the bytes with `Content-Type` the
artifact's media type, `Content-Disposition` from
`artifactContentDisposition` (always `attachment`, with an ASCII fallback
and the UTF-8 name), `X-Content-Type-Options: nosniff` and
`Content-Security-Policy: sandbox`: an HTML or SVG artifact never runs on
the app's origin. `DELETE /api/artifacts/:id` deletes one with its bytes;
deleting a session deletes its artifacts.

**Catalog.** `GET /api/artifact-catalog` includes readable artifacts from
the current organization's projects and readable project-less sessions.
It accepts optional `projectId` (or `none`), `sessionId`, `mediaType`
(an exact type or a family such as `image/*`), and `name` (a literal,
case-insensitive substring). All filters apply together. Authorization
and deletion checks run before paging, so a filter on an inaccessible
project or session returns no rows. Each row includes the project and
session display names. Results are ordered by creation time and id,
descending, with a default `limit` of 50 and a maximum of 100. Pass
`nextCursor` as `before` with the same filters to read the next page. A
null cursor marks the final page.

The browser uses the existing content route for image previews and
bounded plain-text excerpts of HTML, Markdown and other text. Its
download permission and isolation headers also apply to these requests.

## Data lifecycle

The account and organization **Data** settings pages use the schemas in
`packages/protocol/src/data-lifecycle.ts`. All lifecycle routes require a
login cookie. An organization owner sets retention and exports its data.
Account exports and scheduled account erasure apply to the caller.

### Retention

`PUT /api/organizations/:id/data/retention` replaces the organization's
policy with five values in whole days, from 1 to 36500, or `null` to
inherit the installation's default. A successful update returns 204. No
installation value caps a period: the organization's own period applies to
its data, longer or shorter than the default. `GET
/api/organizations/:id/data` gives the defaults an empty period inherits in
`retentionDefaults` (`attachmentHours`, `auditDays`, `usageDays`; 0 keeps).
Sessions and artifacts have no installation default: an empty period keeps
them.

| Field         | Age measured from      | Effect                                                                                                                                                                                                                                                                                                                                                        |
| ------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions`    | Last activity          | Removes whole terminal sessions and their events, pending commands and session-scoped data. The current project orchestrator and sessions with a live reviewer are kept.                                                                                                                                                                                      |
| `attachments` | Last use               | Removes expired files after every referencing session is gone. An attachment shared by several sessions is kept until its last reference is removed.                                                                                                                                                                                                          |
| `artifacts`   | Upload                 | Marks artifacts deleted and removes their bytes. The deletion marker preserves upload identity for duplicate requests and delayed events.                                                                                                                                                                                                                     |
| `audit`       | Event time             | Removes audit records past the organization's period, or the installation's default (`data.auditRetentionDays`, 0 keeps) when it sets none. An organization being erased shortens it.                                                                                                                                                                         |
| `usage`       | Report or request time | Removes usage snapshots and gateway request records. Gateway request records without an organization period follow the installation's default (`data.usageRetentionDays`); snapshots follow only the organization's period. Their recorded organization survives session pruning. Legacy records whose sessions had already been removed have personal scope. |

The installation's attachment default applies to files no organization
used, and to files an organization that sets no attachment period used.
Personal sessions have no organization retention. Jobs use the
Postgres clock. Session deletion cascades to the append-only event log as
a unit. Blob cleanup runs after the transaction releases references.
A file shared with a live session survives a shorter attachment limit.

### Installation data settings

`GET /api/settings/data` (`instance.policies.read`) returns
`InstallationDataSettings`: for each setting of the data area (the four
storage limits in bytes and the three retention defaults), its `value`, its
built-in `defaultValue` and its `source` (`default`, `environment`,
`imported` or `user`). `PUT /api/settings/data` (`instance.policies.manage`)
takes `InstallationDataUpdate`, some of those keys with a whole number or
`null` for the built-in default; a value outside its setting's range, or a
retention default above 100 years (36500 days, 876000 hours: what the sweeps
can apply), answers 400. It records one `settings.update` audit event and
returns the settings as they now stand. The limits apply from the next write.
Until the first import of the data area commits (a start whose import failed),
the server keeps the environment's values, except for a value saved in the
app, and the GET says `environment` for them; a reset (`null`) then stores
the built-in default as the administrator's value, so neither the
environment nor a later import applies. `auditMaximumDays`, in both
Data answers, is deprecated and always null; it stays one release for pages
loaded before the upgrade.

### Exports

Use `/api/auth/me/data` for account data or
`/api/organizations/:id/data` for organization data. A GET returns
`deleteAt`, `retention`, `auditMaximumDays` and the caller's recent
`exports`. `deleteAt` is the account erasure deadline and is null for
organization data. POST to `/exports` queues the archive and returns 202 with
its status. A retry in the same scope reuses a pending or ready request.
The worker writes a gzip-compressed tar archive from a consistent
Postgres snapshot. A ready archive expires after 24 hours.

The account archive includes its settings, memberships, usage, owned
sessions in projects it can still access, personal sessions,
attachments and audit records about the account or those sessions.
Personal archives include actor identities, IP addresses and user agents
only for the requester's own actions.
An organization archive includes the organization's settings, projects,
project sessions, attachments and audit records. Project orchestrator
conversations remain private to their creator. Session directories hold
the persisted events and prompt commands. Attachment and artifact
directories pair JSON metadata with stored bytes. IDs identify files
inside the archive and display filenames appear in metadata. Settings
include safe configuration fields. Password hashes, login tokens,
secret values, provider credential material and encrypted credential
records are excluded.

POST to `/exports/:exportId/link` once an export is ready. This returns a
signed URL expiring in at most 15 minutes. Its GET requires the same
logged-in requester and checks current organization rights. The first
successful GET consumes the archive before streaming it. A disconnected
download requires a new export. Link issuance and redemption are audited.

### Deletion

PUT to `/api/auth/me/data/deletion` with `{"confirm":true}` to schedule
account erasure in seven days, or DELETE to cancel before erasure starts.
Both return 204. The account remains usable during the grace period.
Repeating the request preserves its original deadline. The worker rechecks
that the organization retains an active owner and that an instance
administrator remains if other accounts exist. If those conditions change,
erasure waits for them to be restored.

Account erasure removes owned sessions, login and API tokens, personal
credentials and connections, invitations to the account, automation
definitions it created and its export archives. Shared projects stay with
the organization and the oldest surviving owner takes over the creator
reference. Attachments already contributed to a surviving session lose
the uploader relationship. Their bytes survive until the final reference
disappears. Sandbox compute, workspace volumes and CLI credential volumes
are removed through durable cleanup requests. Revocable provider repository
tokens are handed to the existing revocation worker.

Audit rows about a deleted account retain their timestamp, action, outcome,
target kind, event ID and opaque organization ID. Erasure clears actor IDs
and labels, target IDs, IP addresses, user agents, metadata and deduplication
keys on those rows. A deletion completion row has no target ID. Audit rows
follow their applicable retention policy. Erasure concerns live application
data. Backups and copies already downloaded follow their own retention.
Removing all organization data requires removing the deployment.

## Audit log

An append-only record of the security-relevant actions of the instance,
read by admins (`packages/protocol/src/audit.ts`). Stored in Postgres
(`audit_events`); the API answers each event as an `AuditEvent`:

```json
{
  "id": "4182",
  "occurredAt": "2026-12-13T08:12:40.118Z",
  "organizationId": null,
  "actor": { "kind": "user", "userId": "0190c6b2-…", "label": "you@example.com" },
  "action": "environment.variable_set",
  "target": { "kind": "project", "id": "7c1d…" },
  "outcome": "success",
  "ip": "203.0.113.7",
  "userAgent": "Mozilla/5.0 …",
  "metadata": { "name": "GZCTF_TOKEN", "created": true }
}
```

- `id`: a decimal integer that grows with each event; the list's cursor.
- `organizationId`: the organization of the event's target when known.
  Instance-wide and historical unscoped events keep a null value.
- `actor`: `user` (its id and its email at the time), `system` (the
  retention job, or an operator's `reset-admin-password` command), `runner`
  (the sandbox of the runner token, and the session the request named) or
  `anonymous` (no account or token the server knows: a refused login, an
  unknown runner token).
- `outcome`: `success`; `denied` (refused for who asked: wrong
  credentials, a refused token, a missing right, a quota; HTTP 401, 403 and
  429); `failure` (any other refusal or error).
- `ip` and `userAgent`: for HTTP actions. The address is the socket's, or
  `X-Real-IP` from a peer in `ORCH_TRUSTED_PROXIES`, as for login quotas.
  The user agent is redacted and cut to 512 characters.
- `action` and `target.kind` are read as any short string, so a client
  keeps parsing a newer server's events and shows an unknown one by its
  code. The filters take only the values below.

**Actions.**

| Action                                  | Actor              | Target                      | Metadata                                                                                                                                                     |
| --------------------------------------- | ------------------ | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `auth.login`                            | user / anonymous   | user (null when refused)    | refused: `email`, `reason` (`invalid_credentials`, `throttled`)                                                                                              |
| `auth.logout`                           | user               | user                        |                                                                                                                                                              |
| `auth.password_reset`                   | system             | user (null when unknown)    | `email`, `revokedSessions`; refused: `reason`                                                                                                                |
| `auth.setup`                            | user / anonymous   | instance                    | `email`, `adminId`; refused: `status`                                                                                                                        |
| `auth.profile_update`                   | user               | user                        | `field` (`displayName` or `avatar`)                                                                                                                          |
| `project.create`                        | user               | project                     | `name`, `repoUrl` (origin and path: no query or fragment)                                                                                                    |
| `project.rename`                        | user               | project                     | `name`, `previousName`                                                                                                                                       |
| `project.archive`, `project.unarchive`  | user               | project                     |                                                                                                                                                              |
| `project.settings_update`               | user               | project                     | `sections` (`agents.worker`, `scripts.setup`…, never their content)                                                                                          |
| `project.update`                        | user               | project                     | `fields`, and the default branch, branch prefix, colour, initial                                                                                             |
| `session.config_update`                 | user               | session                     | `fields`, and the model, effort, approval mode                                                                                                               |
| `session.collaborator_add`              | user               | session                     | `userId`, `role` (`collaborator`), and the status and code when refused                                                                                      |
| `session.collaborator_remove`           | user               | session                     | `userId`, `role` (`collaborator`), and the status and code when refused                                                                                      |
| `permission.approve`, `permission.deny` | user               | session                     | `requestId`, queued `optionId`, `submitted`, `channel` (`web` or `slack`), and Slack's `channelId`. The action is the decision queued.                       |
| `environment.variable_set`              | user               | project or organization     | `name`, `created` for project writes                                                                                                                         |
| `environment.variable_delete`           | user or system     | project or organization     | `name`, or `names` in legacy organization erasure records                                                                                                    |
| `environment.import`                    | user               | project                     | `names`                                                                                                                                                      |
| `environment.delivered`                 | runner             | sandbox                     | `names`, `inheritedNames`                                                                                                                                    |
| `environment.delivery_failed`           | runner             | sandbox                     | `reason`, `name` when known                                                                                                                                  |
| `agent_credential.issue`                | runner             | session                     | `requestId`, `issued`; refused: `code`                                                                                                                       |
| `git_credential.issue`                  | runner             | session                     | `requestId`, `operation`, then `expiresAt` on success or `code` on refusal                                                                                   |
| `git_credential.revoke`                 | system             | session                     | `issuanceId`, `connectionId`, `reason`, `disposition`                                                                                                        |
| `source_control.connection_create`      | user / anonymous   | source_control_connection   | `provider`, `result`, the App's name and id, the base URL                                                                                                    |
| `source_control.connection_install`     | user / anonymous   | source_control_connection   | `provider`, `result` (`installed` once the provider reports an installation, `install_requested`, `authorized`, or the error or the reason the check stored) |
| `source_control.connection_remove`      | user               | source_control_connection   |                                                                                                                                                              |
| `automation.create`                     | user               | automation                  | `projectId`                                                                                                                                                  |
| `automation.update`                     | user               | automation                  | `fields` (never the prompt)                                                                                                                                  |
| `automation.delete`                     | user               | automation                  |                                                                                                                                                              |
| `runner.token_refused`                  | runner / anonymous | sandbox (null when unknown) | `scope`, `code` (the runner token refusal), `reason`                                                                                                         |
| `attachment.delete`                     | user               | attachment                  |                                                                                                                                                              |
| `audit.export`                          | user               | audit_log                   | `format` and the filters                                                                                                                                     |
| `audit.prune`                           | system             | audit_log                   | `deleted`, `retentionDays`, `newestDeleted`                                                                                                                  |
| `settings.environment_import`           | system             | instance                    | `settings` (keys), `variables` (the environment variables they were taken from); never a value                                                               |
| `settings.update`                       | user               | instance                    | recorded by the route that saves an installation setting                                                                                                     |

### Merge train route coverage

The table includes mutating routes introduced or changed by the merge train.
Route templates start at `/api`. For chat settings, `{scope}` is empty for
account settings or `/projects/:id` for project settings.

| PR   | Method and route                                                                                  | Audit action or exception                                                                                                  |
| ---- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| #108 | `PUT /api/projects/:id/issue-tracker`                                                             | `issue_tracker.set`                                                                                                        |
| #108 | `DELETE /api/projects/:id/issue-tracker`                                                          | `issue_tracker.remove`                                                                                                     |
| #108 | `POST /api/sessions`                                                                              | `session.create`, with a flag for issue-linked creation                                                                    |
| #109 | `PATCH /api/projects/:id`                                                                         | `project.settings_update` with changed sandbox image section names                                                         |
| #109 | `PUT /api/projects/:id/sandbox-registry/:registry`                                                | `project.registry_login_set`                                                                                               |
| #109 | `DELETE /api/projects/:id/sandbox-registry/:registry`                                             | `project.registry_login_remove`                                                                                            |
| #110 | `POST /api/projects/:id/automations`, `PATCH /api/automations/:id`, `DELETE /api/automations/:id` | `automation.create`, `automation.update`, `automation.delete`                                                              |
| #110 | `POST /api/automations/:id/run`                                                                   | `automation.run`                                                                                                           |
| #110 | `POST /api/automations/preview`                                                                   | Exception. Calculates a schedule without changing an automation.                                                           |
| #111 | `POST /api/projects/:id/orchestrator`                                                             | `orchestrator.ensure`                                                                                                      |
| #111 | `POST /api/projects/:id/orchestrator/open`                                                        | `orchestrator.open`                                                                                                        |
| #111 | `POST /api/projects/:id/orchestrator/clear`                                                       | `orchestrator.clear`                                                                                                       |
| #112 | `PUT /api{scope}/notifications/chat/:provider`                                                    | `chat_destination.set`                                                                                                     |
| #112 | `DELETE /api{scope}/notifications/chat/:provider`                                                 | `chat_destination.remove`                                                                                                  |
| #112 | `POST /api{scope}/notifications/chat/:provider/test`                                              | `chat_destination.test`                                                                                                    |
| #112 | `POST /api/webhooks/slack/interactions`                                                           | `permission.approve` or `permission.deny`, attributed to the linked account                                                |
| #113 | `POST /api/auth/sso/:slug/start`                                                                  | Exception. Creates an expiring flow.                                                                                       |
| #113 | `GET /api/auth/sso/:slug/callback`                                                                | `sso.login` for completed sign-ins and refusals of known flows                                                             |
| #113 | `POST /api/sso/providers`                                                                         | `sso.provider_create`                                                                                                      |
| #113 | `PATCH /api/sso/providers/:id`                                                                    | `sso.provider_update`                                                                                                      |
| #113 | `DELETE /api/sso/providers/:id`                                                                   | `sso.provider_remove`                                                                                                      |
| #118 | `POST /api/auth/tokens`                                                                           | `personal_token.create`                                                                                                    |
| #118 | `DELETE /api/auth/tokens/:id`                                                                     | `personal_token.revoke`                                                                                                    |
| #118 | `POST /api/projects/:id/webhooks`                                                                 | `webhook.create`                                                                                                           |
| #118 | `PATCH /api/projects/:id/webhooks/:hookId`                                                        | `webhook.update`                                                                                                           |
| #118 | `DELETE /api/projects/:id/webhooks/:hookId`                                                       | `webhook.remove`                                                                                                           |
| #118 | `POST /api/projects/:id/webhooks/:hookId/test`                                                    | `webhook.test`                                                                                                             |
| #119 | `PUT /api/settings/model-routing`                                                                 | `model_routing.update`                                                                                                     |
| #104 | `POST /api/sessions/:id/browser/commands`                                                         | Exception. Drives the already authorized session's browser. The workspace endpoints changed by this PR read session state. |

PRs #104 and #110 introduced no controller routes. The table covers the
existing browser and automation writes affected by their changes.

New audit actions also cover organization changes and member removals and
role changes (`organization.*`), invitation creation, revocation and
redemption (`organization.invitation_*`), repository grants
(`repository_grant.*`), connection checks
(`source_control.connection_check`), cue settings (`cue.*`), browser push
subscriptions (`push.subscription_*`), and agent account changes and sign-in
results (`agent_account.*`). The organization guard records
`access.denied` for protected writes without a more specific refusal action.
That fallback keeps the resource and its organization when available, with
the route template, status and error code.

The controller parity test checks registered handlers and requires a reason
for each exception. Registry logins record the registry host. Tracker and
webhook settings record field names and resource identifiers. Identity
provider, push and chat settings omit destinations, URLs, credential values
and request bodies. Personal token creation records its name, scopes and ID.

An action that fails records its outcome with `status` (the HTTP status)
and, when the error body has one, `code`; never the error's message.

**What metadata never holds.** A secret: environment variables by name,
never by value; settings and automations by the names of what changed;
permission answers by id. On top of that, the server redacts every value
its redactor knows (keys included), replaces the value of a key that names
a credential (`isSecretAuditMetadataKey`: `password`, `token`, `secret`,
`private…`, `credential`, `cookie`, `authorization`, `value`), and bounds
the object (32 entries, flat values or lists of strings, 1024 characters
per string).

**When an event is written.** After its action, in its own statement. An
event that cannot be written never fails its action: the server logs the
loss as an error (`audit event not recorded`). A server that stops between
the action and its event loses the event. Two actions fail closed: an
export is refused (503 `unavailable`) when its own event cannot be
written, and the retention job's deletion and its `audit.prune` event
commit together. Actions anyone can repeat are recorded once a minute for
the same key, built on the login quota's address bucket (an IPv4 address,
or an IPv6 /64), never on what the request chose: a throttled login (the
bucket alone, whatever the email), a refused setup (bucket, status), a
refused runner token (bucket, sandbox, code, scope), a refused GitHub or
GitLab callback for a known connection (bucket, connection, result: a
refused state stays usable, and the setup URL is public). A GitHub or GitLab callback is recorded only when its state names a flow.

**Storage.** `audit_events` refuses truncation. Retention can delete
rows in its transaction (`orch.audit_prune`). The erasure transaction
may clear identifying fields through the constrained
`orch.audit_anonymize` exception (see "Data lifecycle").
Data › Retention › Audit log (`data.auditRetentionDays`; 0, every event
kept, by default) sets how long an event stays: the hourly `audit.retain` job deletes older ones in
batches. Actor, target and organization ids are not foreign keys: an event
outlives what it names.

**Routes.** Organization admins see events for the requested or current
organization. The instance admin can read the entire log or select an
organization. Refusals use `AuditApiError` with 403 `admin_required`.
Answers carry `Cache-Control: no-store`.

```
GET /api/audit/events?from=&to=&actorKind=&actorId=&action=&targetKind=&targetId=&outcome=&organizationId=&limit=&cursor=
GET /api/audit/events/export?format=csv|jsonl&<the same filters>
```

- Filters (`AuditEventFilterSchema`) combine with "and"; an empty value
  reads as absent. `from` is inclusive, `to` exclusive (ISO timestamps,
  `from` before `to`). `actorId` is a user id or a runner's sandbox id.
  `action` and `outcome` take one value, a repeated key or a
  comma-separated list. `targetId` needs `targetKind`.
- The list (`AuditEventPage`) is newest first: `limit` 50 by default, 200
  at most; `nextCursor` is the `cursor` of the next (older) page, null on
  the last one.
- The export streams every event that matches, newest first, as an
  attachment (`audit-log-<time>.csv` or `.jsonl`, `X-Content-Type-Options:
nosniff`). JSON lines: one `AuditEvent` per line. CSV
  (`text/csv; charset=utf-8`, CRLF): the header `AUDIT_CSV_COLUMNS`
  (`id, occurred_at, organization_id, actor_kind, actor_id, actor_label,
actor_session_id, action, target_kind, target_id, outcome, ip,
user_agent, metadata`), metadata as JSON; a cell a spreadsheet would run
  as a formula (it starts with `=`, `+`, `-`, `@`, a tab or a carriage
  return) is prefixed with `'` and quoted.
- The web app's page is `/settings/audit-log`
  (`AUDIT_LOG_SETTINGS_PAGE_PATH`), in the instance settings.

## Dev-server preview

The signed-in app lists discovered ports with
`GET /api/sessions/:id/preview/ports` (returns `{ ports: number[] }`).
`POST /api/sessions/:id/preview/grants` takes `{ port: number }` and returns
`{ url: string }` for a reported port. Listing uses `session.read`.
Grant issuance and traffic on the dedicated origin require
`session.preview`. Project previews require the organization member role
or higher and access to the project. Personal session previews require
ownership. The URL opens on the dedicated preview origin. Its
`GET /.well-known/orch-preview-grant?grant=…` exchanges the
one-time grant for a scoped browser cookie and redirects to `/`. The
remaining paths (including WebSocket upgrades) are authorized with that
cookie and the session's current access. See [Preview](preview.md) for
deployment and the threat model.

A runner with Linux listener discovery announces `preview` in `hello`.
A compatible server sets `welcome.preview: true`. The runner then sends
`preview.ports { ports }` on connect and whenever the full sorted snapshot
changes. An empty snapshot removes the previous ports. The server stores
only the snapshot for the current connection.

Each accepted browser request is a live stream on the existing runner
WebSocket. A server sends `preview.open` with a fresh `streamId`, the
`sessionId`, `port`, HTTP `method`, origin-form `path`, header pairs and
`body` and `upgrade` flags. An HTTP runner sends `preview.ready` after
preparing its upstream request. The runner returns final
`preview.headers { streamId, status, headers }`. A 101 starts the raw
WebSocket byte stream.

Either side sends `preview.data { streamId, data }` (base64, up to 16 KiB
decoded), and waits for `preview.ack { streamId }` before reading and
sending the next chunk. The receiver acknowledges after writing to the local
stream. `preview.end { streamId }` ends a direction.
`preview.abort { streamId, reason }` ends both directions. Streams are tied
to one connection, are never persisted or replayed, and close on disconnect.

## Idle sandbox sleep and wake

A project can set `settings.sandboxIdleStopMinutes` through the existing
project settings PATCH. A number is the timeout in minutes, zero disables
idle stops, and null inherits the installation's value
(`sandboxes.idleStopMinutes`, Settings › Sandboxes › Stop when idle; zero by
default).

The session remains ready while its sandbox sleeps. Session detail reports
the sandbox as `idle_stopping`, `sleeping`, `waking`, `starting`, or
`wake_failed` during the transition. A wake failure includes a redacted
`statusReason`. Clients can keep the composer available while compute is
starting. Authorized workspace and browser requests request wake-up. The
existing live request is retried once the runner becomes available.

- A runner advertises `sandbox.sleep` in its hello. The server sends a
  `sandbox.sleep` command with the normal session and command IDs. The runner
  rejects it when a turn, pending prompt, script, background task, workspace
  or browser request, or active viewer still needs the sandbox.
- On acceptance the runner closes the agent and browser, appends the single
  `session.sleeping {commandId}` event to its durable buffer, and acknowledges
  the command. The server uses the committed, ordered event as its proof that
  it can stop and remove compute. The workspace volume stays mounted on the
  replacement container or Pod. The outstanding command receipts and
  event sequence carry over.
- The replacement runner receives a new token and an
  `ORCH_SANDBOX_WAKE_ATTEMPT` ID. It restores the driver conversation and emits
  `session.resume_result {attemptId, error}` with a null error on success.
  The server uses the result for that specific attempt to release the pending
  command outbox or expose a retryable wake failure.

See [Idle sandboxes](sandbox-idle.md) for the idle policy and operational behavior.

## Admin sandboxes

The settings page `/settings/sandboxes` lists every live sandbox of the
organizations an administrator governs, with live CPU and memory, and lets
them suspend, wake or stop selected sandboxes. Schemas:
`packages/protocol/src/sandbox-admin.ts`.

- `GET /api/admin/sandboxes?state=running|paused|all&location=&organizationId=`
  (`sandboxes.read`, resolver `audit_filter`): the instance admin lists every
  organization without `organizationId`; an organization admin lists the
  current organization (another `organizationId` answers 404; no
  organization or another role answers 403 `admin_required`). `running`
  covers `provisioning`, `starting`, `running` and `stopping`; `paused`
  covers `idle_stopping`, `sleeping`, `waking` and `wake_failed`; ended
  sandboxes are never listed. A project-less session's sandbox is listed under the
  organization of its session's agent account
  (`agent_account_organization_id`); another account's project-less or
  orchestrator session shows as `Private session`. Rows (at most 1000, newest
  first) carry the oldest live session (title, branch, driver, approval
  mode, owner), the repository, the location (`<provider>:<host>`: the
  Docker engine or Kubernetes namespace), the granted CPU and memory, the
  latest `resources.usage` sample while the compute runs, egress (the
  server's mode, and in `restricted` mode the allowlist size: the
  installation's rules, the project's allowed hosts within policy and the
  repository host), isolation (container or pod, and the profile the current
  settings and policy select, shown as "Policy profile": a running sandbox
  keeps the profile it started with, which the server does not record), Docker access (always none) and the number of
  environment variables served to the sandbox (never names or values). The
  answer also has the counts per state, the locations with their running
  count, and whether the provider answered one bounded probe within 3
  seconds (Docker `GET /_ping`; Kubernetes one Pod list with `limit=1`),
  never a scan of the sandboxes.
- `POST /api/organizations/:id/sandboxes/:sandboxId/sleep|wake|stop`
  (`reset`: below)
  (`sandboxes.manage`, resolver `organization`), body `{}`, answer 204. The
  sandbox must be a live sandbox of a project of that organization (else
  404). `sleep` sends the idle path's `sandbox.sleep` barrier over every
  live session at once (409 `busy` while a session is not ready or a command
  is pending, `unsupported` without a connected runner announcing
  `sandbox.sleep` or a workspace volume, `not_running` otherwise); the
  runner still refuses a busy sandbox, which then returns to `running`.
  `wake` records sandbox-wide activity (no accessing session), and the
  monitor's next pass wakes the sandbox within the usual quotas through any
  session it can resume (not ended, not stopping, no detach request), even
  if the sleep barrier's session stopped meanwhile (409 `not_sleeping`, also
  when no session can be resumed). `stop` stops every live session as
  `POST /api/sessions/:id/stop` does, in one transaction holding the sandbox
  lock a shared-session join takes: a concurrent join either commits first
  and is stopped too, or finds its source stopping (409 `not_running` when
  all are already stopping). Each call is audited (`sandbox.sleep`, `sandbox.wake`,
  `sandbox.stop`, target `sandbox`, metadata `via: admin`), refusals with
  outcome `denied`.

`POST /api/organizations/:id/sandboxes/:sandboxId/reset` (same rule, body
`{}`, answer 204) resets a sandbox to a clean image, from `running`,
`sleeping` or `wake_failed`. One transaction, under the sandbox-capacity
lock and the sandbox and runner-token locks, commits the whole intent and
deletes nothing: each live session gets a `session.recovering` event whose
message names the administrator ("The sandbox was reset to a clean image by
…"), its pending commands (queued prompts included) are cancelled, and a new
`session.attach` without `recovery` is queued at its next sequence number, so
the new runner clones the repository and runs Setup again; the sandbox moves
to a new generation in `provisioning` (every runner token of the old one is
refused) with a `sandbox.reset` job (its own queue, so a server that does not
know resets never claims it; provisioning reconciliation counts it as
pending). That job removes the
container and workspace volume (the agent's credential volume stays), retried
like any provisioning attempt, then starts the sandbox from its image; a
crash at any point leaves the job to run again. When removal fails on the
last attempt, the sandbox fails with the reason. Refusals: 409 `busy` while
the sandbox is in another state, a session is stopping, or a handoff,
transfer or continuation is open; 409 `not_running` without
a live session; 429 `quota` when a suspended sandbox would exceed a
limit of Settings › Sandboxes › Running at once by starting again (the wake
checks). Audited as
`sandbox.reset`. The conversation history stays in Postgres; uncommitted and
unpushed work in the sandbox is lost. A running turn ends with its container.

A shared sandbox (workers joined it) resets too, when its runner announced
`workspace.seed` (otherwise 409 `shared_workspace`, before anything
changes: an older image would fail its linked sessions). The replacement
starts from the same image; a project image given by tag is trusted only on
Docker, which verifies it against the installed official base, and must be
pinned by digest on other providers (else 409 `shared_workspace`). Joined workers work
in linked worktrees of the common checkout, which the fresh workspace does
not have. Every session keeps its kind of attach, and the runner prepares
workspaces one at a time: whichever session prepares first clones the common
checkout (a linked session included), and the others reuse it, so no single
session is needed to seed it. If that clone fails, the session that cloned
reports the git error, and each later linked session fails once at once with
"could not be cloned; the session that cloned it first reports why", until
another clone of the checkout succeeds. A clone cancelled because its session
stopped is not a failure: the next session clones.

The list's `changesFor` (comma-separated sandbox ids, at most 100) fills
`unpushedChanges` for those rows: true when one of the sandbox's live
sessions wrote `files.changed` after its last `branch.pushed`. It is also
omitted (unknown) when a live session has no Git checkout (no repository URL
or snapshot), as no turn reports `files.changed` there. Other rows, and lists
without it, omit it. Those rows also list `sessions`, every live
session of the sandbox (title and owner, oldest first), which the reset
confirmation shows as the sessions that lose their workspace; another
account's orchestrator conversation has the title `Private session`, as only
its owner reads it (the row's `session` follows the same rule). The reset
confirmation asks for its rows and requires typing `reset` when one is true
or the check fails.

### Sandbox settings

The settings page `/settings/organization/sandboxes`
(`SANDBOX_SETTINGS_PAGE_PATH`) shows the installation's sandbox settings
(`sandboxes.*` in the settings store, `docs/settings-store.md`) next to the
size tiers of the organization's policy. Schemas:
`packages/protocol/src/sandbox-settings.ts`.

- `GET /api/settings/sandboxes` (`sandboxes.read`, resolver `audit_filter`):
  a `SandboxSettingsView`: each setting's value, its origin (`default`,
  `imported` from its environment variable at the upgrade, `user` saved on
  the page, or `environment` while a failed import left the environment's
  copy) and the variable it replaced, the resolved ceiling (the largest
  sandbox, or the starting size when none is set), the provider's name, and
  `canManage`, true for the instance admin.
- `PUT /api/settings/sandboxes` (`instance.policies.manage`, resolver
  `instance`), body `SandboxSettingsUpdate` (the settings to change, others
  kept): saves the changed values with the origin `user`, records one
  `settings.update` audit event naming them, and answers the
  `SandboxSettingsView`. A save changes the server's values and leaves the
  workspace policy alone, unless it lists in `fold` the settings
  (`sandboxes.isolation`, `sandboxes.imageRegistries`,
  `sandboxes.dockerfileBuilds`, `sandboxes.pidsLimit`) whose policy
  refinement it also removes, so the value saved is the value in effect
  (the page sends it for the control it saves, and says before saving when
  that is looser than the policy). A fold carries `expected`, the
  refinements the page showed: checked under the policy lock, a policy
  changed since answers 409 `sandbox_policy_changed` (the page reloads).
  `removePolicyPidsLimit: true` removes the policy's process cap without
  setting the server's (on Kubernetes, which cannot enforce one).
  `diskBytes` (null removes it) sets the
  policy's disk cap; a provider that cannot enforce one answers 400
  `sandbox_disk_cap_unsupported` to a value. The settings and the policy
  part are written in one transaction, through the policy's own save (its
  locks and checks; the size tiers are only checked when they change), with
  `settings.update` naming the settings and the policy fields and
  `organization.policy_update` the policy fields: a refused save changes
  neither. A largest sandbox below the starting
  size answers 400 `sandbox_settings_invalid`. Hardened isolation the provider cannot run
  answers 400 `sandbox_isolation_unsupported`: Docker's prerequisite check
  (seccomp) fails, or on Kubernetes `ORCH_KUBERNETES_POD_PIDS_LIMIT` is unset
  or above the processes of one sandbox (checked when isolation or processes
  change). On Kubernetes, a starting CPU below 0.001 vCPU (one millicore)
  answers 400 `sandbox_settings_invalid`. Every server reads the store at each use,
  so a value applies without a restart; the job workers' concurrency
  (provisioning and stops) follows it at the next start.
  Until the import has marked the `sandboxes` area, a setting that has no
  row saved in the app or imported keeps the environment's value (origin
  `environment`), never the default.
  `policy` gives what the workspace policy adds on top
  (`requireHardenedSandbox`, `allowedImageRegistries`,
  `allowDockerfileBuilds`, and the caps `pidsLimit` and `diskBytes` of
  `sandboxResources`), and `disk` whether the provider enforces a disk cap
  (`capped`, Kubernetes with volume quotas) and the volume that bounds it.
  The settings and the policy are read in one snapshot. The page shows the
  value in effect of each control
  (`effectiveSandboxControls`: the rule provisioning enforces).
  The limits of Running at once (`sandboxes.runningTotal`,
  `sandboxes.runningPerPerson`, `sandboxes.runningPerProject`,
  `sandboxes.sessionsTotal`, `sandboxes.sessionsPerPerson`; null: no limit)
  never had a variable (`variables` gives null): they moved from the budgets
  and the policy, as `imported` rows, and count across the installation. A
  refusal is 429 `quota_exhausted` with `scope` (`organization` for a total,
  `member`, `project`), `resource` and `limit`, and a message naming the page.
- `PUT /api/organizations/:id/policies/sandbox-size`
  (`organization.policies.manage`, resolver `organization`), body
  `SandboxSizeUpdate` (`default`, `autoApproveMax`, `approvalMax`; a tier
  or resource left out inherits): replaces only the three size tiers of the
  policy as stored when the save runs, so a field another administrator
  changed meanwhile, and the disk and process caps, are kept. Same checks
  as the policy route (tier order, server limit, wake floor), audited as
  `organization.policy_update` with `policyFields: ['sandboxResources']`;
  answers the `PolicySettings`.

## Sandbox resource requests

Migration `0059-resource-requests` stores requests and the granted sandbox limits.
Migration `0922-sandbox-resource-tiers` adds `tiers`, the tiers in force at
submission, and moves the CPU and memory policy values into tiers.

The agent calls `orch-resources` in the sandbox. The command uses the local
runner tool socket. Only the runner sends the sandbox bearer credential to
the server.

- `GET /api/runner/sessions/:sessionId/resources` returns the sandbox's
  last granted `limits` (CPU cores and memory bytes) and `request: null`.
  Adding `?requestId=<uuid>` returns that session's request, including its
  state, reason, expiry and timeline anchor. Routes require the current
  sandbox generation's runner token with the `events` scope.
- `POST /api/runner/sessions/:sessionId/resources` accepts
  `{ id, cpus, memoryBytes, reason? }` and returns the same status shape.
  The client supplies a UUID and reuses it when retrying the submission.
  One request can wait for approval or application per sandbox. While that
  request is in flight, a submission from the same session and sandbox
  generation with the same CPU and memory returns the original receipt.
  Poll the request ID in the receipt. With no request in flight, a request
  matching the current grant and policy bounds receives an immediate
  `approved` receipt without a provider call or new owner notification.
- `POST /api/sessions/:id/resource-requests/:requestId` accepts
  `{ decision: "approve" | "deny" }` from a session writer or an admin or
  owner of the session's organization and returns the updated request. The
  audit entry records the approver and `decidedAs`. A repeated answer
  returns the saved state.
- Session details and their SSE `status` snapshots include optional
  `sandbox.computeLimits` and `resourceRequests` (the latest 50). Each card
  carries `afterSeq`, the last persisted session event when the request was
  recorded, and `tiers` (`autoApproveMax`, `approvalMax`; null before the
  tiers were recorded). Resource cards use the status snapshot, so the runner keeps
  ownership of its event sequence.

Requests start in `applying` up to the automatic approval maximum and in
`pending` up to the approval maximum. Above it they are `denied`, with a
message naming the tier, its value and the scope that set it. The approval
maximum applies to every grant. The terminal states are `approved`,
`denied`, `expired` and `failed`. A request still applying 15 minutes after
submission becomes `failed`. For Kubernetes, `approved` means the API
accepted the change. The request message identifies when application by the
node is asynchronous. A `resource_requested` notification links to the
session and is marked read when the request is settled.

See [Sandbox resource requests](sandbox-resources.md) for policy precedence
and provider behavior.

## Organization jobs

`GET /api/organizations/:id/jobs` (`organization.jobs.read`, every member)
lists what the organization's agents are doing now, as `AgentJobs`: rows in
the groups `running` (turns in progress), `waiting` (permission prompts,
questions to the user, pending resource requests, pending merge requests of a
person or of the agent in `ask` mode), `queued` (prompts the
runner accepted whose turn has not started), `scheduled` (automation runs in
progress and runs due within the hour) and `review` (reviews requested or
running), newest first. Session rows use the session read predicate, so an
admin does not see another member's orchestrator conversation; automation
rows need project read access. Each group is one query over a partial index
(migration `0928-agent-jobs-indexes`), cut at `AGENT_JOBS_GROUP_LIMIT` rows
(`truncated` names the cut groups). Queued prompts are read only for the
running and waiting sessions already selected, through the
`(session_id, seq)` primary key, from the start of the previous turn (at most
50 prompts per session); a prompt queued before the previous turn started and
still waiting is not listed.

Merge request and review rows carry `pullRequestNumber`; the web opens a merge
request at `/sessions/:sessionId/pull/:number`, where it is approved or
declined. The summary's `waiting` count includes pending merge requests.

Each row carries `actions`, the existing routes the caller may use:
`stopTurn` (`POST /api/sessions/:id/cancel`), `cancelPrompt`
(`DELETE /api/sessions/:id/prompts/:commandId`) and `pauseAutomation`
(`PATCH /api/automations/:id` with `{ "enabled": false }`). The routes keep
their own checks.

`GET /api/organizations/:id/jobs/summary` returns `{ running, waiting }` for
the sidebar count. The web refreshes both every 5 seconds while the tab is
visible.

## Merging a pull request

Migration `0930-merge-requests` stores merge
requests. Schemas: `packages/protocol/src/merge-requests.ts`. Server:
`apps/server/src/pull-requests/merge.service.ts`. Host calls: github.md and
gitlab.md, "Merging".

**Who merges.** A person with write access to the session (its owner, an
invited collaborator, an organization owner; `sessionWriteAccess`). Every
merge re-reads the pull request and its checks from the git host and merges
only when it is open, not a draft, reported `clean` (mergeable, no rule
holding it), its checks passed or there are none, and its head is the commit
the person saw. The host is then asked to merge that commit (`sha`), so a
head that moved in between is refused there too. A merge is never retried
after a lost answer.

- `GET /api/sessions/:id/pull-request/merge` (session readers) returns
  `MergeOptions`: `canMerge`, the `methods` the repository allows (null when
  the host does not say) and the project's `defaultMethod`.
- `GET .../pull-request/merge` also returns `approvals`:
  `{ required, current, unproven, changesRequested, sources }`, the
  "approvals to merge" the merge needs (with the layers that set a number)
  and what the head the stored copy shows has (`headSha`; the control shows
  a count only for the head it displays, and asks again when the head or the
  reviews change); `current` is null when the git host could not be read.
  The project's number is read when the merge is checked, not when it
  starts. A caller who cannot read the session's project (a share link visitor, a
  member of a team granted only on the session, the agent) gets the team
  layers, and refusals, without team names. While the approvals hold the
  merge, the control asks again every 30 seconds, so a lowered requirement
  unblocks it.
- `POST /api/sessions/:id/pull-request/merge` takes
  `{ method, expectedHeadSha, pullRequestNumber }` (the pull request and head
  the person saw) and returns `{ merged: true, sha }`. A session that now
  follows another pull request answers `pull_request_changed`.
- Refusals answer a `MergeApiError` (`{ statusCode, error, message, code }`)
  with the status of `MERGE_ERROR_HTTP_STATUS`: `forbidden` 403,
  `no_pull_request` 404, `not_configured` 501, `not_mergeable`,
  `checks_not_passed`, `review_required`, `head_moved`,
  `pull_request_changed`, `approvals_missing`, `request_closed`,
  `merge_in_progress` 409,
  `method_not_allowed` 422, `host_forbidden` 403,
  `agent_merges_off` 403, `host_unavailable` 502.

**Approvals to merge.** Every merge (the button, an approved merge request,
the agent's auto merge) needs the policy's `approvalsToMerge` (organization
policies, "Approvals to merge") in distinct approvals of the current head,
read from the git host and the built-in review runs at merge time:

- each reviewer counts once, by their deciding review: a later dismissal or
  request for changes replaces an approval, and any current request for
  changes refuses the merge (`review_required`);
- only approvals naming the head commit count; an approval of an older
  commit does not;
- the author of the head commit and bot accounts (the agent pushes through
  the GitHub App) never count; their requests for changes still refuse the
  merge. The author is read from the pull request's commits, or from the
  commit itself (`readCommitAuthor`) when the list (at most 250 on GitHub)
  stops before the head. When it stays unknown (GitLab, a commit no account
  is linked to, a failed read), no approval on the git host counts, only
  built-in ones (`authorUnknown`);
- built-in review approvals of the head count once, whatever the runs;
- GitLab approvals name no commit, so they never count (the refusal says so).

Fewer approvals than needed answer `approvals_missing`, naming the number,
the layer that set it, and the count. The number is the same for the merge
button, a merge request and the agent's own merge; 0 asks for no review.

**Merge requests.** A member who reads the session through its project
(action `session.merge.request`, viewers included) asks the people who can
merge. A share link visitor cannot: the route answers 404 to them, as to a
session they cannot see.

- `POST /api/sessions/:id/merge-requests` takes
  `{ method, expectedHeadSha, pullRequestNumber, note? }` and returns the
  `MergeRequest` card. It is checked against the stored copy of the pull
  request (no host call): the pull request the reader saw
  (`pull_request_changed` otherwise), open, at the head the reader saw. One
  request is pending per session, keyed by pull request and head: asking
  again for the same pull request and head, whoever asks, returns the pending
  one and notifies nobody again; one for another pull request or an older
  head expires (`merge_in_progress` while an approval merges it). Each person who can
  merge (at most 50) gets one `merge_requested` notification per request.
- `POST /api/sessions/:id/merge-requests/:requestId` (write access) takes
  `{ decision: "approve", method? }` or `{ decision: "decline", reason }`.
  An approval first claims the request (`claim_id`), so a decline or an
  expiry waits until the merge ends (a claim older than two minutes is
  ignored). It merges the request's pull request at its head, as above. A
  head that moved, or a session that now follows another pull request,
  expires the request; any other refusal releases the claim, applies any
  expiry the sync skipped meanwhile (the stored copy says the pull request
  closed, or moved), and answers the error. A decided request, or one being
  merged, answers `request_closed`.
- After a merge (any path), the pending request for the merged pull request
  and head becomes `merged`; any other pending request expires. This
  transaction, like the sync's, takes the `pull_requests` row before the
  requests.
- States: `pending`, `merged`, `declined` (with the reason), `expired` (the
  head moved or the pull request closed, set by the pull request sync), and
  `failed`. Session details include `mergeRequests` (the latest 50); each
  card carries `afterSeq` like resource requests.

**Agent merges.** The project setting `settings.merges`
(`ProjectMergeSettingsSchema`): `agentMerges` `off` (default), `ask` or
`auto`, `defaultMethod` (default `squash`) and `approvalsToMerge` (default
0, the project's own number: "Approvals to merge"). A worker of a project whose setting is not `off` gets
`agentMerges` in `session.attach`, and its instructions mention `orch-merge`.

The agent runs `orch-merge [--method <m>] [--sha <head>]`. The runner sends
`POST /api/runner/sessions/:sessionId/merge` with
`{ id, method?, expectedHeadSha? }` and its `events`-scoped token. The server
answers a `RunnerMergeOutcome` (`merged`, `pending` with the request id, or
`refused` with the code), decided by the setting of the moment: `off`
refuses; `ask` records a merge request (origin `agent`), or answers the one
already pending for the head; each `id` keeps the request it got
(`pull_request_merge_request_keys`), so a retry answers the same one;
`auto` merges like a person, under the same approvals to merge, with one
more condition. When approvals are asked for, the deciding review of each
reviewer must include an approval of the very head being merged: a host
approval of an older commit does not count. The built-in verdicts are read
from their review runs at merge time, never from the pull request copy,
which the sync refreshes later. A host reviewer whose current state requests
changes blocks the merge (`review_required`), even without a submission
time. GitLab names no commit for its approvals, so they cannot count: the
refusal says that a built-in review of the latest head is needed. With 0
approvals to merge, the agent merges without a review. The one more
condition: the organization's review policy (`requirePullRequestReview`, the
git host must enforce review on the base branch) must hold on the pull
request's base, as for opening it (`workerReviewRefusal`); otherwise
`review_required`.

There used to be a project option `requireApprovedReview` (on by default)
that asked for one approval of the head before the agent merged under
`auto`. The migration `remove-approved-review-checkbox` gave at least 1
approval to merge to the projects in `auto` that had it on, and removed it
there; a project settings request that still carries it is refused (400).
Where it was off it is left in the stored settings, ignored by this version,
for a server of the previous version, which reads its absence as on. A check
constraint on `projects.settings`
(`projects_settings_approved_review_check`) refuses the combination that
would mislead during a rolling upgrade: `auto`, the option on, and fewer than
1 approval to merge.

Under `auto`, the key is recorded before the host is asked and marked merged
after: a replay with the same `id` answers that merge, or
`merge_in_progress` while it runs; a refused merge forgets the key. The tool
sends the same `id` again after a connection failure, and asks again while
the answer is `merge_in_progress`. When the server stays unreachable, it
says it cannot tell whether the merge happened. The tool exits 0, 3 or 1.

**Audit.** `pull_request.merge` for every merge and refusal (actor the
person, or the runner for the agent), `pull_request.merge_request` and
`pull_request.merge_decide`.

## Shared sandboxes

Migration `0060-shared-sandboxes` stores shared membership history and wake targets.

`POST /api/sessions` accepts an optional `shareSandboxWithSessionId`.
The source must name an active session of the caller in the same project.
The server verifies the organization, current sandbox membership, runner
capability, image and CLI sign-in mount before joining. The required
credential mount must match the sandbox's existing mount. A sandbox that
is stopping or has ended cannot accept a join. An idle-stopping sandbox can complete its
sleep and wake for the new session. A sleeping sandbox wakes on its
existing volume. The session quota still applies. A sandbox holds at most 4
sessions: the server returns 429 with `sandbox_session_limit_reached` when full.

The existing project settings PATCH accepts `shareOrchestratorSandbox`.
Its default is false. When enabled, workers started by the project
orchestrator join its sandbox and use the same admission checks. Session
details carry `sandboxSharing` after the sandbox first hosts a second
session. It contains the installation limit and a list of member IDs,
titles and statuses visible to the caller. Handoff of a session from that sandbox returns 409
even after the other sessions have ended.

A runner announces `sandbox.shared` in `hello`. The server sends
`session.attach` with `sharedWorkspace: true` only to a capable runner.
The runner creates a linked checkout under
`/data/workspace/.sessions/<sessionId>`. Each session has a separate
driver process, browser profile and buffer under `/data/runner/sessions`.
The runner token and connection still belong to the sandbox. The server
checks session membership before accepting writes, and every event is
sequenced and acknowledged per session.

For a group idle stop, `sandbox.sleep` has an additional `sessionIds`
array with every live member. The runner checks them together and sends
`session.sleeping {commandId}` in each session log. Compute removal waits
for all confirmations. A shared wake sets `ORCH_SANDBOX_WAKE_SESSION` in
addition to the attempt ID. The addressed session resumes or attaches
first and emits its own `session.resume_result`. Other ready members
restore their drivers when addressed. Stopping a session signals
`session.closed` for that runtime while the runner remains available to
other members.

## Artifact comments

Each thread is on one immutable artifact ID. Readers of artifact metadata can
read existing threads, create threads, reply, and resolve or reopen threads.
An author can edit or delete their own comments. A session owner or
organization owner can also delete other comments. A deleted comment retains
its place in the thread with a null body. Hard deletion, artifact removal, and
retention remove the associated threads and comments.

- `GET /api/artifacts/:id/comments` returns the threads, the caller’s moderation
  and send permissions, and the newest readable version ID when one exists
  with the same filename in the same session.
- `POST /api/artifacts/:id/comments` accepts `{ anchor, body }` and returns
  `204`. An anchor is `{ kind: "artifact" }`, a 1-based inclusive range
  `{ kind: "lines", start, end, quote }` on text or code, or normalized image
  coordinates `{ kind: "image", x, y, region? }`. An optional region gives
  the opposite corner as `{ right, bottom }`. Quotes are supplied by the
  commenter. These routes never read or serve blob content.
- `PATCH /api/artifacts/:id/comments/:threadId` returns `204` and accepts a
  reply with `body`, an edit with `commentId` and `body`, a delete with
  `commentId`, or a resolve or reopen operation. The `operation` field
  identifies the action.
- `POST /api/artifacts/:id/comments/:threadId/send` accepts an optional
  `note` and the sender's approved `preview`. It returns the ordinary prompt
  acknowledgement (`202`). The server composes the prompt from the artifact's
  identity, anchor, live comments with their authors, and the note. If that
  text differs from `preview`, it returns `409 artifact_thread_changed` so
  the sender can refresh and review the message again. Session prompt access,
  queueing and errors apply. A successful send records its time and sender on
  the thread.

Account and organization exports include the caller’s own surviving comments
on readable artifact versions in scope.

## Expiring share links

A share link targets an ordinary project session or a project. Session
links have `watch` or `write` access. Project links have `watch` access.
An `organization` or `instance` audience requires authentication. The
organization audience also requires current membership in the target
project's organization.

- `GET /api/{sessions|projects}/:id/share-links` returns the viewer's link
  provenance and management permissions. Managers also see active links and
  redemption counts.
- `POST /api/{sessions|projects}/:id/share-links` takes `{ role, scope,
expiresInHours? }`. Omit the lifetime or send `null` for no expiry. The
  response includes the token once. The browser link carries it in the
  fragment, `/share#<token>`.
- `DELETE /api/{sessions|projects}/:id/share-links/:shareLinkId` revokes the
  link and returns 204.
- `POST /api/share-links/redeem` takes `{ token }` and returns
  `{ kind, resourceId }`. Unavailable links all return the same 404. The
  per-account quota is ten attempts per minute, backed by the same Postgres
  limiter as sign-in.

A session Write link lets redeemers send prompts to the target session under
their own identity. Session summaries, details, and stream snapshots expose
`canPrompt` for sending a new prompt. `canWrite` continues to describe
write access from membership, including existing session invitations and
team grants. Project links let redeemers view the project and watch
its ordinary sessions. Session creation, handoffs, project settings and
orchestrator conversations require independent access. Expiry and
revocation remove the grant on the next access check, including the
authorization checks on open streams.

The server stores the token digest and each redeemer's first and last use.
Audit rows record the actor, resource and link id for creation, redemption
and revocation.

## Artifact publications

A publication shares one immutable artifact version through a revocable,
read-only link. It keeps an artifact ID and updates that reference when the
publisher selects a newer artifact with the same name in the same session.
The original blob is served without copying it. Artifact, session and project
deletion remove publications, including artifacts removed by retention.

- `GET /api/sessions/:id/artifact-publications` returns the session's
  management metadata to callers with artifact download access.
- `POST /api/sessions/:id/artifact-publications` takes `artifactId`,
  `audience` and optional `expiresAt`. Creation requires publication and
  artifact download access. It returns management metadata and a one-time
  bearer credential.
- `PATCH /api/sessions/:id/artifact-publications/:publicationId` allows the
  publisher to change the audience or expiry, or advance the same link to a
  newer artifact. Omit `expiresAt` to preserve the saved expiry. Advancing
  increments the published version. A change that widens the audience,
  extends or removes the expiry, or advances the link requires the
  publisher's current artifact download access. Narrowing does not.
- `POST /api/sessions/:id/artifact-publications/:publicationId/rotate`
  gives the publisher the replacement bearer once and invalidates the
  previous link. It requires the publisher's current artifact download
  access. `DELETE` on the publication revokes it for a publisher
  or a permitted session manager.

The viewer link uses `/published-artifact#<token>`. It sends the bearer in
the Authorization header to `GET /api/published-artifact` for name, media
type, size, version, publish time and publisher, and to
`GET /api/published-artifact/content` for bytes. An `organization` link
allows signed-in members of the project's organization. For a personal
session, it allows members of the organization the session started in (the
owner's current organization at that time). A personal session with no stored
organization, or whose organization was deleted, refuses the `organization`
audience with `400 publication_organization_unavailable`, and its existing
`organization` links admit no one. A signed-out viewer receives `401 artifact_publication_sign_in_required`
and can return after sign-in. An `anyone` link accepts signed-out viewers
unless instance or organization policy sets `allowAnonymousArtifactLinks`
to false. Organization owners set the organization policy, and instance
administrators control the instance default. The policy applies to both new
links and access to existing links.

Revoked, expired, disabled and unknown links return the same `404`.
Both endpoints share a rate limit per client address, using forwarded
addresses only from configured trusted proxies. Responses disable
caching, indexing and referrers. Blob downloads retain the artifact attachment
and sandbox headers. Only the viewer document permits Blob URLs for images,
media and frames. Its frames use Blob URLs only for PDF previews. HTML and SVG
use an isolated sandbox. The browser uses a neutral binary type for download
links and renders SVG previews with an opaque origin. A successful metadata
GET counts one view. Content
requests do not add another view. Create, update and revoke actions are
audited without credentials. Account and organization exports include the
caller's own publication metadata without credentials or hashes.

## Project memory

Migration `0927-project-memory` stores memory entries, each
project's mode and each organization's ceiling. People use `GET /api/memory`
and `/api/projects/:id/memory[/:entryId|/settings]`; organization admins use
`/api/organizations/:id/memory/policy`. The agent's `orch-memory` command
goes through the runner tool socket to
`POST /api/runner/sessions/:sessionId/memory` (runner token, `events` scope).
A new session's captured `agentInstructions` may end with a project memory
block between `<!-- project memory <nonce> -->` and
`<!-- /project memory <nonce> -->` (a per-session random nonce), which the
runner renders as its own section after the organization's instructions. Schemas and limits:
`packages/protocol/src/memory.ts`; behaviour: [memory.md](memory.md).

## Organization context

Migration `0933-context` stores an organization's context
documents, the projects of a selected scope, the last versions and agent
reads. People use `/api/organizations/:id/context[/:documentId[/versions[/:version]|/restore]]`;
the agent's `orch-context` command goes through the runner tool socket to
`POST /api/runner/sessions/:sessionId/context` (runner token, `events`
scope). A new session's captured `agentInstructions` may hold an
organization context block between `<!-- organization context <nonce> -->`
and `<!-- /organization context <nonce> -->` (before any project memory
block), which the runner renders as its own section. Schemas and limits:
`packages/protocol/src/context.ts`; behaviour: [context.md](context.md).

## Session instructions

`GET /api/sessions/:id/instructions` (session readers) returns what the
session's agent was told beyond the built-in instructions, as captured when
the session was created: the organization's instructions, the organization
context block and the project memory block. Each part is returned only with
its own right (`organization.agent_instructions.read`,
`organization.context.read`, `project.memory.read`; the context and memory
parts also need read access to the project itself, which a session-only Watch
grant or share link does not give), else null and listed in `hidden`; every
part is redacted of the server's known secrets. The built-in part is the
role's template: the runner's merge and orchestrator lines at start are not
recorded. Schema:
`packages/protocol/src/session-instructions.ts`. The web app shows it in the
session Info panel ("Instructions").
