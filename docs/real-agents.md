# Real agents

Sessions choose a driver when they are created (`driver` in
`POST /api/sessions`, or the "Agent" select in the web app):

| Driver           | Agent                                                           | Protocol                                              | Credential                                                                                                                                                                                                                                                                     |
| ---------------- | --------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `fake` (default) | scripted demo                                                   | none                                                  | none                                                                                                                                                                                                                                                                           |
| `claude-code`    | Claude Code via `@agentclientprotocol/claude-agent-acp` 0.119.2 | ACP v1 over stdio (`@agentclientprotocol/sdk` 2.15.0) | the user's agent account (an Anthropic API key, through the model gateway; their own `claude setup-token` token; or Claude Code's own sign-in), else the server's `ANTHROPIC_API_KEY` (through the gateway) or `CLAUDE_CODE_OAUTH_TOKEN`; fetched by the runner at agent start |
| `codex`          | OpenAI Codex CLI 0.179.0                                        | `codex app-server` (JSON-RPC over stdio, v2 methods)  | the user's agent account (an OpenAI API key, through the model gateway; or Codex's own device-code sign-in), else the server's `OPENAI_API_KEY` (through the gateway), else a device-code login inside each sandbox                                                            |
| `gemini-cli`     | Gemini CLI 0.73.0                                               | ACP v1 over stdio                                     | Google AI Studio API key from Agent accounts                                                                                                                                                                                                                                   |
| `opencode`       | OpenCode 1.19.6                                                 | ACP v1 over stdio                                     | Anthropic or OpenAI API key through the model gateway                                                                                                                                                                                                                          |
| `aider`          | Aider 0.86.2                                                    | Non-interactive CLI                                   | Anthropic or OpenAI API key through the model gateway                                                                                                                                                                                                                          |

Real drivers run in the **agents image** (`images/sandbox/Dockerfile`, target
`agents`, tag `orch-sandbox-agents:local`), which adds the CLIs at pinned
versions to the default sandbox image. No credential is baked into any image.

