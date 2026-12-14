# Agent host execution

Sessions default to `in_sandbox`. In `agent_host`, a separate runner service
runs the agent process. The session sandbox owns the checkout, the workspace
tools, permissions, scripts, browser, and the durable timeline buffer. Both
runners dial the server. The host needs only the server's runner endpoint.

## Select the mode

Set `ORCH_AGENT_EXECUTION_MODE` to change the instance default. A project's
**General → Agent execution** setting overrides that default for new
sessions. Choose **Instance default** to inherit again. Instance and
organization policies may restrict the modes in **Policies → Limit agent
execution modes**. An explicit project or instance selection outside either
policy fails at session creation. The server records the selection when it
attaches the sandbox, and idle wake reuses it.

**Experimental, not verified against the real agent.** The **Fake** driver
exercises the complete tool path automatically. **Claude Code** is available
only when the experimental Claude flag is enabled and a compatible Linux
host is deployed. The remaining real drivers are refused at session creation.

| Driver                                           | Hosted capability | Release evidence                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------ | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fake                                             | Supported         | A scripted process forwards its workspace tools to the sandbox.                                                                                                                                                                                                                                                                    |
| Claude Code 2.1.341, ACP 0.117.0 and SDK 0.3.341 | Experimental      | The adapter forwards `_meta.claudeCode.options.tools: []` to the SDK, which disables the native built-ins. One ACP-declared MCP server handles the six sandbox tools. No local filesystem or terminal ACP capabilities are advertised.                                                                                             |
| Codex, app-server 0.176.0                        | Refused           | `thread/start.dynamicTools` adds client tools and `features.shell_tool=false` removes the shell tool. The release's `core/src/tools/spec_plan.rs` registers local `apply_patch` independently from the model's `apply_patch_tool_type`. The app-server thread API provides no blanket built-in tool disable for the model catalog. |
| Gemini CLI, ACP 0.73.0                           | Refused           | Its ACP text file adapter falls back to local paths outside the workspace or inside the settings directory. Shell and search remain local.                                                                                                                                                                                         |
| OpenCode, ACP 1.19.6                             | Refused           | The ACP service forwards requests into the OpenCode runtime. Its permissions and client file capabilities do not replace the runtime shell, search and filesystem toolset.                                                                                                                                                         |
| Aider 0.86.2                                     | Refused           | Its edit handlers write locally and its command runner spawns locally. Interactive confirmations provide no client tool transport.                                                                                                                                                                                                 |

## Deploy the host

Build the `agent-host` target in `images/sandbox/Dockerfile`. This image
contains Node and the runner bundle. Give the service a random bearer shared
with the server and the public certificate of the runner CA. Follow
[Runner channel TLS](runner-tls.md) to configure the server CA.

- **Compose.** Set `ORCH_AGENT_HOST_TOKEN` and `ORCH_AGENT_HOST_CA_FILE`
  (an absolute path to the public PEM certificate) in the deployment
  environment. Start with `docker compose --profile agent-host up -d --build`
  from the Compose directory. The default `ORCH_AGENT_HOST_URL` is
  `wss://server:3443`. Set it to the same TLS hostname used by the server
  if that URL is customized.
- **Helm.** Enable `sandbox.enabled` and `agentHost.enabled`. Set
  `agentHost.image` to the built image and `agentHost.existingSecret`
  to a Secret with `token` and `ca.crt`. The latter contains only the
  public certificate. Use `agentHost.defaultMode` to set the instance
  default. The release installs a network policy for the host pods.

The compose profile uses an internal control network shared with the
server. The Helm deployment permits connections to the server's TLS port
and cluster DNS. The service runs as an unprivileged user with a read-only
image and temporary storage. It can handle two active sessions per
service by default. Change `ORCH_AGENT_HOST_CONCURRENCY` to an integer
from 1 through 8 in the host service environment.

### Enable experimental Claude

