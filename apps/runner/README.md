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
    no prompts, no shell, git credentials through the runner, see "Git"; git clones into `.<repo name>.partial` and the runner renames it once complete, so a clone interrupted by a crash is redone, never reused),
    emits `workspace.cloning` / `workspace.ready`, checks out the session's
    `branch` when the command has one (`branch.created`), fetches the agent
    credential (see "Agent credential"), starts the driver and emits
    `session.ready`. A failed
    clone is a non-fatal `agent.error` (`clone_failed`); the session continues
    with the empty workspace. An unavailable driver is a fatal `agent.error`
    (`driver_unavailable`). A driver that misses its startup deadline
    is closed and reports a fatal `driver_start_failed`.
  - `session.prompt`: emits `user.message` at once (with the command's
    `source`, if any); turns run one at a time per session, in order. Turn
    ids are `turn-<commandId>`.
  - `session.link_pull_request` / `session.fail_pull_request`: emits
    `pull_request.linked` / `pull_request.failed` once (the event is
    persisted with the command id, so a restart in between writes it once)
    and answers the agent's waiting `orch-pr`, if any.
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
- **Live browser.** A headless Chromium per session, started on demand, that
  the agent drives and the user watches. See "Live browser" below.
- **Restart recovery.** On start, every session buffer is reloaded. A turn
  that was running when the previous process died gets `agent.error`
  ("runner restarted during the turn", code `runner_restarted`) and
  `turn.completed` with `error` (pending permissions first get
  `permission.resolved` / `cancelled`). Prompts that were accepted but not
  started run again. The driver is restarted (or the attach procedure redone
  if it had not finished).

## Project settings

The runner announces `environment` and `scripts`. On startup it fetches the
session's project variables over runner-authenticated HTTP with a 30-second
deadline per attempt and up to three attempts. Retries wait one and two
seconds, respectively. The runner fetches again after a restart. It registers
values for redaction before passing them to the agent process or scripts and
holds them in memory. An unavailable environment ends startup with
`environment_unavailable`.
Values shorter than the protocol's redaction minimum cannot be masked.

## Agent credential

The runner announces `agent_credential.fetch`. Before Setup, each time it
prepares a session's agent (attach, restart recovery), it asks the server for
the agent credential (`runnerAgentCredentialPath`, with the runner token,
10-second deadline per attempt, up to three attempts within the agent's
startup deadline). The answer is sealed to the sandbox's key
(`ORCH_AGENT_CREDENTIAL_KEY`, an X25519 private key the server put in the
container's environment; the runner removes it from its own environment at
start), so the plain runner channel never carries the credential in clear.
The runner opens it, registers each value for redaction before Setup output
is captured, holds the variables in memory until the driver starts, and
passes them as `DriverSessionContext.credential`; the Claude and Codex
drivers set them in their CLI's environment, after everything else, and in
no other process's. The credential is never in `process.env`, `state.json`,
an event, a log line or a file, so git, its credential helper, scripts, cues
and the browser never see it, and a restarted runner asks again. A token in
the runner's own environment (a sandbox created by an older server) is
dropped. A `null` answer starts the agent without one (Codex, the fake
driver; also a server older than the route). A refusal, or an answer that
does not open, ends startup with a fatal `agent.error`:
`agent_credential_missing` when the server has none for the driver (its
reason is the message), `agent_credential_unavailable` otherwise.

When the server mounted the session owner's agent account credential volume
(`ORCH_AGENT_HOME`, `/agent-home`), the drivers make it the CLI's home:
`CLAUDE_CONFIG_DIR` for Claude Code, `CODEX_HOME` for Codex, where the CLI's
own sign-in left its credentials (the answer is then `null`). With an
OpenAI API key in the answer, the Codex driver signs `codex app-server` in
with it (`account/login/start`, `type: "apiKey"`) at every start (Codex
keeps the key of an earlier one), in a Codex home of its own
(`<data dir>/codex-home-api-key`): never the account's volume, whose ChatGPT
credentials other sandboxes use, nor the device sign-in's home, so a key
whose account was removed is not used again.

## Sign-in mode

