# Real agents: Claude Code and Codex

Sessions choose a driver when they are created (`driver` in
`POST /api/sessions`, or the "Agent" select in the web app):

| Driver           | Agent                                                           | Protocol                                              | Credential                                                 |
| ---------------- | --------------------------------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------- |
| `fake` (default) | scripted demo                                                   | none                                                  | none                                                       |
| `claude-code`    | Claude Code via `@agentclientprotocol/claude-agent-acp` 0.117.0 | ACP v1 over stdio (`@agentclientprotocol/sdk` 2.14.0) | Claude subscription token, `CLAUDE_CODE_OAUTH_TOKEN`       |
| `codex`          | OpenAI Codex CLI 0.176.0                                        | `codex app-server` (JSON-RPC over stdio, v2 methods)  | ChatGPT subscription, device-code login inside the sandbox |

Real drivers run in the **agents image** (`images/sandbox/Dockerfile`, target
`agents`, tag `orch-sandbox-agents:local`), which adds both CLIs at pinned
versions to the default sandbox image. No credential is baked into any image.

Both drivers use the [runner's startup and shutdown deadlines](../apps/runner/README.md#configuration).
Set these in `deploy/compose/.env` before creating a sandbox.
Cancel first requests a graceful interrupt through the agent protocol. If the
turn exceeds the cancellation grace period (15 seconds by default), the runner
closes the connection, stops the agent's process group and reports a fatal
`driver_cancel_timeout` error. Startup timeout and detach during startup also
close the connection and stop the process group. Detach during a turn uses a
separate grace period of 2 seconds by default.

When a Claude turn is cancelled, refused or reaches a turn limit, the runner
records tools still awaiting a final update as failed with the message
“The turn ended before the tool finished.” Tools with a final update keep
their reported result.

## Run a real Claude Code session

1. Create a long-lived subscription token on a machine with a browser (Claude
   Pro, Max, Team or Enterprise plan):

   ```bash
   claude setup-token
   ```

   It prints a token valid for one year; nothing is saved.

2. Put it in `.env.secrets` at the repository root (git-ignored, keep it mode
   600). It must be the only line you add for Claude:

   ```bash
   printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' '<paste the token>' > .env.secrets
   chmod 600 .env.secrets
   ```

   Do not also set `ANTHROPIC_API_KEY` for the server: an API key takes
   precedence over the token in Claude Code.

3. Start the stack with the agents profile (the first build downloads about
   700 MB):

   ```bash
   cp deploy/compose/.env.example deploy/compose/.env
   docker compose -f deploy/compose/docker-compose.yml --profile agents up --build
   ```

   The server loads `.env.secrets` through `ORCH_SECRETS_FILE` (default
   `../../.env.secrets`, relative to `deploy/compose`). `GET /api/drivers`
   then reports `claude-code` as available.

4. In the web app, create a session with Agent = "Claude Code" (an empty
   workspace or a public repository), then prompt it. Every action that
   changes something shows a permission card. The driver requires Claude
   Code's "Manual" permission mode: if the adapter does not offer it, refuses
   to switch, or reports any other mode later, the session's driver is
   stopped with a fatal error instead of running without approvals. Plan
   mode (read-only) is accepted: Claude Code enters it only after you allow
   it, and Allow on its "leave plan mode" request returns to Manual (a plain
   Allow always picks a one-time option when there is one, never "use auto
   mode"). Choosing a lasting option through the API that switches Claude
   Code to another mode ("auto-accept edits", "auto mode", "bypass
   permissions") stops the session.

To run the automated check instead (2 real turns: one allowed, one denied):

```bash
scripts/real-claude-check.sh
```

### How the token travels

`.env.secrets` → server container environment (compose `env_file`) → the
server passes `CLAUDE_CODE_OAUTH_TOKEN` in the container environment of
sandboxes whose session uses `claude-code`, and only those, at creation → the
runner hands it to the adapter, which hands it to Claude Code. It is never
stored in the database, never sent to the browser and never in an image. Fake
and Codex sandboxes do not receive it. The runner filters it and the runner
token from ordinary child environments. Inside a Claude sandbox, any agent,
tool or shell process can still read both values from the initial environment
of Docker's init or the runner via `/proc`, even without sudo. The server and
runner redact the Claude token's exact value in logs, stored event text and
outgoing runner frames. A tool can still expose it in a transformed form.
Anyone with Docker inspect access to the container can also read both values.

## Plug in your Codex subscription

There is no Codex credential to configure on the server. Codex signs in with
your ChatGPT account from inside the sandbox:

1. In ChatGPT, enable device-code login for Codex (personal account: Settings,
   Security; workspace: ask the admin). Codex refuses device-code login until
   it is enabled.
2. Start the stack with `--profile agents` (as above).
3. Create a session with Agent = "Codex" and send a first prompt. The
   session shows: "Codex is not logged in. Open <verification URL> and enter
   the code <code>". Open the URL on any device, enter the code and approve.
4. The turn continues once Codex reports the login complete (15 minutes
   maximum). Codex stores its credentials in `/data/codex-home/auth.json` on
   the sandbox volume (`cli_auth_credentials_store = "file"`), so they survive
   container restarts but are deleted with the session (Delete removes the
   volume). A new session needs a new login.

Cancelling the turn ends its login wait immediately. If the device-code
request is still pending, the runner asks Codex to cancel the login as soon as
the login ID arrives. Closing the app-server connection also ends the wait.

The verification URL and the code are shown as ordinary assistant text, so
they stay in the session history (Postgres, SSE replay, backups). The code is
short-lived and single-use, but it is not kept out of the history.

Codex runs with `sandbox: danger-full-access` and `approvalPolicy:
on-request`: the sandbox container is the security boundary (Codex's own
bubblewrap sandbox needs user namespaces that the container does not have).
In this mode Codex asks for approval only when it judges it necessary, so
expect fewer permission cards than with Claude Code. Note: with full access,
the agent can read `auth.json` like any other file in its sandbox.

The runner validates Codex JSON-RPC envelopes and the app-server response,
notification and approval fields it uses. Malformed notifications are ignored,
malformed approval parameters get a JSON-RPC error, and invalid replies to
outstanding requests fail those requests. Stream failures and oversized frames
close the connection and reject pending requests. An unexpected disconnect
stops the Codex process and reports a fatal driver error with the available
redacted stderr tail. Later prompts are refused for that session. Each JSON
line is limited to 8 MiB of UTF-8 before the newline, queued writes are
bounded, and requests from the runner have a 30-second reply deadline. An
approval can still wait for the user during an active turn.

Turn events and approvals must match the open thread and the turn ID returned
by `turn/start`. The runner queues up to 256 messages and 8 MiB of turn traffic
while waiting for that reply. Exceeding either limit closes the connection.
An approval for a different thread or turn is cancelled.

## What was verified tonight against the real Claude Code

With `scripts/real-claude-check.sh` (agents image, real token, empty
workspace), 3 real turns in total:

- ACP handshake (`initialize`, `session/new`, `session/set_mode` to `default`)
  with the real adapter 0.117.0.
- Message streaming: `assistant.delta` events arrive live.
- A tool call (`Write`, kind `edit`) reported as `tool.call` / `tool.result`.
- A permission request ("Write hello.txt") answered **allow**: the file was
  created in `/data/workspace` with `hello`.
- A permission request ("Write bye.txt") answered **deny**: the tool result is
  `failed`, the file does not exist, the turn still completes.
- Turn completion (`turn.completed`, `end_turn`) both times.
- The token appears in no server, proxy, Postgres or runner log, and not in
  the session history.

The first real run found that the adapter starts sessions in `auto` mode
(automatic approvals); the driver now switches to `default` ("Manual").

## What is verified only with mocks, or untested

- **Codex end to end is untested** (no credential). Verified: the handshake
  against the real `codex app-server` 0.176.0 binary (`initialize`,
  `initialized`, `account/read` returning no account with
  `requiresOpenaiAuth: true`, `thread/start`, `turn/start` shapes), and the
  driver against a scripted app-server: streaming, command approval
  (accept/decline), interrupt, device-code login flow, final message without
  deltas. The real device-code login, real approvals and real file changes are
  untested.
- Claude Code: cancel (`session/cancel`), tool kinds other than `edit`,
  reasoning chunks, a generic authentication error at start, a missing
  executable, contradictory permission answers and the Manual-mode checks
  (no Manual, refused switch, mode reported after the switch, mode change
  during a turn) are covered by scripted-agent tests only. There is no test
  of a long Claude output or of an expired token's lifecycle. The Manual-mode
  enforcement and the permission choice rule were added after the real check
  above and have not been run against the real Claude Code. The "leave plan
  mode" request is tested against a scripted agent that copies the pinned
  adapter's options and the mode each one sets (read from the 0.117.0
  package source, never run), not against the adapter itself. The first
  `tool.call` title is the adapter's placeholder ("Preparing file…"); the
  permission card has the real title.
- Token usage is not reported (`usage: null`) for either real driver.
- Several real sessions at once share one subscription's rate limits.

## Terms of use

Both vendors restrict how subscription logins may be used by third-party
products. Anthropic's Agent SDK documentation says third-party developers may
not offer claude.ai login or rate limits in their products without approval,
and OpenAI's app-server documentation says app-server authentication is not
permitted for commercial or hosted services. Using your own subscription in
your own self-hosted instance is a different case from offering it to other
users; check the current terms before distributing or hosting this for
others.