The `agent-host-claude` image uses the pinned Claude ACP adapter and its
bundled native executable. Set `ORCH_AGENT_HOST_TARGET=agent-host-claude` and
`ORCH_AGENT_HOST_EXPERIMENTAL_CLAUDE=true` before building the Compose profile.
For Helm, use the `agent-host-claude` image and set
`agentHost.experimentalClaude=true`. The flag must reach both the server and
the host service. Configure an Anthropic API account or an Anthropic model
gateway upstream and keep runner TLS enabled. The service refuses to start
with Claude enabled unless the Linux kernel and the container security policy
permit Landlock ABI 3 or newer. The local Docker Desktop Linux VM used for
verification did not provide the required ABI.

The Claude adapter runs in a private turn home. The launcher grants access
only to that home and the immutable runtime files. A second Landlock ruleset
applies to the native Claude process, narrowing executable access to the
pinned binary and its loader. A syscall filter blocks the cross-process
memory inspection interfaces. Homes for concurrent turns are siblings, and
neither ruleset grants access to the parent directory or another turn's home.
The host kills the process group and deletes the private home at turn end.

| Claude capability                    | Hosted configuration                                                                                                                                                                                                                                                        |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Built-in tools                       | `options.tools: []` removes the native catalog, including Bash, file tools, search, WebFetch, WebSearch, and Agent. `ENABLE_TOOL_SEARCH=false` loads the six workspace MCP tools upfront. [Tool search settings](https://code.claude.com/docs/en/mcp#configure-tool-search) |
| Settings and repository instructions | `settingSources: []` excludes user, project and local settings. The adapter starts in an empty private home with no repository mount, `CLAUDE.md`, or endpoint-managed settings file.                                                                                       |
| Hooks                                | `disableAllHooks: true` disables configured hooks. The adapter's own SDK callbacks track ACP events and MCP tool IDs. Their code is part of the pinned runtime and any callback runs within the same confinement.                                                           |
| Slash commands                       | `--disable-slash-commands` disables CLI slash dispatch. A fixed prefix makes the ACP prompt plain text even when the user message starts with a slash.                                                                                                                      |
| Subagents, plugins and skills        | `agents: {}`, `plugins: []` and `skills: []` supply no extensions. The catalog excludes the Agent and Skill tools, so an advertised built-in agent definition cannot be invoked.                                                                                            |
| Local MCP configuration              | `strictMcpConfig: true` admits only the supplied workspace declaration. The ACP client implements no filesystem or terminal methods. [Agent SDK options](https://code.claude.com/docs/en/agent-sdk/typescript#options)                                                      |

In the pinned packages, `@agentclientprotocol/claude-agent-acp/dist/v1/acp-agent.js:8383`
selects the explicit tool list and `:3444` forwards filtered raw SDK messages.
`@anthropic-ai/claude-agent-sdk/sdk.d.ts:6961` defines the effective first-turn
`system/init` catalog. The host checks that it reports exactly the six
workspace MCP tools, the connected workspace server, the expected executable
version and private working directory, and empty skill and plugin lists. A
missing or unexpected catalog fails the turn before workspace tools or a
model request can proceed.

The host-provided MCP server offers `shell`, `read`, `write`, `edit`,
`search`, and `list`. Every call goes to the sandbox. Sandbox permissions
still govern shell and file edits.
Commands can run for up to five minutes within the turn. They return a
bounded output tail with both stdout and stderr, plus an exit status on failure.

The server issues Claude one model gateway token per live host lease. It
binds the token to the authenticated TLS peer, session, sandbox generation,
and host connection. The supervisor passes it to the confined process in
memory and the adapter supplies it to the CLI through its environment.
The lease is checked at the model gateway on requests and while they run.
The Anthropic API key stays at the server. Subscription credentials are
unavailable in hosted mode.

### Rollback

Set `ORCH_AGENT_EXECUTION_MODE=in_sandbox` and clear any project overrides
that select agent hosting to use in-sandbox execution for new sessions.
Existing sessions keep their recorded execution mode.

Disabling experimental Claude on either the server or the host prevents new
Claude claims. Stopping the host service prevents all new claims. A hosted
turn without an eligible host fails after a fixed 35-minute wait from its
original enqueue time. The runner stops polling that turn, and the session
returns to ready and can idle-stop. A claimed turn uses its host lease.

### Manual verification for the owner

1. On a Landlock-capable Linux host with runner TLS and an Anthropic model
   gateway route, enable experimental Claude and start a Claude Code session
   in a test project set to **Agent host**.
2. Ask Claude to list the checkout, search for a known string, read the
   matching file, write and edit a scratch file, and run `pwd`. Approve the
   edits and command. Check that the timeline records each operation, `pwd`
   identifies the sandbox checkout, and the model gateway records the turn.
   Ask it to read `/etc/passwd` via the workspace read tool and deny a second
   scratch-file write. Check that the read is rejected and the file is unchanged.
3. Let the sandbox sleep, then ask Claude what it wrote. Check that the
   sandbox wakes and the new host process uses the previous context.

The same Linux host can exercise the OS boundary independently of Claude.
Build the `agent-host-claude` target with the tag `agent-host-claude:test`.
From the repository root, run the launcher against the scripted fixture.
It proves that a confined process can write its own home, while a sibling
home's marker and a host shell both fail with `EACCES`. Exit 125 means the
kernel or container policy does not provide the required confinement.

```sh
docker run --rm --label orch.managed=true --network none \
  --cap-drop ALL --security-opt no-new-privileges --read-only \
  --tmpfs /tmp:rw,mode=1777 \
  --mount "type=bind,source=$PWD/apps/runner/test/fixtures/hosted-confinement.mjs,target=/opt/runner/runner.mjs,readonly" \
  agent-host-claude:test
```

## Tool latency

In the two-replica Postgres integration test on one machine, a hosted
workspace list took 79.4 ms from issuing the tool to receiving the result.
A direct directory listing on the same workspace took 0.1 ms. The added
time for that sample was about 79 ms, including the workspace adapter,
gateway checks and both polling intervals. A preceding run measured a
125.3 ms hosted round trip. Human approval and command runtime are separate
from that list measurement.

## Shared lifecycle and fake isolation

One confined agent process serves an active turn of a session. The
supervisor owns the gateway bearer and creates a private temporary home
for each child. It passes a minimal environment, no gateway bearer, and
only the prompt and bounded tool results through standard I/O. Node's
permission mode restricts the child to its immutable bundle and private
home, with subprocess creation disabled. The scripted child never
interprets prompt text as source code. This confinement is designed for
the trusted fake implementation. The experimental Claude isolation and gateway requirements are described
above. The fake uses no agent credential or model gateway grant.

Postgres leases each turn to one host connection. The workspace runner
checks the same sandbox generation and connection before accepting a step.
Sessions in a shared sandbox use the same recorded execution mode. Hosted
members keep separate turns and worktrees. Sandbox resource requests,
hardening requirements and capacity limits still apply to the shared sandbox.
If the host is busy or unavailable, an unclaimed turn waits up to 35 minutes
before failing with “No agent host accepted the turn.”
A lost host expires the lease and the runner fails the turn. A lost
sandbox fences the host out of the mailbox. In both cases a later turn can
use a fresh process. Interrupted tools are never replayed automatically.
The host destroys a child and its home after its turn. The sandbox can
then sleep normally. Wake retains the workspace and timeline, and the
next turn creates a fresh host process and supplies the conversation checkpoint.

| Feature            | Behavior in hosted sessions                                                                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live browser       | The browser and viewer remain sandbox-owned. A sandbox command can call `orch-browser open` with normal approval. The fake accepts `browse https://…`.      |
| Project scripts    | Setup, cleanup, and command cues execute in the sandbox.                                                                                                    |
| Files panel        | Listings, previews, and change summaries still use the sandbox checkout.                                                                                    |
| Idle stop and wake | The existing sandbox lifecycle applies. Hosted processes are already stopped between turns.                                                                 |
| Session handoff    | The existing ownership and continuation flows apply. In-place handoff happens between turns. A continuation uses the receiving project's current selection. |
| Model gateway      | The fake has no provider calls. Experimental Claude uses the Anthropic route with a per-turn gateway token.                                                 |

The hosted fake's script covers tool transport. Its sandbox-only fixture
flows for reviews, orchestrator tools and attachments are outside this script.