In a container the server creates for an agent account's CLI sign-in
(docs/protocol.md, "Agent accounts", "Signing in with the CLI"),
`ORCH_AGENT_LOGIN` names the agent and the runner runs `src/login/` instead
of the session runtime: no WebSocket, no session. It starts the CLI's own
login with `ORCH_AGENT_HOME` as its home (`script … claude auth login`, or
`codex login --device-auth`), in its own process group and without the
token in its environment; reads what the CLI prints in memory only, until
an address on the vendor's own site appears (and, for Codex, the one-time
code after it); reports only that; asks the server every second for the
code the user pasted and writes it to the CLI's input, once; reports how
the CLI ended; and exits. It never reads the files the CLI writes, and never
sends or logs anything else the CLI prints. `ORCH_AGENT_LOGIN_COMMAND` (a
JSON array) replaces the CLI, for tests only. The tests never run a real
CLI: `test/setup.ts` blocks `claude`, `codex`, `claude-agent-acp` and
`script`, and the sign-in tests use `test/fixtures/fake-agent-login-cli.mjs`.

## Git

Announced with the capabilities `git.credentials`, `git.branches`,
`pull_requests` and `prompt.source`. A server that predates them ignores
them; a session without `repoUrl`, or without `branch` in `session.attach`,
behaves as before.

**Branch.** Once the clone is ready, the runner checks out the session's
`branch`: the local branch if the runner restarted during the attach, the
remote one if it already exists there (a new sandbox), else a new branch
from `origin/<baseBranch>` (fetched shallow) or from the cloned commit. Its
upstream is `origin/<branch>`, so `git push` works without arguments, and a
fetch refspec over the branch's namespace (`<prefix>/<slug>/*`) keeps
`refs/remotes/origin/<branch>` current. `branch.created` is written once (the runner reads it back from its event log after a restart). A failure is a non-fatal `agent.error` (`branch_failed`); the agent starts anyway, and the next runner restart sets the branch up again.

**Credentials.** The clone's `.git/config` gets, scoped to the repository's
URL only, an empty `credential.<url>.helper` (which drops any other helper:
no store or keychain sees the token), the runner's helper, and
`useHttpPath`. Git runs `node /opt/runner/tools.mjs git-credential …`, which
relays git's request over the runner's Unix socket
(`${ORCH_DATA_DIR}/runner/tools.sock`, mode 0600). The runner answers only
`https` requests about the session's own repository (`sameRepository`),
reuses a credential only under `canReuseGitCredential` (same repository,
same operation, more than a minute left), and otherwise asks the server
(`POST /api/runner/sessions/:id/git-credential` with the runner token, 30 s,
no redirect). A session with a branch asks `push`, any other `fetch`. On
git's `erase` (the host rejected the token) it drops the credential, asks
the next one with `fresh: true`, and never hands that token to git again. A
404 or an error answer gives git nothing: a public repository still works,
a private one fails with git's own error.

Where a credential lives: **only in the runner's process memory**, in the
session's broker, from the server's answer until it is within a minute of
`expiresAt`, git erases it, the session is detached or closed (a request still in flight is aborted and its answer dropped), or the runner stops. It is registered with the redactor before git sees it, and is
never written to `.git/config`, the remote URL, a credential store, the
volume (`events.jsonl`, `state.json`), an environment variable, a command
line, an event or a log line. Git holds it for the duration of one command.

**Pushes.** After every `execute` tool result, at the end of each turn,
before a pull request request and after a restart, the runner compares `refs/remotes/origin/<branch>` with the head it reported last (from its event log), or before the first report with the remote's head at attach when the branch came from the remote (`pushBaseline` in `state.json`, saved before the local branch is created, so an existing branch is not reported as pushed, even after a crash in between), and writes `branch.pushed`: the commits the push added (newest
50, and their count) and, for a forced push, the removed commit each new one
rewrites, paired by `git patch-id --verbatim`. Local reads only, bounded by
30 s.

**Pull requests.** `orch-pr --title <title> [--body <text> | --body-file
<path|->] [--draft]` is on the agent's `PATH` (`${ORCH_DATA_DIR}/runner/bin`,
written at start). It writes `pull_request.requested` (after a push check bounded by 30 s), tells the tool the request is recorded, waits up to 60 s from then for the server's command and prints `Pull request #<n> is open: <title>` (exit
0), the refusal with its code (exit 1), or that the request stays open
(exit 3). A session without a branch is refused at once. The server's
command carries no URL, so the tool prints none.

