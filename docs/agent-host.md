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

The available hosted driver is **Fake**. Create a fake session to try the
mode. Selecting another driver returns a conflict with its name and the
reason. The release evidence below was inspected without starting the
real CLIs.

| Driver                                   | Feasibility in this release | Evidence                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fake                                     | Supported                   | A scripted host process has an explicit workspace-tool client. List, fixed-string search, read, write and commands go through that client.                                                                                                                                                               |
| Claude Code, ACP 0.117.0 and SDK 0.3.341 | Partly                      | The adapter accepts `_meta.claudeCode.options.tools: []` and MCP replacements. Its v1 connection defines file and terminal client methods, but the normal tool path still runs through the SDK. There is no complete ACP replacement for the shipped local filesystem, terminal and search tool surface. |
| Codex, app-server 0.176.0                | Partly                      | `thread/start.dynamicTools` adds client-defined calls. Built-in workspace tools and sandbox policy still execute through app-server, and approval callbacks authorize execution. The shipped thread interface exposes no blanket replacement of that tool set.                                           |
| Gemini CLI, ACP 0.73.0                   | Partly                      | `AcpFileSystemService` delegates text I/O inside its workspace, with local fallbacks for other paths and its settings directory. The shell and search paths remain local. Tool exclusions can remove named tools.                                                                                        |
| OpenCode, ACP 1.19.6                     | Unsupported                 | Its ACP service forwards requests into the OpenCode runtime. ACP permissions and client file capabilities do not replace the runtime shell, search and filesystem toolset.                                                                                                                               |
| Aider 0.86.2                             | Unsupported                 | The driver wraps the CLI. Its edit handlers write locally and its command runner spawns locally. Interactive confirmations do not provide a client tool transport.                                                                                                                                       |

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

## Tool latency

In the two-replica Postgres integration test on one machine, a hosted
workspace list took 70.7 ms from issuing the tool to receiving the result.
A direct directory listing on the same workspace took 0.1 ms. The added
time for that sample was about 71 ms, including the workspace adapter,
gateway checks and both polling intervals. A preceding run measured a
125.3 ms hosted round trip. Human approval and command runtime are separate
from that list measurement.

## Isolation and lifecycle

One confined fake process serves an active turn of a session. The
supervisor owns the gateway bearer and creates a private temporary home
for each child. It passes a minimal environment, no gateway bearer, and
only the prompt and bounded tool results through standard I/O. Node's
permission mode restricts the child to its immutable bundle and private
home, with subprocess creation disabled. The scripted child never
interprets prompt text as source code. This confinement is designed for
the trusted fake implementation. A real driver would need its own enforced
tool boundary and a credential delivery grant scoped to its session. The
fake uses no agent credential or model gateway grant.

Postgres leases each turn to one host connection. The workspace runner
checks the same sandbox generation and connection before accepting a step.
A lost host expires the lease and the runner fails the turn. A lost
sandbox fences the host out of the mailbox. In both cases a later turn can
use a fresh process. Interrupted tools are never replayed automatically.
The host destroys a child and its home after its turn. The sandbox can
then sleep normally. Wake retains the workspace and timeline, and the
next turn creates a fresh host process and supplies the fake conversation checkpoint.

| Feature            | Behavior in hosted fake sessions                                                                                                                            |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live browser       | The browser and viewer remain sandbox-owned. A `browse https://…` prompt requests the sandbox's `orch-browser open` command with normal approval.           |
| Project scripts    | Setup, cleanup, and command cues execute in the sandbox.                                                                                                    |
| Files panel        | Listings, previews, and change summaries still use the sandbox checkout.                                                                                    |
| Idle stop and wake | The existing sandbox lifecycle applies. Hosted processes are already stopped between turns.                                                                 |
| Session handoff    | The existing ownership and continuation flows apply. In-place handoff happens between turns. A continuation uses the receiving project's current selection. |
| Model gateway      | The fake has no provider calls. Hosted provider credentials and model gateway use require a supported real driver.                                          |

The hosted fake's script covers tool transport. Its sandbox-only fixture
flows for reviews, orchestrator tools and attachments are outside this script.
