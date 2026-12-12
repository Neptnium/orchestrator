# @app/runner

The main process of every sandbox container. Dials out to the server over
WebSocket with a per-sandbox token, drives an `AgentDriver` per session,
numbers and buffers events on the sandbox volume, and resends unacknowledged
events after a reconnect or a restart. The server never execs into the
sandbox: everything goes through this connection.

See [ARCHITECTURE.md](../../ARCHITECTURE.md) ("Data flow of a session",
"Event log and resend protocol") and [docs/protocol.md](../../docs/protocol.md)
for the wire format.

## What it does

- **Connection.** Connects to `${ORCH_SERVER_URL}/api/runner` with
  `Authorization: Bearer <token>`, sends `hello` (last seq held per session),
  waits for `welcome`, drops the sessions listed in `closed`, and sends events
  from disk in seq order after the server's `acked` seq. Reconnects forever
  with exponential backoff (0.5 s doubling to 10 s, with jitter; reset on `welcome`). A
  connection that delivers no frame and no ping for 45 s is terminated and
  re-established (the server pings every 15 s). While disconnected, events
  only go to disk.
- **Events.** The runner assigns `seq` per session, starting at the `nextSeq`
  of the `session.attach` command, contiguous, and stamps every event with
  `ts`. Each event is appended and flushed to disk before it is sent. The
  sender reads one log page at a time (64 KiB or one larger event), plans
  frames by encoded size, and stops queuing event frames while the socket has
  at least 4 MiB buffered. It resumes as the socket drains, with at most one
  event frame beyond that threshold. A large event's chunks stay in order.
- **Commands** are handled one at a time and idempotently: the command id is
  persisted in `state.json`, then `command.ack` is sent, then the runner acts.
  An id already processed is only acked; a command for an unknown session is
  rejected with `command.reject`.
  - `session.attach`: prepares `${ORCH_DATA_DIR}/workspace` (shallow
    `git clone` of `repoUrl` into `workspace/<repo name>`, 5 min timeout,
    `GIT_TERMINAL_PROMPT=0`, no shell), emits `workspace.cloning` /
    `workspace.ready`, starts the driver and emits `session.ready`. A failed
    clone is a non-fatal `agent.error` (`clone_failed`); the session continues
    with the empty workspace. An unavailable driver is a fatal `agent.error`
    (`driver_unavailable`). A driver that misses its startup deadline
    is closed and reports a fatal `driver_start_failed`.
  - `session.prompt`: emits `user.message` at once; turns run one at a time
    per session, in order. Turn ids are `turn-<commandId>`.
  - `session.permission`: resolves the pending permission request.
  - `session.cancel`: aborts the running turn. A pending permission resolves
    as `deny` / `cancelled`. If the driver returns within the grace period,
    the runner completes the turn with `cancelled`. Otherwise the runner
    closes the driver, reports fatal `agent.error` (`driver_cancel_timeout`)
    and completes the turn with `error`. Further prompts report
    `driver_unavailable` until restart recovery starts the driver again.
  - `session.detach`: drops queued prompts, aborts driver startup or
    cancels the turn, closes the driver and emits `session.detached`
    last. Later prompts are rejected.
- **`session.closed`** (or a session in `welcome.closed`): stops the
  session's driver and turn, stops sending its events and deletes its buffer.
- **Restart recovery.** On start, every session buffer is reloaded. A turn
  that was running when the previous process died gets `agent.error`
  ("runner restarted during the turn", code `runner_restarted`) and
  `turn.completed` with `error` (pending permissions first get
  `permission.resolved` / `cancelled`). Prompts that were accepted but not
  started run again. The driver is restarted (or the attach procedure redone
  if it had not finished).

## Agent drivers