Real drivers use the [runner's startup and shutdown deadlines](../apps/runner/README.md#configuration).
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

## Model list refresh

Open **Agent accounts** and choose **Refresh models** beside an account, or
use the refresh icon next to the provider row in the composer's model picker.
The previous catalog stays available while a refresh runs. Newly reported
models have a **New** badge for three days. **More models** lists secondary
choices, and search covers them while that section is collapsed.

By default, the server refreshes stale account catalogs every 24 hours.
`ORCH_MODEL_CATALOG_REFRESH_HOURS` changes the interval. API-key accounts
list models through Anthropic, OpenAI or Google from the server. An authenticated
CLI account uses a short-lived runner without a project or user conversation.
The runner mounts the persisted account home exclusively so token rotation
survives the probe.
Codex uses App Server `model/list` with `includeHidden`. Claude Code uses
ACP for the models of its picker, named with their version (`Opus 5.5`, and
`Default (Opus 5.5)` for the default). For **More models**, the runner asks
Claude Code itself which older versions it knows; the CLI's own `list_models`
control request adds the effort levels. Anthropic API-key accounts get the
paginated Anthropic API catalog. Subscription credentials stay with Claude Code. An account owner
or organization admin can refresh a CLI sign-in. Failed probes retain the
last successful list, and the refresh action indicates when an account needs
to sign in again.

## Project MCP servers

Configure servers in the project's **MCP servers** tab. The ACP drivers and
Codex run stdio servers in the session's workspace and connect to Streamable
HTTP servers from that sandbox. The agent driver owns the child
process through the CLI's MCP lifecycle.

- Claude Code receives declarations on ACP `session/new`. Remote transports
  follow the adapter's advertised capabilities: `http` for Streamable HTTP
  and `sse` for legacy HTTP+SSE.
- Codex receives `config.mcp_servers` on app-server `thread/start`.
  Codex supports stdio and Streamable HTTP, so legacy SSE declarations are
  skipped with a timeline notice.
- Gemini CLI and OpenCode receive supported transports on ACP `session/new`
  and `session/load`. Aider has no project MCP integration.
- The fake driver responds to `[fake:mcp]` with the configured server names.

Project credentials reach the CLI in the in-memory session configuration, with
no CLI arguments or configuration files containing their values. In restricted
sandboxes the agent CLIs inherit the configured egress proxy. [Claude Code MCP configuration](https://code.claude.com/docs/en/mcp)
and [Codex MCP configuration](https://developers.openai.com/codex/mcp) describe
the native transports. Stdio servers receive the sandbox’s CA bundle through
`NODE_EXTRA_CA_CERTS` and `SSL_CERT_FILE`.

## Agent accounts: each user's own credentials

Settings, **Agent accounts** (`/settings/agent-accounts`, the key icon at the
bottom of the sidebar) is where each person gives the agents of their own
sessions a credential. Claude Code and Codex also support CLI sign-in. Sessions use the default
account for their agent and provider (docs/protocol.md, "Agent accounts"):

- **Paste a key or token.** Claude Code: an Anthropic API key (`sk-ant-api…`,
  billed to the API account) or a token you made yourself with
  `claude setup-token` (`sk-ant-oat…`, your own Claude subscription). Codex:
  an OpenAI API key (`sk-…`). An API key never enters a sandbox: its sessions reach their model through the server's model gateway (below). The server needs `ORCH_ENVIRONMENT_KEY` to store it: it is sealed at rest (the settings encryption), never shown again (only
  its last four characters), never sent back to the browser. The format is
  checked; a Claude.ai password or session cookie is refused.
- **Sign in with the agent's own CLI.** "Sign in with Claude" runs the
  unmodified Claude Code binary's `claude auth login` in a short-lived
  sandbox (the agents image) whose `/agent-home` is a credential volume of
  your own (`orch-home-<account id>`). The page shows Claude's real sign-in
  address; you sign in there and paste back the code Claude shows; Claude
  Code writes its credentials on that volume. "Sign in with ChatGPT" runs
  `codex login --device-auth` the same way: the page shows OpenAI's address
  and the one-time code to enter there (enable device-code sign-in in your
  ChatGPT security settings first). The server relays the sign-in address,
  the one-time code and the code you paste. The CLI writes its credential
  files inside the sandbox. The sandbox is removed when sign-in ends
  (15 minutes at most). Sessions use the volume to run the CLI. Model
  refreshes mount the volume exclusively so the CLI can save rotated credentials.

Without an account, Claude Code sessions fall back to the server's own
credential (`CLAUDE_CODE_OAUTH_TOKEN`, below), and Codex sessions to the
device-code login inside each sandbox.

**The server's own credentials become accounts.** At its first start with an
encryption key (`ORCH_ENVIRONMENT_KEY`) and a first account, the server
imports `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`
from its environment as accounts of the organization, sealed in Postgres and
open to every member (**Settings → Agent accounts**, organization accounts).
A session without an account uses them exactly as it used the variables: an
API key before the subscription token, and a member's own default account
before either. The server logs one warning that names the variables (never
their values) and records an audit event per account. From then on the
variables are ignored and can be removed from `.env.secrets`; the server
never edits that file. An administrator can rename, replace or remove the
imported accounts; removing one does not bring the variable back into use.
Their use is attributed to the account, and the organization's usage limits
apply to it as to any organization key. Without `ORCH_ENVIRONMENT_KEY`
nothing is imported, the variables keep working, and each start says why. A session started before you changed your
default account keeps what it had: restart it to use the new one. Removing
a sign-in deletes its volume once no running session uses it.

The pasted token and the sign-in are the same exposure as running the CLI on
your own machine: the agent of your session can read its own credential (the
accepted risk of SEC-01, below), and with a sign-in, the sessions of one user
share one Claude (or Codex) configuration directory, like several terminals
share `~/.claude`.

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

The seal protects the credential response with the sandbox’s private key.
TLS also protects the runner’s WebSocket and HTTP traffic. A temporary
compatibility mode lets existing sandboxes reconnect during the upgrade.
See [Runner channel TLS](runner-tls.md).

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

After pulling an update, rebuild with the same Compose profiles you use.
For real agents, run
`docker compose -f deploy/compose/docker-compose.yml --profile agents up --build`.
The agents image contains the runner, the CLI and the `/agent-home` mount
point used by CLI sign-in. If you pin either sandbox image, select an image
built from the same version as the server. Docker warns at server startup
about missing or incompatible images. A sandbox started with an
incompatible image fails with a message naming the image and how to rebuild.
After rebuilding an agents image, use **Start again** in the sign-in panel.

From a version that passed the Claude token in the container environment,
before you start the upgraded server:

1. **Rebuild the agents image** (required) as above. The runner receives the
   Claude token over the runner channel. Earlier runners expected it in
   the container environment.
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

### Updating the agents in the sandbox image

The agent versions are pinned in one file, `images/sandbox/package.json`
(Claude Code comes with `@agentclientprotocol/claude-agent-acp`, which brings
the Claude Agent SDK and its Claude Code binary; Codex is `@openai/codex`;
Gemini CLI and OpenCode are there too; Aider is pinned in the Dockerfile).
To take newer ones:

1. Edit the versions, then run
   `npm --prefix images/sandbox install --package-lock-only --ignore-scripts`
   from the root. The image installs with `npm ci` from that lockfile, so
   pnpm's `minimumReleaseAge` does not apply to it: read what you install.
   Set the runner's `@agentclientprotocol/sdk` (`apps/runner/package.json`)
   to the version the adapter depends on, and run `pnpm install`.
2. Install the old and the new adapter side by side in a temporary folder
   (`npm install --ignore-scripts`, never run them) and diff
   `node_modules/@agentclientprotocol/claude-agent-acp/dist`. The driver
   leans on these files: `session-mode.js` (the modes, `auto`, the
   `acceptEdits` fallback), `tool-calls/renderer.js` `permissionDenied` (the
   refusal of auto mode: `_meta.claudeCode.toolResponse.decisionReasonType`),
   `permissions/options/` (the plan-exit options), `session-model.js` (the
   rows of the `model` option and the name of the `default` row),
   `session-config-options.js`, `session-fast-mode.js`,
   `session-ultracode.js` and `session-effort.js` (the options a model is
   offered, and the effort levels named on each row), `known-models.js`
   (`_providers/models`, for "More models"), `session-usage.js`. For which
   models a Claude Code knows, search its binary for the ids
   (`rg -a -o 'claude-(opus|sonnet)-[0-9-]+'` on
   `@anthropic-ai/claude-agent-sdk-<platform>/claude`). For Codex, compare
   `codex-rs/app-server-protocol/schema/typescript/v2/` between the two
   `rust-v<version>` tags (`Model.ts` is what `model/list` answers).
3. A shape that changed is fixed in the driver with a test that states the
   new shape (`apps/runner/src/drivers/*.test.ts`,
   `apps/runner/test/claude-model-names.test.ts`), and the version named in
   those tests, in the driver comments, in the table above and in
   `docs/protocol.md` ("Agent options") follows.
4. Run the runner's unit tests and `pnpm --filter @app/runner bundle`. The
   host and the image run different Node patch versions, so the end-to-end
   test (`pnpm e2e`), which builds the image, is the first run of the new
   agents in it.

Accounts list the new models after their next model refresh (Agent accounts,
or the refresh control of the picker); running sandboxes keep the image they
started with.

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

Fast mode is Codex's `priority` service tier: the runner sends
`serviceTier: "priority"` with the next `turn/start` (Codex keeps it for the
following turns) and `"default"` once it is turned off, or when the model's
own default tier is `priority`. Codex drops a tier the model does not list
without an error, so the runner refuses fast mode on a model whose
`model/list` entry has no `priority` tier. Codex has no auto-compact window
the runner can change (`model_context_window` is fixed when the thread
starts and `model/list` gives no window size), and no Ultracode.

Turn events and approvals must match the open thread and the turn ID returned
by `turn/start`. The runner queues up to 256 messages and 8 MiB of turn traffic
while waiting for that reply. Exceeding either limit closes the connection.
An approval for a different thread or turn is cancelled.

## Gemini CLI

Select **Gemini CLI** and paste a Google AI Studio API key in **Settings → Agent
accounts**. The runner opens the sealed credential at agent start and sets
`GEMINI_API_KEY` in the Gemini process. The CLI authenticates with the ACP
`gemini-api-key` method and calls the Google Gemini Developer API directly.
A restricted sandbox needs `generativelanguage.googleapis.com` in its egress
allowlist. Gemini CLI is unavailable when **Agents use the model gateway
only** is on (**Settings → Agents and models**) or when a model
data-residency allowlist applies. This integration uses API keys.

The picker shows Gemini 2.5 Flash and Pro until the CLI reports its model list. The driver receives text, reasoning, tool
calls, tool output and turn token counts over ACP. It keeps Gemini in the
CLI's default approval mode so the runner can apply all three product modes
to permission callbacks. Gemini controls which tools require a callback.
The runner accepts structured ACP plans when the agent sends them. Gemini's
plan files appear through the tool events that write or read them. Reasoning
effort follows the selected model's default.

## OpenCode

Select **OpenCode** and pick an Anthropic or OpenAI model. Paste a key for
each provider you use in **Settings → Agent accounts**. Both default keys
can coexist. The server may also supply a configured gateway upstream.
The chosen model fixes the provider for the conversation. Model changes
within that provider take effect for the next turn. Default picks the
provider's default model, with OpenAI preferred when both providers are
available at session creation. OpenCode uses the gateway's short-lived token
in place of the provider key.

OpenCode sends ACP text, reasoning, tool calls, results and turn token usage.
Its approved `todowrite` updates appear as plans. Its tools use ACP permission
requests with all three product modes. The model's default reasoning effort
applies.

Gemini CLI and OpenCode use the same ACP driver. It saves the conversation ID
and CLI state on the sandbox volume. On runner restart with that volume, it
uses `session/load` and skips the replayed transcript in the product timeline.
Cancel sends `session/cancel`. Images and small text attachments are embedded
when supported, and the prompt gives the verified sandbox path for other
attachments.

## Aider

Select **Aider** with an Anthropic or OpenAI model and add the provider's API
key in **Settings → Agent accounts**. Provider selection and gateway tokens
work the same way as with OpenCode. Aider uses Anthropic Messages or the
OpenAI Chat Completions API.

Each prompt starts a new process in Aider's `--message-file` mode and restores
the chat history on the sandbox volume. Attachments are given as read-only
files. The driver streams terminal text, recognizes reasoning and successful
edit markers, and uses token counts when Aider prints them as integers.
The gateway records vendor-reported usage independently. Aider's CLI
output can include status messages alongside assistant text. Aider offers
**Never ask** (`auto_approve`) because headless mode answers its confirmations internally.
It has no structured plan or project MCP stream. Automatic commits, lint,
tests and shell suggestions are disabled. Cancel stops the turn's process group.

### Version references and image size

These integrations were checked against the pinned
[Gemini CLI ACP documentation](https://github.com/google-gemini/gemini-cli/blob/v0.73.0/docs/cli/acp-mode.md),
[OpenCode ACP documentation](https://github.com/anomalyco/opencode/blob/v1.19.6/packages/web/src/content/docs/acp.mdx),
and [Aider scripting documentation](https://github.com/Aider-AI/aider/blob/v0.86.2/aider/website/docs/scripting.md).
Tests exercise scripted subprocesses and fake model APIs.

On arm64, Docker's image inspection reported **759.5 MB before** and
**1,119.0 MB after** adding the three CLIs to the agents image, up 359.4 MB
(47.3%). These are image bytes as reported by Docker. The default sandbox
image keeps its agent-free runtime stage.

## API keys through the model gateway

A session whose agent account is an API key (Anthropic for Claude Code,
OpenAI for Codex) does not get a credential: its agent gets the URL of the
server's model gateway and a short-lived token, and the server relays its
model requests to the vendor with the key (docs/protocol.md, "Model
gateway"). The key never enters the sandbox, so the agent and the commands
it runs cannot read it, unlike a subscription token (SEC-01).

1. Set a default API key in **Settings → Agent accounts**, or set
   `ANTHROPIC_API_KEY` for Claude Code or `OPENAI_API_KEY` for Codex in the
   server's secrets file to provide a fallback for users without a default
   account.
2. Rebuild the agents image from the same version as the server (its runner
   must announce `model_gateway`; an older one makes such a session fail
   with a reason that says so), restart the server, and start a session as
   usual.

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
new token replaces it). It also expires after 24 hours without a request: a
session left idle longer fails its next model request; restart it. When the key
goes away (or the account becomes a subscription), the next model request of
its sessions is refused (`key_not_configured`).

Each request is recorded with the tokens the vendor reported
(`usage_model_requests`), for budgets. Subscriptions never go through the
gateway: Anthropic's terms forbid relaying Claude.ai credentials (see "Terms
of use"), so a session without an API key keeps today's delivery.

### Regional model routing and data residency

Open **Settings → Agents and models** as an admin. **Model access** says
whether agents must go through the gateway (it replaced
`ORCH_MODEL_GATEWAY_ONLY`). It takes effect when an agent starts: an agent
already running keeps the credential it was given (a direct provider key,
or Gemini CLI's key) until it restarts, as with the variable before. **Providers** holds the address of each direct
provider, the **Server default** route (it replaced
`ORCH_MODEL_GATEWAY_ANTHROPIC_URL` and `ORCH_MODEL_GATEWAY_OPENAI_URL`; an
installation that set them has their values imported at its first start, see
[Installation settings](settings-store.md)). Below them, choose an upstream
for each CLI. Existing installations start with **Server default**.

| Provider         | Settings                                                                  | Server credentials                                                           |
| ---------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Anthropic direct | HTTPS base URL before `/v1`, declared processing regions                  | Default API-key account or `ANTHROPIC_API_KEY`                               |
| Amazon Bedrock   | AWS region, optional IAM role ARN                                         | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, optional `AWS_SESSION_TOKEN`   |
| Google Vertex AI | Google Cloud project and location                                         | `ORCH_MODEL_GATEWAY_VERTEX_SERVICE_ACCOUNT`, a service account JSON document |
| Azure OpenAI     | HTTPS resource origin, default deployment and declared processing regions | `AZURE_OPENAI_API_KEY` or `ORCH_MODEL_GATEWAY_AZURE_API_KEY`                 |
| OpenAI direct    | HTTPS base URL before `/v1`, declared processing regions                  | Default API-key account or `OPENAI_API_KEY`                                  |

Set server credentials in the server environment or its compose secrets file.
The settings page stores only routing metadata. A **Credential alias**
(e.g. `EU`) selects the matching server variable, such as
`ORCH_MODEL_GATEWAY_VERTEX_SERVICE_ACCOUNT_EU` or
`ORCH_MODEL_GATEWAY_AZURE_API_KEY_EU`. The two direct providers use
`ORCH_MODEL_GATEWAY_ANTHROPIC_API_KEY_<ALIAS>` and
`ORCH_MODEL_GATEWAY_OPENAI_API_KEY_<ALIAS>`. Direct routes using a different
base URL from the operator-configured default require an alias. Personal
API keys are sent only to that default base URL.

For Bedrock role assumption, the environment identity needs `sts:AssumeRole` on the configured role.
The inference identity needs access to the chosen models, including
`bedrock:InvokeModelWithResponseStream` and `bedrock:CountTokens` when used.
AWS and Google authentication calls carry credentials only.

Enter one `client-model=provider-model` per line in **Model ID mapping**.
Unmapped IDs pass through for direct providers, Bedrock and Vertex. For
Azure, an unmapped ID uses the default deployment. Bedrock converts its
binary event stream into Anthropic SSE, while Vertex and Azure stream their
native SSE responses. Token counting depends on model and location support.
See [Bedrock token counting](https://docs.aws.amazon.com/bedrock/latest/userguide/count-tokens.html),
[Claude on Vertex AI](https://cloud.google.com/vertex-ai/generative-ai/docs/partner-models/claude),
and [Azure OpenAI Responses](https://learn.microsoft.com/en-us/azure/ai-services/openai/quickstart).

When **Restrict model requests to allowed processing regions** is on, every
processing location of the upstream must appear in the allowlist. An empty
allowlist blocks every route. The built-in direct endpoints, Vertex
`global`, and Bedrock inference profiles are ineligible under a policy.
Use a regional Bedrock Claude foundation-model ID or its ARN in the same
AWS region. Vertex supports regional locations and the documented `eu` and
`us` multi-regions, which are distinct allowlist entries. [Bedrock inference
profiles](https://docs.aws.amazon.com/bedrock/latest/userguide/cross-region-inference.html)
and [Vertex multi-regions](https://cloud.google.com/blog/products/ai-machine-learning/multi-region-endpoints-for-claude-available-on-vertex-ai).

For a custom direct endpoint or an Azure deployment, declare the processing
locations covered by the deployment contract. Azure Standard and Regional
Provisioned deployments can process within the deployment's Azure geography,
while a Global deployment can process anywhere. Include every location for
all mapped Azure deployments and use the same identifiers in the allowlist
(e.g. `azure-europe` for the Europe geography). If the provider cannot
establish a processing scope, leave its region list empty. [Azure deployment
types](https://learn.microsoft.com/en-us/azure/ai-services/openai/how-to/deployment-types).

A refused route sends no model request to an alternative provider.
Changes take effect on the next gateway request and on the next agent
start. Restart existing subscription sessions when switching them to the
gateway. The setting controls model traffic relayed by this server;
sandbox network egress, previously started subscription sessions, storage
and backups have their own controls.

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

- **Agent options (fast mode, Ultracode, auto-compact window)** are applied
  as the pinned adapter's source (0.119.2) and Codex 0.179.0's app-server
  protocol describe them, with the scripted ACP agent and the fake
  app-server, never against the real CLIs. The same holds for what the
  refresh probe reads of each model before any session exists (a sign-in
  never does it, so its success is never delayed; the account stays due for
  a refresh and the picker offers the driver's table meanwhile):
  it selects each row of Claude Code's picker in its own short session
  (`session/set_config_option`), which the adapter turns into a `setModel`
  control request to Claude Code. Whether that request leaves a trace in
  the account's home, or how long it takes for an account with many rows,
  was never measured; the probe selects the starting row again at the end
  and stops when the time of that session is up (10 s with its start), keeping the rows it read. Fast mode is the adapter's `fast` option; whether
  Claude Code serves it behind the model gateway (`ANTHROPIC_BASE_URL`) or
  with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is unknown: when it
  refuses, the adapter turns the option off and the runner tells the user
  (`agent_option_refused`). Ultracode needs workflows to be enabled for the
  account; Claude Code keeps an unavailable request without error. The
  auto-compact window is Claude Code's `autoCompactWindow` setting, passed
  in `_meta.claudeCode.options.settings`; a change resumes the ACP session,
  which rebuilds Claude Code's query and keeps the conversation, model and
  mode.

- **The CLIs' own sign-ins were never run for real** (no real CLI may run in
  tests or on the build machine). `claude auth login` is driven from Claude
  Code's documentation (code.claude.com, "Authentication" and "CLI
  reference") and from the prompts found in the strings of the pinned
  binary (2.1.341, read, never executed): it prints the address, then
  "Paste code here if prompted"; the runner runs it under `script` for a
  terminal, makes the terminal wide so the address is not wrapped, and
  writes the code followed by Enter. `codex login --device-auth` is driven
  from OpenAI's documentation (developers.openai.com, "Authentication").
  Both are tested with a fake CLI that prints an address the same way,
  reads a code and writes a dummy credential file. If a real CLI prints its
  address differently, the sign-in fails with `no_login_url` and nothing
  else happens; pasting a key or token still works.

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
others. Anthropic's legal and compliance page allows an end user to sign in
to the unmodified Claude Code binary with their own subscription, also where
a platform hosts Claude Code, provided each user uses their own credential
and the sign-in completes through Anthropic's own flow: that is what "Sign in
with Claude" does. Pasting a `claude setup-token` token is acceptable for a
single self-hosting owner and a grey area with several users; an Anthropic
API key is always allowed.