**Identity and safety.** Commits get `DEFAULT_GIT_IDENTITY`: the display
name followed by "agent", and `agent@<slug>.invalid` (both from
`packages/protocol/src/naming.ts`; the reserved `.invalid` domain belongs to
nobody), unless an identity is already configured (image configuration, `GIT_AUTHOR_*` / `GIT_COMMITTER_*`).
Agent processes get `GIT_TERMINAL_PROMPT=0` and an empty `GIT_ASKPASS`, plus
`ORCH_SESSION_ID` and `ORCH_RUNNER_SOCKET` for `orch-pr`. Every git command
of the runner has a deadline (30 s local, 2 min network, 5 min clone), runs
without a shell, without hooks or a file system monitor, and with
`safe.directory=*` (the workspace may belong to another uid).

## Artifacts and automation prompts

Run `orch-artifact <path>` from a session to save a workspace file to
Artifacts. The path can be absolute or relative to the command's current
directory. Use `orch-artifact --help` for usage and exit codes.

The runner uploads a snapshot with its SHA-256 and a media type inferred
from the file extension. It tries a retryable failure up to three times
with one request ID, allows two concurrent uploads per runner, and gives
each HTTP attempt ten minutes. Files are limited to 100 MiB and the server
allows up to 100 artifacts per session. The command prints the artifact ID
after the runner records `artifact.created`. If the runner stops after the
server stores the file and before the event is recorded, the file is still
available in Artifacts.

The runner announces `artifacts` when the command and tool socket are ready.
It also announces `automation.prompts` and copies the `automation` source of
a scheduled prompt into the timeline's `user.message`.

## Reviews

Announced with the capability `reviews`. A review turn is the turn of a
prompt whose source is `review_request` (`reviewId`, `pullRequestNumber`,
`headCommit`), which the server sends only to reviewer sessions. The
protocol gives the runner no session role: a session with a `branch` (a
worker) never runs a review turn.

**Before the turn.** The runner fetches `headCommit` from `origin` when the
clone does not have it (50 commits deep in a shallow clone; git asks the
credential helper, and a session without a branch only gets a `fetch`
credential), deepens the history of that commit and of the default branch
(`origin/HEAD`) until they have a merge base (by 50 commits, up to 4 times,
then the whole history; each deepen fetch asks for both by name, since a
git 2.54 server deepens only what is asked for), so
`git diff origin/<default>...HEAD`, `git show`
and `git log` show the pull request's change, checks it out detached,
forced, and runs `git clean -ffd`, so nothing of an earlier review checkout
stays. The whole checkout has a 5 minute deadline.
Every git call has a deadline and cannot prompt. If this fails (commit not
on the remote, fetch refused, deadline), the turn ends with a non-fatal
`agent.error` (`review_checkout_failed`) and `turn.completed` with `error`,
without running the agent: no submission, so the server fails the run.

**Submitting.** `submit_review --file <review.json | ->` is on the agent's
`PATH` (`${ORCH_DATA_DIR}/runner/bin`). It reads one JSON document:

```json
{
  "verdict": "changes_requested",
  "summary": "Works, but the retry loop never stops.",
  "comments": [
    {
      "path": "src/retry.ts",
      "line": 12,
      "severity": "blocking",
      "body": "Stop after 3 attempts."
    },
    { "path": "README.md", "line": null, "severity": "nit", "body": "Mention the option." }
  ]
}
```