`src/drivers/agent-driver.ts` defines the `AgentDriver` interface (one of the
project's four pluggable interfaces) and documents how to write one. The
runner owns seq, buffering, turn boundaries, the prompt queue and permission
bookkeeping; a driver only implements `startSession` and `runTurn`, emitting
`assistant.delta`, `reasoning.delta`, `tool.call`, `tool.result` and
`agent.error` and calling `requestPermission`.

| Driver        | Status                                                       |
| ------------- | ------------------------------------------------------------ |
| `fake`        | `FakeAgentDriver`: scripted turn, about 15 s at speed 1      |
| `claude-code` | not available yet (M8, ACP): fatal `driver_unavailable`      |
| `codex`       | `codex app-server` over stdio, available in the agents image |

The fake driver streams text, lists the workspace for real, asks permission
to run `echo hello from the sandbox`, runs it if allowed (or reports
"Permission denied by the user"), then streams a summary.

The Codex driver validates inbound JSON-RPC and handles pipe failures. It limits
frames to 8 MiB, enforces a 30-second RPC reply deadline, and scopes turn events
and approvals by both thread and turn. The per-request deadline also applies
while the driver starts. Cancelling a turn or closing the app-server connection
ends a device-code login wait immediately. See [Real agents](../../docs/real-agents.md).

## Configuration

| Variable                          | Default     | Meaning                                                                                    |
| --------------------------------- | ----------- | ------------------------------------------------------------------------------------------ |
| `ORCH_SERVER_URL`                 | required    | Server base URL, `ws://server:3000` (`http(s)://` is mapped to `ws(s)://`)                 |
| `ORCH_SANDBOX_ID`                 | required    | Sandbox id (UUID)                                                                          |
| `ORCH_RUNNER_TOKEN`               | required    | Bearer token of the sandbox. Never logged; removed from the environment of child processes |
| `ORCH_DATA_DIR`                   | `/data`     | Persistent volume (absolute path)                                                          |
| `ORCH_FAKE_SPEED`                 | `1`         | Multiplier of every fake driver delay (`0.02` in tests)                                    |
| `ORCH_LOG_LEVEL`                  | `info`      | `debug`, `info`, `warn`, `error` or `silent`                                               |
| `ORCH_AGENT_STARTUP_TIMEOUT_MS`   | `30000`     | Time to start the driver and open the agent session after workspace preparation.           |
| `ORCH_AGENT_CANCEL_GRACE_MS`      | `15000`     | Time for a cancelled turn to finish while the session stays attached.                      |
| `ORCH_AGENT_DETACH_GRACE_MS`      | `2000`      | Time for an active turn to finish when detaching or halting.                               |
| `ORCH_AGENT_STOP_GRACE_MS`        | `3000`      | Time between SIGTERM and SIGKILL when closing an agent process.                            |
| `ORCH_RUNNER_EVENT_LOG_MAX_BYTES` | `268435456` | Per-session JSONL buffer budget (256 MiB)                                                  |
| `ORCH_RUNNER_CHUNK_MAX_BYTES`     | `33554432`  | UTF-8 byte budget for events sent in chunks (32 MiB)                                       |

With Compose, set the deadlines in `deploy/compose/.env` and recreate the
server. It passes those values to newly created sandbox runners. For a
standalone runner, set the variables in its process environment. Values are
positive integers in milliseconds (up to 2147483647). A detach can shorten
an ongoing cancellation grace. The default detach and process cleanup graces
total 5 seconds, within the server's 10-second default wait for
`session.detached`. Cleanup in the Linux sandbox signals the agent's process
group, including when its leader exits first. A descendant that moved to
another process group can survive until the sandbox stops. On Windows,
cleanup signals the direct child.

A missing or invalid variable makes the process exit with code 1 and one JSON
log line listing every problem (names only, never values). Logs are JSON
lines on stdout. The Docker provider rotates them at 10 MiB and retains up to
three files per sandbox. SIGTERM and SIGINT stop gracefully (state persisted, socket
closed, exit code 0); a turn interrupted that way is closed as described in
"Restart recovery" by the next process.

## On-disk layout

```
${ORCH_DATA_DIR}/
  workspace/                     agent working directory (shared by the sandbox's sessions)
    <repo name>/                 shallow clone of repoUrl, if any
  runner/sessions/<sessionId>/
    events.jsonl                 event buffer, one JSON object per line, flushed before sending
    state.json                   nextSeq, ackedSeq, metadata (name, driver, repoUrl, workdir),
                                 attached / detached, the last 1000 processed command ids,
                                 pending prompts and recovery checkpoint, when present
```

`state.json` is replaced atomically (temporary file, fsync, rename). On load,
the runner scans `events.jsonl` page by page to recover unfinished work and
sets `nextSeq` to the maximum of the stored value and the last seq in the
log plus one. It truncates a partial last line left by a crash during an
append.

On reconnect, the runner uses a saved byte offset covered by the server's
acknowledged seq. It remembers the last confirmed page boundary and a
bounded set of sent boundaries so replay skips the prefix covered by the
checkpoint. If the server's watermark predates the usable checkpoints,
replay scans the log from the start.

When an append would exceed the event log budget, the runner checkpoints the
acknowledged prefix and replaces the file with the remaining events once it
can reclaim a quarter of the budget. It can clear a fully acknowledged file
immediately. The checkpoint preserves open turns, pending permissions, detach
state and the markers needed to recover queued prompts and pending Composer
commands. It keeps the latest model report and the last 1,000 accepted prompt
IDs alongside queued prompt IDs. The retained bytes keep the same
replay positions while the runner is open. Compaction may temporarily hold
both files on disk. A backlog that fills the budget causes the session's
storage recovery to kick in. New writes can resume once the server acknowledges
enough of the backlog. A single event must fit within the configured budget.
For existing logs above the budget, the quarter is based on the current file
size. The runner still saves acknowledgements while it waits to compact.

The runner can replay retained events if the server restores a database backup.
If the restored watermark predates the checkpoint, it halts the affected session
and logs the checkpoint and server sequences. Recovery then requires a database
backup that includes the compacted prefix.

## Build and run

```bash
pnpm --filter @app/runner bundle   # dist/runner.mjs: one ESM file, every dependency inlined
node apps/runner/dist/runner.mjs   # needs the ORCH_* variables above
```

The bundle is built with `esbuild-wasm` (same API as `esbuild`, no install
script to approve under pnpm 11). `@app/protocol` is bundled from its
TypeScript source, so it does not need to be built first. The sandbox image
copies `dist/runner.mjs` to `/opt/runner/runner.mjs`.

## Tests

```bash
pnpm --filter @app/runner test        # or `pnpm test` at the root
pnpm --filter @app/runner typecheck
```

Tests run offline in a few seconds. `test/fake-server.ts` is an in-process
fake of the server side (token check, `welcome` with what it stored,
idempotent storage by `(sessionId, seq)` with duplicate and gap counters,
cumulative acks, commands resent until acked) that can also misbehave on
purpose (receive without committing, stay silent, forget acks, lose stored
events). Scenarios: full turns (allow, deny, queue, driver errors), server
outage and killed sockets mid-turn, bounded replay across a stalled socket,
events lost before commit, server holding fewer events than it acked,
runner restart with unacked events and with a
turn in progress, dead connection detection, wrong token, command
idempotency across reconnects, cancel, detach, `session.closed`, clone and
clone failure (local `file://` repository), plus unit tests of the buffer,
the fake driver and the configuration.

`TEST_FAKE_SPEED` (default `0.02`) changes the fake driver speed in tests and
`TEST_LOG_LEVEL` (default `silent`) shows runner logs.
