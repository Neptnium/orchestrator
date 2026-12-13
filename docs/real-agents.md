# Real agents: Claude Code and Codex

Sessions choose a driver when they are created (`driver` in
`POST /api/sessions`, or the "Agent" select in the web app):

| Driver           | Agent                                                           | Protocol                                              | Credential                                                                                                                                                                              |
| ---------------- | --------------------------------------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fake` (default) | scripted demo                                                   | none                                                  | none                                                                                                                                                                                    |
| `claude-code`    | Claude Code via `@agentclientprotocol/claude-agent-acp` 0.117.0 | ACP v1 over stdio (`@agentclientprotocol/sdk` 2.14.0) | the owner's Anthropic API key through the model gateway; else the Claude subscription token, `CLAUDE_CODE_OAUTH_TOKEN`, in the server environment, fetched by the runner at agent start |
| `codex`          | OpenAI Codex CLI 0.176.0                                        | `codex app-server` (JSON-RPC over stdio, v2 methods)  | the owner's OpenAI API key through the model gateway; else ChatGPT subscription, device-code login inside the sandbox                                                                   |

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

`.env.secrets` → server container environment (compose `env_file`) → read
by the server on demand, never put in a sandbox's environment:

1. The sandbox container's environment does not hold it: `docker inspect`
   of a sandbox shows the runner token and the sandbox's own key
   (`ORCH_AGENT_CREDENTIAL_KEY`, made by the server for that container),
   never the Claude token.
2. Before the runner runs Setup and starts the agent of a `claude-code`
   session (at attach, and again after a runner restart), it asks the server
   for the session's agent credential over its authenticated route
   (`POST /api/runner/sessions/:id/agent-credential` with the runner token,
   see [docs/protocol.md, "Agent credential"](protocol.md#agent-credential)).
   The server answers the token sealed to the sandbox's key (X25519 and
   AES-256-GCM); it keeps only the public half of that key.
3. The runner opens it with the private half, registers it for redaction
   (before any Setup output is captured), and sets it in the environment of
   the adapter process, and of no other process; the adapter hands it to
   Claude Code. The runner keeps it in memory only: never in its own
   environment, its session store, a file, a log line or an event. Git, the
   credential helper, Setup and Cleanup scripts, command cues and the
   browser never receive it.

Fake and Codex sessions get no credential from the server. The token is never
stored in the database, never sent to the browser and never in an image. The
server and the runner redact its exact value in logs, stored event text and
outgoing runner frames; a tool can still expose it in a transformed form.

The runner channel is plain `http://` by default, on a network the sandboxes
share. The seal protects the credential response: the sandbox's private key
never crosses the network, so another container on it, whether it only
listens or rewrites traffic, cannot open a captured answer or have one sealed
to a key of its own. It does not protect the rest of the runner channel: the
runner token, events, git credentials, project environment values and the
server's WebSocket commands are clear text on that internal Docker network,
and a container able to rewrite traffic could inject commands into a ready
runner, whose agent can read its own credential. Rewriting traffic takes raw
sockets: no sandbox created since `NET_RAW` was dropped (#60) has them, and
older ones must be stopped before the upgraded server starts (see
"Upgrading"). TLS for the runner channel is planned.

What remains, an accepted risk for a single owner in Manual permission mode
(the same exposure as running the CLI on your own machine): Claude Code and
every command it runs share the sandbox's `agent` user, which has passwordless
sudo, so a tool or shell process of the agent can read the token from the
adapter's environment (`/proc/<pid>/environ`), or the sandbox's key from the
container's first process, and anyone who can `docker inspect` or `docker
exec` the sandbox can too.

If the server has no token when an agent starts (it was removed and the
server restarted), the route answers `not_configured` and the session fails
with "CLAUDE_CODE_OAUTH_TOKEN is not configured on the server" (a fatal
`agent.error`, code `agent_credential_missing`). A new token reaches a
running session at its next agent start: restart the session after changing
it.

### Upgrading

From a version that passed the Claude token in the container environment,
before you start the upgraded server:

1. **Rebuild the agents image** (required). The runner is baked into it, and
   an older image's runner only reads the token from the container
   environment, which the server no longer sets. The upgraded server refuses
   to start a Claude Code session on such a runner: the session fails with a
   reason that says to rebuild the agents image. `--profile agents up
--build` (as in "Run a real Claude Code session") rebuilds it; if
   `ORCH_SANDBOX_AGENTS_IMAGE` names a prebuilt or pinned image, replace it
   with one built from the same version as the server.
2. **Stop the sessions whose sandbox predates the `NET_RAW` drop (#60)**
   (required). Such a container keeps raw sockets until it is recreated
   (Docker applies capabilities at creation). It cannot open a credential
   response, which is sealed to each sandbox's own key, but it could rewrite
   the clear-text WebSocket commands of a ready Claude runner, whose agent
   can read its own token. Stop them (Stop removes the container) while the
   old server still runs, and start new sessions after the upgrade. To list
   the running sandboxes that still have raw sockets (no `NET_RAW` in their
   dropped capabilities):

   ```bash
   docker ps -q --filter label=orch.managed=true --filter label=orch.sandbox.id \
     | xargs -r docker inspect --format '{{.Name}} {{.HostConfig.CapDrop}}' \
     | grep -v NET_RAW
   ```

   The upgraded server must not start while this prints anything.

Claude sessions whose sandbox was created before the upgrade, but after #60
(so without raw sockets), keep working until they stop, including one whose
attach was still pending: the old server put the token in their container
environment, their runner reads it there, and the upgraded server attaches
it as before (it refuses an old runner only in a sandbox it provisioned
itself, with a key).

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

## API keys through the model gateway

A session whose owner has an API key for its driver's API (Anthropic for
Claude Code, OpenAI for Codex) does not get a credential: its agent gets the
URL of the server's model gateway and a short-lived token, and the server
relays its model requests to the vendor with the key (docs/protocol.md,
"Model gateway"). The key never enters the sandbox, so the agent and the
commands it runs cannot read it, unlike a subscription token (SEC-01).

1. Set `ORCH_ENVIRONMENT_KEY` in the secrets file (keys are sealed with it,
   as project environment values are; see `deploy/compose/.env.example`).
2. As the admin, store a key for a user (the agent accounts page will
   replace this, one set of keys per user). For example, with your login
   cookie:

   ```sh
   curl -X PUT http://localhost:3000/api/admin/users/<user id>/model-api-keys/anthropic      -H 'content-type: application/json' -H "cookie: <session cookie>"      -d '{"apiKey": "<the Anthropic API key>"}'
   ```

   `openai` stores an OpenAI key; `GET .../model-api-keys` lists which keys a
   user has (never their values); `DELETE .../model-api-keys/<api>` removes
   one. The user's own id is in `GET /api/auth/me`.

3. Rebuild the agents image from the same version as the server (its runner
   must announce `model_gateway`; an older one makes such a session fail
   with a reason that says so), and start a session as usual.

What the agent process gets:

- **Claude Code**: `ANTHROPIC_BASE_URL=http://server:3000/api/model-gateway/anthropic`
  (the runner's own server URL) and `ANTHROPIC_AUTH_TOKEN=<gateway token>`;
  no `CLAUDE_CODE_OAUTH_TOKEN`.
- **Codex**: a custom model provider given on its command line, never
  written to the sandbox volume:
  `codex -c model_provider="model_gateway" -c model_providers.model_gateway.base_url="http://server:3000/api/model-gateway/openai/v1" -c model_providers.model_gateway.env_key="OPENAI_API_KEY" -c model_providers.model_gateway.wire_api="responses" app-server`,
  with `OPENAI_API_KEY=<gateway token>`. A custom provider needs no ChatGPT
  login, so no device code is shown.

The token is bound to the session, its sandbox's current generation and the
sandbox's address, and revoked when the session stops or ends, the sandbox
stops, crashes or is provisioned again, or the runner restarts the agent (a
new token replaces it). It also expires after
`ORCH_MODEL_GATEWAY_TOKEN_IDLE_SECONDS` (24 hours) without a request: a
session left idle longer fails its next model request; restart it. Removing a
user's key stops their sessions' model requests (`key_not_configured`).

Each request is recorded with the tokens the vendor reported
(`usage_model_requests`), for budgets. Subscriptions never go through the
gateway: Anthropic's terms forbid relaying Claude.ai credentials (see "Terms
of use"), so a session whose owner has no API key keeps today's delivery.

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
- Token usage is not reported (`usage: null`) for either real driver; with
  an API key, the model gateway records the tokens of each request.
- **The model gateway has never carried a real CLI's traffic.** Verified
  against a fake vendor API on real Postgres: SSE streamed without
  buffering, the key in place of the token, headers and body relayed,
  vendor errors relayed, cancellation when the caller disconnects and when
  the session stops, token scope, expiry and revocation, usage recording, and
  the key never in an event, a log line, a row in clear or a container's
  environment. The driver side is tested on the environment and arguments
  each CLI gets (no CLI runs in tests). Not run: a real Claude Code or Codex
  session through the gateway, so whether Codex 0.176.0 accepts the `-c`
  provider overrides before `app-server` is taken from Codex's documentation,
  not observed.
- Several real sessions at once share one subscription's rate limits.

## Terms of use

Both vendors restrict how subscription logins may be used by third-party
products. Anthropic's Agent SDK documentation says third-party developers may
not offer claude.ai login or rate limits in their products without approval,
and OpenAI's app-server documentation says app-server authentication is not
permitted for commercial or hosted services. Customer-provisioned API keys
are allowed (code.claude.com/docs/en/legal-and-compliance.md): that is what
the model gateway relays, and only that. Using your own subscription in
your own self-hosted instance is a different case from offering it to other
users; check the current terms before distributing or hosting this for
others.