`summary`, `comments` and a comment's `line` may be left out; unknown
fields are refused. The document may take up to `MAX_REVIEW_DOCUMENT_BYTES` (about 5.4 MB, enough for the largest valid review written with the most JSON escaping); a larger one is refused, never cut. A review whose `review.submitted` event would exceed what the runner can record and deliver (the smaller of its event budget, below the server's chunk limit `ORCH_RUNNER_CHUNK_MAX_BYTES`, and one line of the event log, `ORCH_RUNNER_EVENT_LOG_MAX_BYTES`) is refused too (exit 2), and the turn goes on, so the agent can shorten it. `submit_review --help` prints the format and an example.
The command relays the document over the tool socket; the runner, not the
caller, checks it: the protocol's schemas and limits (`reviews.ts`), an
approval without a blocking comment, each `path` a file of `headCommit` and
each `line` within it (read from the commit, not the working tree). It then
writes `review.submitted` with the turn's `reviewId` and `turnId`. Exit 0:
submitted; 1: refused (no review turn running, a session with a branch,
already submitted, a submission in progress); 2: wrong usage or an invalid
review, with the problems listed. A review is submitted once per turn: the
turns with a `review.submitted` are read back from the log, and a runner
restart closes a running turn (`runner_restarted`), so a submission is
never written twice.

A reviewer session can read the repository and check out any commit; it
cannot push (its credential is read-only) and never creates or moves a
branch. The fake driver runs a scripted review for a `review_request`
prompt (reads `README.md` when it is a regular file of the reviewed commit, else the first regular file, from git's objects and bounded, never through the checkout; then submits `changes_requested` with two comments),
or ends without submitting when the prompt contains `[fake:no-submit]`.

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
"Permission denied by the user"), then streams a summary. A prompt that
contains `[fake:git]` runs its git flow instead: append a line to
`fake-agent-change.md` and commit it, `git push`, then `orch-pr`, each as an
`execute` tool call without a permission request. Each git command has a
2-minute deadline. In an orchestrator session, a prompt that contains
`[fake:orchestrator]` runs `list_workers`, `create_worker` and
`message_worker` through the sandbox's orchestrator commands, so the
session's approval mode applies as for an agent (docs/protocol.md, "What an
orchestrator may do"). These commands have no deadline of the driver: one
waits as long as the user takes to answer its approval, and the command
bounds the rest of its wait itself.

Drivers receive `DriverSessionContext.env` (the tools' `PATH`, session id,
socket, no-prompt variables) and add it to their agent's environment.

The prompt `browse` runs another script: the fake agent serves a small page
from inside the sandbox and drives the browser on it with the `orch-browser`
command, as a real agent would from its shell (open, read, type, click,
follow a link, screenshot). `browse <address>` opens that address and reads
it. Every other prompt runs the default script, unchanged.

## Live browser

`src/browser/` implements the runner side of docs/protocol.md, "Live
browser". The runner announces the `browser` capability only when a Chromium
binary is installed; it never downloads one.

| File                 | Role                                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------------------- |
| `browser-manager.ts` | Answers server and tool requests, and closes browsers with their sessions                             |
| `session-browser.ts` | The browser of one session: lifecycle, the page shown, `browser.*` events, screencast, user commands  |
| `launcher.ts`        | Starts and stops the Chromium process (own process group, loopback DevTools port, pipe as a lifeline) |
| `cdp.ts`             | Minimal DevTools protocol client over `ws`                                                            |
| `frames.ts`          | `FrameSender`: the latest frame only, by the protocol's rate and backpressure rule                    |
| `agent-tool.ts`      | What each `orch-browser` subcommand does                                                              |
| `cli.ts`             | The `orch-browser` command itself (Node built-ins only; bundled alone)                                |
| `config.ts`          | `ORCH_BROWSER_*` settings and where the binary is looked for                                          |

- **Start and stop.** The browser starts at the agent's first `orch-browser`
  command or at a user's navigate (`browser.opened`). It runs headless, with
  DevTools on `127.0.0.1` and a random port (a browser that listens anywhere
  else is refused), in its own process group. It stops when the agent closes
  it, after `ORCH_BROWSER_IDLE_CLOSE_MS` without use or viewer, when it
  crashes (`browser.closed` with the reason), and without an event when the
  session is detached, closed or the runner stops. Stopping signals the
  whole group (SIGTERM, then SIGKILL) and removes the profile. The runner
  also holds the browser's DevTools pipe open and never uses it: Chromium
  exits when that pipe closes, so a runner that is killed takes its browser
  with it.
- **State.** `browser.navigated` follows the page shown (the one the agent
  last acted on; a page that opens another moves there), at most one event
  per second with the latest state. `source` is `user` for a navigation a
  user's command started, `agent` for everything else. The empty page a
  browser starts on is not reported and is not a page to go back to.
  `browser.agent_browsing` turns on at an `orch-browser` command and off 10 s
  after the last one, or before `turn.completed`. Addresses and titles are
  redacted like every event text.
- **User commands** (`navigate`, `back`, `forward`, `reload`) arrive as
  `browser.request`. The address is checked again here
  (`isBrowserNavigateUrl`). A cold navigation has 14 s for startup and
  navigation together, with up to 10 s for the page once Chromium is ready.
  Back and forward have 10 s to read and confirm the requested history entry.
  Reload confirms that its own document committed. An expired or superseded
  navigation returns `navigation_failed`.
- **Frames.** The runner captures while a stream is active, keeps the latest
  frame, and acknowledges each frame to Chromium when it is sent or dropped.
  It sends when the socket has at most 256 KiB waiting and 100 ms have passed
  since the previous frame. Pictures are JPEG at quality 70, 1280 × 800. One
  above 512 KiB is dropped and the stream restarts at quality 50, 30, 15,
  then at 75 %, 50 %, 35 % of the size. A screencast the browser refuses
  during a navigation is asked for again.

### The `orch-browser` command

```text
orch-browser open <url>               orch-browser text [selector]
orch-browser click <selector>         orch-browser wait <selector> [secs]
orch-browser type <selector> <text>   orch-browser scroll up|down|top|bottom|<px>
orch-browser press <key>              orch-browser eval <javascript>
orch-browser screenshot [file]        orch-browser back | forward | reload
orch-browser status                   orch-browser close
```

A selector is a CSS selector, or `text=<label>` for a link or button by its
visible text. A command that acts on the page prints the page it ends on;
`orch-browser --help` is the full description, written for an agent. Exit status: 0 done, 1 the
command failed, 2 the runner cannot be reached or the command line was not
understood. The command sends a `browser` request over `ORCH_RUNNER_SOCKET`,
the Unix socket shared with the Git credential helper, `orch-pr`,
`submit_review`, and the orchestrator commands. It uses `ORCH_SESSION_ID`
to name the session and prints the runner's answer. The runner passes both
variables to the drivers. The agent can also open a local file in its own
sandbox through this command.

When Chromium and the tool socket are available, Codex receives the command
description with `thread/start`. The Claude Code driver appends it to the
session prompt when the ACP adapter advertises `systemPrompt` support.

The Codex driver validates inbound JSON-RPC and handles pipe failures. It limits
frames to 8 MiB, enforces a 30-second RPC reply deadline, and scopes turn events
and approvals by both thread and turn. The per-request deadline also applies
while the driver starts. Cancelling a turn or closing the app-server connection
ends a device-code login wait immediately. See [Real agents](../../docs/real-agents.md).

## Configuration

| Variable                          | Default     | Meaning                                                                                  |
| --------------------------------- | ----------- | ---------------------------------------------------------------------------------------- |
| `ORCH_SERVER_URL`                 | required    | Server base URL, `ws://server:3000` (`http(s)://` is mapped to `ws(s)://`)               |
| `ORCH_SANDBOX_ID`                 | required    | Sandbox id (UUID)                                                                        |
| `ORCH_RUNNER_TOKEN`               | required    | Sandbox bearer token. Filtered from child environments, still readable via `/proc`.      |
| `ORCH_DATA_DIR`                   | `/data`     | Persistent volume (absolute path)                                                        |
| `ORCH_AGENT_HOME`                 | (unset)     | Mount point of the session owner's agent account credential volume, set by the server    |
| `ORCH_AGENT_LOGIN`                | (unset)     | `claude-code` or `codex`: run the sign-in mode (set by the server for a sign-in sandbox) |
| `ORCH_FAKE_SPEED`                 | `1`         | Multiplier of every fake driver delay (`0.02` in tests)                                  |
| `ORCH_LOG_LEVEL`                  | `info`      | `debug`, `info`, `warn`, `error` or `silent`                                             |
| `ORCH_AGENT_STARTUP_TIMEOUT_MS`   | `30000`     | Time to start the driver and open the agent session after workspace preparation.         |
| `ORCH_AGENT_CANCEL_GRACE_MS`      | `15000`     | Time for a cancelled turn to finish while the session stays attached.                    |
| `ORCH_AGENT_DETACH_GRACE_MS`      | `2000`      | Time for an active turn to finish when detaching or halting.                             |
| `ORCH_AGENT_STOP_GRACE_MS`        | `3000`      | Time between SIGTERM and SIGKILL when closing an agent process.                          |
| `ORCH_RUNNER_EVENT_LOG_MAX_BYTES` | `268435456` | Per-session JSONL buffer budget (256 MiB)                                                |
| `ORCH_RUNNER_CHUNK_MAX_BYTES`     | `33554432`  | UTF-8 byte budget for events sent in chunks (32 MiB)                                     |
| `ORCH_BROWSER_EXECUTABLE`         | (lookup)    | Absolute path of the Chromium binary. Unset: the usual places and names in `PATH`.       |
| `ORCH_BROWSER_NO_SANDBOX`         | `0`         | `1` starts Chromium with `--no-sandbox`. Set by the sandbox image (see ARCHITECTURE.md). |
| `ORCH_BROWSER_IDLE_CLOSE_MS`      | `600000`    | Close a browser nobody used or watched for this long.                                    |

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
    state.json                   nextSeq, ackedSeq, metadata (name, driver, repoUrl, workdir,
                                 branch, baseBranch), pushBaseline, attached / detached, the last 1000
                                 processed command ids, pending prompts and recovery
                                 checkpoint, when present
  runner/tools.sock              socket shared by the runner tools, mode 0600
  runner/bin/orch-pr             the pull request command, on the agents' PATH
  runner/bin/submit_review       the review submission command, on the agents' PATH
  runner/browser-profiles/       one temporary Chromium profile per open browser; emptied when the runner starts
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
pnpm --filter @app/runner bundle   # dist/runner.mjs (every dependency inlined) and dist/tools.mjs
                                   # dist/orch-browser.cjs: the orch-browser command
node apps/runner/dist/runner.mjs   # needs the ORCH_* variables above
```

`dist/tools.mjs` (Node built-ins only, a few KB) must sit next to
`runner.mjs`: the runner finds it there and points git's credential helper
and `orch-pr` at it.

The bundle is built with `esbuild-wasm` (same API as `esbuild`, no install
script to approve under pnpm 11). `@app/protocol` is bundled from its
TypeScript source, so it does not need to be built first. The sandbox image
copies `dist/runner.mjs` and `dist/tools.mjs` to `/opt/runner/`, and
`dist/orch-browser.cjs` to `/usr/local/bin/orch-browser`.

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

Git tests (`git-*.test.ts`, `pull-requests.test.ts`) run real git against
`test/git-host.ts`: a private HTTPS git host on `git.test` (openssl makes a
throwaway certificate; `http.curloptResolve` points git at 127.0.0.1; no
real network) serving bare repositories through `git http-backend`, which
accepts only the tokens it issued, per repository, read or write, until they
expire or are revoked. The fake server's credential route issues them, so
every clone and push goes through the real helper (`test/global-setup.ts`
bundles `src/tools/main.ts` once per run). They need `git` (2.39 or later
for `patch-id --verbatim`) and `openssl`, and never read the machine's git
configuration (`GIT_CONFIG_NOSYSTEM`, a test `GIT_CONFIG_GLOBAL`).

`TEST_FAKE_SPEED` (default `0.02`) changes the fake driver speed in tests and
`TEST_LOG_LEVEL` (default `silent`) shows runner logs.

The live browser is tested at three levels, and no test downloads a browser:

- `browser-session.test.ts`, `browser-cli.test.ts`, `browser-cdp.test.ts` and
  `browser-frames.test.ts` run everywhere, against `test/fake-cdp.ts`, a
  small fake of a DevTools endpoint on a real WebSocket.
- `browser-launcher.test.ts` runs everywhere too: shell scripts stand in for
  the binary (arguments, environment, group kill, a browser that listens
  outside the loopback interface, one that exits, one that says nothing).
- `browser-real.test.ts` runs the whole runner against a real headless
  Chromium when one is installed (the sandbox image, most developer
  machines), and is skipped otherwise. `ORCH_TEST_BROWSER=<path>` chooses
  the binary, `ORCH_TEST_BROWSER=none` skips on purpose, and
  `ORCH_TEST_BROWSER_NO_SANDBOX=1` starts it without its sandbox (a CI
  container). It includes a runner process that is killed, whose browser
  must exit.

The other test runners start no browser: the harness gives them none.
