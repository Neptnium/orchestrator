# Architecture

This document describes how the system is built and why. It is the reference
for people and coding agents changing the code. Wire formats are in
[docs/protocol.md](docs/protocol.md); decisions and their alternatives are in
[DECISIONS.md](DECISIONS.md).

## Components

```
 browser / PWA ──HTTPS──▶ server (NestJS, one container, or several: "Several servers")
                          │  REST /api, SSE /api/sessions/:id/stream
                          │  and /api/projects/:scope/stream
                          │  WebSocket /api/sessions/:id/browser/stream (browser frames)
                          │  serves the built SPA
                          │  WebSocket /api/runner  ◀──────────── runner (in each sandbox)
                          │
                          ├──▶ Postgres (only source of truth, pg-boss jobs)
                          ├──▶ Redis (EventBus signals between servers, optional)
                          ├──▶ S3-compatible store (BlobStore shared by servers, optional)
                          ├──▶ Docker Engine (via socket proxy) or Kubernetes API ──▶ sandboxes
                          ├──▶ git host (GitHub App, optional) ──webhook──▶ /api/webhooks/github
                          └──▶ OTLP collector (traces, optional)
 Prometheus (optional) ──▶ /api/metrics (bearer token) or its own metrics port

 sandbox (restricted egress) ──▶ egress proxy ──▶ internet (allowed hosts only)
                                      └── POST /api/egress/decisions ──▶ server
```

| Component     | Path                | Role                                                                                                                                |
| ------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| protocol      | `packages/protocol` | Types and zod schemas for events, commands, runner messages and REST DTOs. Every package depends on it.                             |
| server        | `apps/server`       | Auth, sessions and sandboxes API, event log, SSE, runner WebSocket, background jobs, sandbox monitor, serves the SPA.               |
| web           | `apps/web`          | React SPA / PWA: login, session list, live session view.                                                                            |
| runner        | `apps/runner`       | Main process of every sandbox container. Drives an AgentDriver, numbers and buffers events, dials out to the server.                |
| sandbox image | `images/sandbox`    | Minimal Debian + Node image with the runner bundle, a headless Chromium and a sudo-capable `agent` user.                            |
| egress proxy  | `apps/egress-proxy` | Restricted sandboxes' only way out: HTTP CONNECT and plain HTTP to the hosts the server allows (`images/egress-proxy`).             |
| compose       | `deploy/compose`    | Server, Postgres, socket proxy, egress proxy, sandbox image build; profile `multi`: Redis, MinIO, a second server, a load balancer. |

## Domain model

- **User**: the first account is the instance administrator, created on
  the first-run setup page or seeded from the environment. Later accounts
  join the deployment organization through registration with an invitation
  or identity provisioning.
- **Agent account**: a credential a user gives the agents of their own
  sessions (`agent_accounts`, Settings, "Agent accounts"): a pasted key or
  token (sealed), or the agent CLI's own sign-in, whose credentials stay on
  a credential volume of the account (`orch-home-<id>`). One default per
  user and agent; the `AgentCredentialProvider` serves it, falling back to
  the server's environment. A CLI sign-in runs in a short-lived sandbox of
  its own (`agent_logins`). See docs/protocol.md, "Agent accounts".
- **Project**: a repository and its settings, scoped to the deployment
  organization through `projects.organization_id`: name, repository URL (never changes), default branch (read from
  the repository's `HEAD` at creation, else `main`), branch prefix, colour,
  initial, settings, archive time. Sessions belong to a project or to none
  (project-less chats). The project board (`GET /api/projects/:id/board`)
  places the project's workers in four stages with the protocol's
  `buildBoard`.
- **Sandbox**: an isolated execution environment (one Docker container and
  named volume, or one Kubernetes Pod and PersistentVolumeClaim). Has its own id, status and lifecycle, and one runner
  process. Status: `provisioning → starting → running → stopping → stopped`,
  or `crashed` / `failed`.
- **Session**: a conversation with an agent, owned by a user, attached to a
  sandbox (`sessions.sandbox_id`). Status: `provisioning → ready ⇄ running ⇄
waiting_permission → stopping → stopped`, or `crashed` / `failed`. It may
  belong to a project and has a role (`worker`, `orchestrator`, `reviewer`),
  a display title, a worker branch (`<prefix>/<slug>/root`, unique in the
  project), a parent session, pin and archive times, agent settings (model,
  effort, approval mode) and an **activity** (`starting`, `working`,
  `needs_input`, `idle`, `failed`, `stopping`, `stopped`). The activity and
  the last activity time are a projection like the status, stored with it
  in the transaction of each event (`nextSessionActivity`).
- **Orchestrator session**: each project owner has one current conversation,
  reserved on first open. Postgres enforces uniqueness across sandbox statuses.
  The first prompt starts a sandbox. Restart keeps the conversation ID and
  appends `session.restarted` before attaching a new runner at the next seq.
  The replacement agent receives an excerpt of earlier turns. Clear atomically
  archives the old conversation, requests its sandbox stop, and reserves a
  fresh conversation. Restart and Clear mark the replaced workspace for
  removal after its sandbox is terminal. The crash monitor reconciles this
  durable request and keeps the conversation log. The archive is available
  from the project home. Workers
  keep their original parent link. Ordinary session lists and the board omit
  the project's orchestrator conversations.
  Its agent's tools (list, create, message and stop the project's workers,
  read their recent output) run in its sandbox and ask the server over the
  runner WebSocket: one `orchestrator.request`, one `orchestrator.response`.
  A worker created this way has the orchestrator session as its parent; when
  it starts to wait (permission request, idle after a turn, failure) the
  server tells that session with a prompt whose source is `worker_waiting`.
  The answer of every request that changed something is stored, so a
  repeated request acts once, also across a restart.

- **Pull request**: the pull request of a worker's branch, one per session
  (`pull_requests` table, keyed by the session): the link, a copy of what
  the git host says (state, commits, checks, reviews, mergeability), the
  board's inputs derived from the same reading, and when to read it next.
  The session's automation toggles (`sessions.automation`) are read at each
  reading; what the server did by itself is in `pull_request_actions`. See "Pull requests"
  below.
- **Automation**: a prompt a project runs by itself (`automations` table),
  each run a new worker session of the project (`automation_runs`). Its
  trigger is a cron schedule (a pg-boss schedule per enabled automation),
  or a list of events with filters (branch pattern, provider) and a rate
  limit. The events are the ones the server already observes: the pull
  request sync's readings (CI failed or passed, opened, ready for review,
  changes requested, merged), the session log's terminal statuses (a worker
  finished or failed) and failed automation runs. The transaction that
  changes the state records the event (`automation_events`, unique per
  project and event id, kept only when an automation listens) and queues an
  `automation.event` job that offers it to the project's event automations:
  one receipt per automation and event (`automation_event_deliveries`), so a
  redelivered webhook or a resync never starts a run twice. Every event
  carries the chain of automations whose runs led to it (the sessions they
  created are in `automation_sessions`), and is never offered to them: an
  automation does not trigger itself, directly or through another. The
  run's prompt gets the event's details as `{{variables}}`. See
  docs/protocol.md, "Automations".

## Shared sandboxes

Each sandbox belongs to one owner and organization. A project session can
explicitly join a live sandbox of another session with the same owner and
project. Postgres records membership in `sessions.sandbox_id`, with the
sandbox row lock serializing admission and lifecycle transitions. A project
can opt in to sharing for workers started by its orchestrator. Session
quotas count each member and sandbox quotas count each physical sandbox.

The first session's clone stays on the volume as the repository for
additional Git worktrees. Each joining session gets a separate checkout,
branch state, Git credential helper, driver process, conversation, on-disk
event buffer and Chromium profile. All worktrees see the same Git objects
and refs. Sandbox-level dependency caches and network ports are shared.
A worktree prevents incidental file changes between checkouts. All agents
in the sandbox have the same trust boundary and can access its files and
credentials.

The runner uses one connection and token per sandbox. Session-bearing
requests and writes still validate current membership in Postgres. A stop
or driver failure retires the affected session. The last live session ends
compute, and a crash ends all live members. The volume survives until its
last retained session is deleted. Ownership transfer and continuation
handoff are unavailable after a sandbox has hosted shared sessions.

Idle sleep requires a durable confirmation from every live session. A
wake recreates the container or Pod on the retained volume, starts the
addressed session's driver, and releases queued work. Other drivers can
resume when work arrives for their session. The same lifecycle jobs,
provider interface, generation fencing and session event sequence apply
to both dedicated and shared sandboxes.

### Organization

A deployment has one organization after first-admin setup. Setup creates
the `organizations` row and its first owner in the same transaction.
Postgres limits the table to one row, enrolls new accounts at insertion,
and requires a membership for every account. The membership stores the
account's role. Cookie sessions and personal access tokens use the same
account and membership lookup. An explicit organization id in a scoped
route identifies the deployment organization.

The **Organization** settings page supports renaming, member roles and
invitations. The organization id, slug and project ids remain stable
across a rename. The organization schema and scoped URLs remain available
to organization-level features.

On upgrade from several organizations, the oldest row survives, with
ties broken by id. Each account keeps its highest role and accounts
without membership join as members. Projects move by id with their
sessions, artifacts, project memberships and project-level limits. Usage
totals and attachment usage follow the surviving organization. Settings,
secrets, exports, invitations and repository grants of discarded
organizations are dropped. Project references to external secrets are cleared
when their organization namespace changes, and formerly inherited names
are masked. See the [upgrade guide](docs/upgrade.md#upgrading-to-one-organization-per-deployment)
for migration logs and recovery.

## Data flow of a session

1. **Create.** `POST /api/sessions {name, repoUrl?}` inserts a sandbox row
   (`provisioning`) or locks the existing one for a shared attachment. It
   inserts a session row referencing it, writes the session's
   first event `session.created` (seq 1), inserts an `attach` command for the
   runner (carrying `nextSeq: 2`), and enqueues a pg-boss `sandbox.provision`
   job for new compute. All in one transaction.
2. **Provision.** The job generates a random runner token (only its SHA-256 is
   stored, in `runner_tokens`, with its scopes and the sandbox's new
   generation), asks the `SandboxProvider` to create the volume and the compute unit
   (`orch-sbx-<id>`) with `ORCH_SERVER_URL`, `ORCH_SANDBOX_ID` and
   `ORCH_RUNNER_TOKEN` in its environment, along with the internal TLS CA
   certificate, and starts it. Sandbox → `starting`.
3. **Connect.** The runner dials `wss://server:3443/api/runner`, verifies the
   server certificate against the provisioned CA, and presents
   `Authorization: Bearer <token>`. It sends `hello` with the last seq it holds
   per session and receives `welcome` with the last seq the server stored per
   session. Sandbox → `running`. The server then sends every pending command.
4. **Attach.** On the `attach` command the runner prepares the workspace
   (clones `repoUrl` into `/data/workspace` or creates a linked worktree), starts the session's
   `AgentDriver`, and emits `session.ready`. The runner reads project MCP
   declarations with the authenticated environment request and resolves their
   references in the sandbox. Agent CLIs start stdio MCP children and route
   remote connections through the configured egress proxy in restricted mode.
5. **Prompt.** `POST /api/sessions/:id/prompts` stores a `prompt` command and
   publishes a "commands pending" signal on the EventBus. The instance holding
   the runner socket sends it; the runner persists the command id, acks it,
   emits `user.message`, and runs a turn: `turn.started`, `assistant.delta`…,
   `tool.call`, `tool.result`, `permission.requested`, and so on.
6. **Events.** The runner appends every event to its on-disk buffer, sends it,
   and the server inserts it idempotently (`ON CONFLICT DO NOTHING`), updates
   the session status projection in the same transaction, acks, and publishes
   a "session events appended" signal. SSE streams read new rows from Postgres
   on that signal.
7. **Permission.** The UI posts `allow` or `deny` to
   `/api/sessions/:id/permissions/:requestId`; it travels as a command; the
   runner resolves the driver's pending request and emits
   `permission.resolved`.
8. **Stop.** `POST /api/sessions/:id/stop` stores a `detach` command and
   enqueues `sandbox.stop`. The command fences new input. The runner cancels
   any turn and emits its final `session.detached` event, which projects
   `stopping`. The job waits for it (bounded), removes the compute unit (the
   volume is kept until Delete), and writes `session.stopped`. A fatal driver
   error uses the same drain and cleanup path and ends with `session.failed`.
9. **Suspension and crash.** When configured, a deliberate server shutdown
   records live sandboxes as `sleeping` before stopping their compute. The
   sandbox monitor also records a runner's suspended exit as sleeping when the
   workspace volume survives. The next message uses the normal wake path.
   Unexpected exits or OOM kills mark the sandbox `crashed` and write
   `session.crashed {reason, exitCode, oomKilled}` to its sessions.
10. **Git.** A worker of a project is attached with its branch and the
    project's default branch as its base. When git needs a credential, the
    runner asks `POST /api/runner/sessions/:id/git-credential` with its
    runner token and gets a token of its own for the session's repository,
    valid an hour (read to fetch, write to push). What the runner reports
    about the branch (`branch.created`, `branch.pushed`) is kept in
    `session_branches`, as a hint.
11. **Pull request.** The agent asks through the runner
    (`pull_request.requested`), or the user through
    `POST /api/sessions/:id/pull-request`. The server opens it on the git
    host, from the session's branch to the project's default branch, or
    links the one the branch already has, stores the link
    (`session_pull_request_links`) and a `session.link_pull_request` or
    `session.fail_pull_request` command; the runner writes the event.

## Chat notifications and Slack approvals

The notification centre projects alerts from session events and other server
features. When a new alert is written, the same Postgres transaction queues
Slack and Teams delivery with pg-boss. Routing is by owner and provider, with
an account default and an optional project override or opt-out. Jobs carry
only the alert and destination IDs. The worker re-reads both and checks the
current route before sending. The EventBus continues to signal notification
centre changes.

Chat credentials are encrypted with the settings key using a dedicated
HKDF purpose and authenticated data bound to the destination ID, owner,
project and provider. Recipient URLs are write-only. Delivery permits
provider HTTPS endpoints, pins public DNS results and follows no redirects.

Slack interactive approvals verify the signed raw request, timestamp and
configured Slack identity. The button points to the exact approval event
that raised the notification. Under the session lock, the permission
answer path used by the web and Slack checks the request is still open and
allows one non-rejected outbox answer per event. Teams uses a webhook or
workflow to deliver notifications with session links. See
[chat notification setup](docs/chat-notifications.md).

## Organization usage, budgets and quotas

The accepted event-log transaction records newly inserted turn usage. The
gateway records provider totals in the transaction that appends the request
reading. Both accumulate in Postgres daily counters keyed by UTC date,
organization, project and user. Usage is attributed when recorded by the
server. A dirty month marker written with the counters prompts a pg-boss job
to replace that month's daily and monthly groupings for reporting. Workers
claim markers with `FOR UPDATE SKIP LOCKED`. A usage write that races the
refresh leaves a new marker if its totals were not yet visible to the job.
Pruning raw gateway requests or deleting a session does not remove its
accounted usage. The budget migration backfills surviving records at their
recorded dates and can only attribute old requests to an organization if
their session and project are still known.

A transaction-scoped organization advisory lock orders usage updates, quota
allocations, admissions and policy edits across server instances. Admission
reads the current month's counters directly. Concurrency quotas count the
durable nonterminal session and sandbox rows under the same lock used to
allocate them. The budget worker uses the existing notification receipts to
deduplicate soft warnings across workers and restarts. See
[Organization usage and budgets](docs/protocol.md#organization-usage-and-budgets).

## Project sandbox images

Session creation snapshots the project's image selection and the Dockerfile
source branch on its sandbox row.
The driver still determines the installed official base. The provision job
checks the installation allowlist before pulling a project reference and
opens the project's matching registry login only for that pull. Logins are
sealed in Postgres using a registry-specific key derived from
`ORCH_ENVIRONMENT_KEY`, with the project id and registry authenticated.

For repository builds the server fetches the default branch into a temporary
bare Git repository, pins the HTTPS connection to a public address, and sends
the bounded committed tree and validated Dockerfile to Docker. The build
receives no runtime environment or credentials. The image cache is
rebuildable Docker state, keyed by installation, project, base image ID,
Dockerfile path and archive. The sandbox row holds the bounded build result
and output, which the session status snapshot carries.

Image preparation runs before taking the sandbox row lock. Installations
with custom images enabled can provision up to three sandboxes in parallel,
bounded by the active sandbox limit. The provision job rechecks its claim
and verifies the sandbox is still provisioning before persisting the log or
creating the container. A stop can complete during a pull or build.

The server checks Docker's reported root filesystem layer prefix against the
installed official base. It creates the sandbox using the verified
image ID and checks for the runner bundle with a Docker metadata request
before starting it. No container exec is involved. A rejected image ends
the session through the normal provisioning failure path. Setup and the
admin trust model are described in [Project sandbox images](docs/sandbox-images.md).

## Pull requests

Optional: everything here is off without a git host (`ORCH_GIT_HOST`).

1. **Follow.** A dispatcher pass every 5 s starts to follow each worker that
   has a branch and a repository (a `pull_requests` row), claims the rows
   that are due and enqueues one `pull_request.sync` job per session, in one
   transaction.
2. **Read.** The job reads the git host through `GitHostProvider`, outside
   any transaction: the open pull request of the session's branch until one
   is linked, then the pull request, its commits, the checks of its head
   commit, its reviews and review comments. Reads are conditional requests;
   an unchanged answer costs no rate limit.
3. **Store.** One transaction, with the session and the row locked, writes
   the copy and the board's inputs (the protocol's mapping functions), the
   next time (often while checks run, rarely when quiet, never once closed
   or merged, later after a failure), the automatic actions, and the
   completion of the job. An attempt that lost its claim commits nothing.
4. **Act.** With a toggle on: a prompt to the worker when the checks failed,
   the pull request conflicts, or review comments arrived (a `session.prompt`
   command with a `source`), or the session archived when the pull request is
   merged. Each action is first recorded under a unique key, so it happens
   once across restarts, retries and server instances.
5. **Show.** `SessionSummary.pullRequest` is joined from the row wherever
   sessions are read, so the board and the sidebar move with it;
   `GET /api/sessions/:id/pull-request` and the `pull-request` frame of the
   session stream carry the detail. `autoFixInProgress` is a projection of
   the session's log, refreshed on the bus signal of each ingest.
6. **Webhook.** A signed delivery of the GitHub App makes the pull requests
   it names due now. It carries no data into the system; polling continues
   without it.

Details, periods and failure handling: docs/github.md.

## Issue tracker intake

A project has one active link in `project_issue_trackers`. GitHub Issues
uses the ranked GitHub App connections for the project's repository, with
repository-scoped Issues tokens. Jira Cloud and Linear use API tokens; the
server encrypts these credentials separately from project environment values
and source control credentials. A link scopes issue reads to the repository,
Jira project, or Linear team.

The composer polls the active search every 30 seconds. On session creation,
the server fetches the selected issue again and commits the `session_issues`
association and initial prompt alongside the normal attach and provision
commands. Replacing the tracker scope or unlinking removes its delivery
associations. Updating credentials for the same scope preserves them.

The issue comment dispatcher polls the `pull_requests` projection every
15 seconds, claims one pending `session_issues` row at a time with
`FOR UPDATE SKIP LOCKED`, and performs a bounded provider call. It stores
the provider comment id and delivered text when the call succeeds, backs
off on failures and edits the comment when the PR URL, state or checks
change. Several updates between polls can collapse into the latest status.
The external comment create and the local commit are separate, so losing a
successful create response can leave a duplicate after retry. The worker
uses the same persisted projection for webhook-triggered and periodic PR
updates.

## The pluggable interfaces

Each interface lives with its implementations and is selected by configuration
in the server's (or runner's) module wiring. Adding an implementation means:
implement the interface, add a config value, add a branch in the factory,
add tests that run the shared contract tests if they exist.

| Interface         | Package | Tonight                                                                                   | Selected by                  | Later                  |
| ----------------- | ------- | ----------------------------------------------------------------------------------------- | ---------------------------- | ---------------------- |
| `AgentDriver`     | runner  | `FakeAgentDriver` (default), `ClaudeCodeDriver` (ACP), `CodexDriver` (`codex app-server`) | per session (`driver` field) | more agents            |
| `SandboxProvider` | server  | `DockerSandboxProvider` (default), `KubernetesSandboxProvider`                            | `ORCH_SANDBOX_PROVIDER`      |                        |
| `EventBus`        | server  | `InMemoryEventBus` (default), `RedisEventBus`                                             | `ORCH_REDIS_URL` set         | Postgres LISTEN/NOTIFY |
| `BlobStore`       | server  | `LocalDiskBlobStore` (default), `S3BlobStore` (AWS S3, MinIO, R2)                         | `ORCH_S3_BUCKET` set         | more stores            |
| `GitHostProvider` | server  | `GitHubGitHostProvider` per GitHub App connection, wrapped as a `SourceControlProvider`   | the connection's provider    | GitLab                 |

- **AgentDriver** is shaped around structured events (assistant chunks, tool
  calls and results, permission requests with allow/deny, turn completed,
  errors). A driver receives a context with `emit(event)` and
  `requestPermission(request): Promise<decision>`, which maps directly onto
  ACP's client `requestPermission` and Codex app-server approval requests.
- **SandboxProvider** creates, starts, stops, inspects, lists and removes
  sandboxes. The server never talks to agents through it: no exec, no attach.
  Kubernetes stages the Pod behind a scheduling gate after creating the PVC
  and policy. Starting removes the gate. The Pod runs once, and its status and
  Pod IPs supply crash detection and runner address verification. Stop drains
  and deletes the Pod and policy, and the final sandbox Delete removes the
  claim. Postgres tracks the sandbox lifecycle for both providers.
  See [Kubernetes sandboxes](docs/kubernetes.md) for deployment and kind testing.
- **EventBus** carries small signals, never data: "events appended for session
  X", "session X changed", "the pull request of session X changed", "project
  scope X changed", "commands pending for sandbox Y". Receivers re-read
  Postgres. Project streams compare each fresh
  read with what their client holds and send the differences. A lost
  signal costs latency. Streams also re-read every 10 s, and the runner
  gateway re-reads the command outbox every 2 s. `RedisEventBus` runs this
  server's handlers in-process and publishes each signal on one Redis
  channel per installation (`orch.bus.<ORCH_INSTANCE_ID>`) for the other
  servers, which check its shape and keep its ids only.
- **BlobStore** stores opaque byte blobs by key: large tool outputs
  referenced from events (payloads above a size threshold), attachments and
  artifacts. Only the server creates keys
  (`sessions/<session>/events/<seq>/output.txt`), only for an event it is
  inserting for the first time; a runner-supplied reference is refused, and
  an output is served only from its own session's namespace. Its byte limits
  (object, session, store) hold for every server: `LocalDiskBlobStore`
  derives its usage from its directory (one server), `S3BlobStore` keeps it
  in Postgres (`blob_objects`, `blob_reservations`, under one advisory lock)
  and publishes a blob only once its whole stream was verified.
- **GitHostProvider** is the git hosting service: it says which repository
  URLs are its own, issues a short-lived credential for one repository and
  the permissions a caller names, reads branches, opens pull requests, and
  reads their commits, check runs, statuses, reviews and mergeability.
  Optional: without configuration it reports "not configured". Sandboxes get
  their git credentials from it and sessions their pull request (see
  docs/github.md); it keeps only rebuildable caches (the tokens of its own
  calls until shortly before expiry, answers for conditional requests). A
  credential handed to a sandbox is never cached.
- **SourceControlProvider** (`apps/server/src/source-control/`; contracts in
  docs/protocol.md, "Source control"). The server works with several source
  control connections at once, added by an admin from the app:
  - **What a connection is:** a GitHub App, or a GitLab user. Each has a
    provider (`github`, `gitlab`), a version control system (`vcs`, `git`
    today) and the capabilities it declares (fetch and push credentials,
    branches, change requests, checks, reviews, webhooks). A provider
    declares push only for a credential it confines to one repository,
    reads included: GitLab's sandboxes push only on gitlab.com, or through
    External bots with an administrator's connection, and fetch otherwise.
  - **What replaced `GIT_HOST_PROVIDER`:** a `SourceControlProvider` per
    connection, and `SourceControlRegistry`, which ranks the connections that
    may serve a repository URL (`rankSourceControlConnections`) at each use
    and moves to the next one only when the provider says the first is not
    installed on the repository. Each provider plugs a kit into it
    (`SOURCE_CONTROL_PROVIDER_KITS`: build a client, check a connection,
    revoke its grant). Secrets are sealed in Postgres
    (`source_control_secrets`, a key derived from `ORCH_ENVIRONMENT_KEY`).
  - **What stays:** `GitHostProvider` is kept unchanged as the operations of
    a `git` connection. GitHub's and GitLab's implementations implement it,
    and the registry wraps them. The `ORCH_GITHUB_*` App stays, as the
    fallback connection.
  - **The runner:** its workspace operations remain git-only, named per VCS
    (`git.credentials`, `git.branches`, the git credential route).

## Event log and resend protocol

`session_events(session_id, seq, type, payload jsonb, created_at)`, primary key
`(session_id, seq)`. Rows are never updated. They are deleted only with their
session, when a terminal session is deleted (`DELETE /api/sessions/:id`),
which removes its whole history on purpose. An identical resend of a stored
event is a harmless duplicate; a different event at a stored seq is reported
(`seq_conflict`) and closes the connection instead of being skipped.

Who assigns `seq`:

- The **runner** assigns `seq` for events it produces, per session, starting
  at the `nextSeq` given in the `attach` command, and persists its counter.
- The **server** writes events while no runner owns the sequence: before
  attach (`session.created`), when fencing off a lost buffer
  (`session.recovering`), and when ending the session (`session.stopped`,
  `session.crashed`, `session.failed`), using `max(seq) + 1`. After a terminal
  state, runner events for that session are rejected. This keeps a single
  total order per session without races. When a terminal event may hide
  events the runner never delivered (a stop forced after the detach deadline,
  or any crash), the server first writes `session.history_incomplete`: the
  loss is visible, not recovered.
- Only the sandbox's current runner connection writes: a connection replaced
  by a newer one has its queued messages dropped, and the ingest re-checks
  this under the session lock, before writing and again just before commit
  (a replaced writer's transaction rolls back). A `welcome` waits until
  every ingest in progress for the sandbox, from a replaced or already
  closed connection, has committed or rolled back, so its watermarks
  include it. Across servers the fence is in Postgres: a hello records its
  connection's id and server on the sandbox row with the sandbox's runner
  tokens locked `FOR UPDATE`, so it waits for the writes in progress of a
  connection it replaced on another server, and every later write of that
  connection (which locks the tokens `FOR SHARE`) sees the new id and is
  refused; that server then closes it (`sandbox.runner` signal).

Runner side, per session, on the sandbox volume (`/data/runner/sessions/<id>`):

- `events.jsonl`: every event, appended (and flushed) before it is sent. A
  failed, short or unflushed append is truncated back to the last good
  length, and the store then refuses every later append (queued ones
  included), so no other event can take the failed seq.
- `state.json`: `nextSeq`, `ackedSeq`, processed command ids, queued prompts.

A failed append, state save, command record, rewind or replay read stops the
session's runtime before the agent runs again (the running turn is aborted,
the driver closed), and the store refuses further writes. The runner then
reloads the session from disk with backoff (1 s doubling to 60 s while failures continue),
exactly as a new runner process would: an interrupted turn is closed with
`runner_restarted` and prompts not yet started run. The runner reconnects to
retry delivery if the session dropped a command or its replay failed. A prompt
whose `turn.started` was already written ends with an
error.

A missing state or log file, an invalid complete record, or a gap in the
durable buffer makes the runner omit that buffer from its next hello. The
runner advertises independently recorded workspace directories. After the
previous connection's writes settle, the server compares this inventory with
Postgres. For a live session that lost its buffer but still has its prepared
workspace, one transaction locks the session, retires outstanding commands,
writes `session.recovering`, and queues a replacement attach at the next
sequence. The marker clears live turn, permission, queue, browser, script and
task projections. If the socket drops before the replacement attach is
applied, the durable command is sent again. Git configuration is refreshed
in the existing checkout and the agent starts a new conversation there.
For project orchestrators, the replacement receives the same bounded
Postgres context as a manual restart. The Postgres transcript remains
visible. Uncommitted events and interrupted or queued work cannot be
reconstructed safely. The recovery transaction checks the runner's stored
connection grant, so the fence also holds when it reconnects through
another server.

Docker reports `volume_missing` when it confirms the named volume of a
missing container is gone. Kubernetes reports a missing Pod through the
ordinary sandbox crash path. On either provider, when a connected runner
loses its buffer and cannot verify its workspace, the server marks the
history incomplete, ends the session with `workspace_unavailable` and
schedules cleanup if this was the sandbox's last live session. A pending
stop keeps ownership of its terminal transition.

On every (re)connection: runner `hello {sessions: [{sessionId, lastSeq}]}` →
server `welcome {acked: {sessionId: lastStoredSeq}}` → runner resends every
buffered event with `seq > acked`, in order, then continues live. Frames are
planned by encoded size (about 1 MiB); an event too large for one frame is
sent as ordered `event.chunk` parts that the server reassembles. The runner
reads the backlog a page at a time and pauses event sends at 4 MiB in the
socket's write queue, resuming as the socket drains. The server
acks cumulatively (`ack {sessionId, upToSeq}`) after the insert commits. The
runner reconnects with capped exponential backoff, so a server crash only
delays events if the server returns before the optional orphan stop deadline.
On expiry the runner suspends and keeps its event buffer for the next wake.

Commands are rows in `runner_commands` (pending → acked or rejected).
The runner persists a receipt with recoverable command state before it acks.
It keeps the receipt until the server confirms the row is settled. Upgraded
runners reconcile receipts on reconnect. An overdue command is retried
on the same connection. The input API serializes enqueue with stop and
tells callers that stop may cancel queued commands. SSE clients resume with
`Last-Event-ID` (or
`?after=`): the server replays rows with `seq > id`, then follows live.

## Backups and restore

The Compose backup profile uses `pg_dump` and archives the local blob volume
under the same backup name. A Postgres table lock excludes blob deletions
between the dump's database snapshot and the finished archive. Restore starts
with fresh volumes and a transactional `pg_restore`. See
[Backups and recovery](docs/backup-recovery.md) for scheduling, retention and
what happens to sessions that had been running at the time of the backup.

## Live browser

A session's agent can drive a Chromium inside its sandbox, and the user
watches it live (wire format: docs/protocol.md, "Live browser"). Three
channels, by what each carries:

- **State** (opened, navigated, agent browsing, closed) is small and
  durable: runner events in the session's log, like any other. The URL bar
  and the "Agent is browsing" indicator work from the log alone.
- **Commands** of the user (navigate, back, forward, reload) and the start
  and stop of the frame stream are a request and a response on the runner
  WebSocket: not stored, not resent, lost with their connection, like the
  workspace RPC. `POST /api/sessions/:id/browser/commands` answers 204 once
  the runner did it.
- **Frames** are binary WebSocket frames: runner to server on the runner's
  existing connection, then server to each viewer on
  `GET /api/sessions/:id/browser/stream`. They never enter `session_events`,
  Postgres, the BlobStore, the EventBus or a log line.

**Runner** (`apps/runner/src/browser`). One browser per session, started at
the agent's first `orch-browser` command or at a user's navigate, with an
empty profile under `/data/runner/browser-profiles` that is removed when it
stops. The runner attaches over the DevTools protocol on a random loopback
port. `browser.navigated` is written at most once a second, with the latest
state. The browser closes after ten minutes without use or viewer (`idle`),
when its process dies (`crashed`), when the agent closes it, and without an
event when the session is detached or ends. It never outlives the runner:
the runner holds a pipe the browser exits on, so even a killed runner takes
its browser with it. When a recovered session's log still shows an open
browser, the new runner records `browser.closed` with reason `crashed`.

**Frames only flow while somebody watches, and only the latest.** The first
viewer of a session makes the server send `screencast_start`; the last one
leaving, `screencast_stop`. The relay sends the stop for that stream even
while other browser requests are pending, and cleans up a start whose
reply timed out. The runner keeps one pending picture and
acknowledges each picture to Chromium when it sends or drops it. A newer
picture replaces the one still waiting. The runner sends when the socket has
at most 256 KiB waiting and 100 ms have passed since the previous frame.
A picture above 512 KiB is dropped and the stream lowers its
JPEG quality, then its size. The server does not rely on the runner's
pacing: each stream's frames pass a rate cap of frames and bytes per second
(`ORCH_BROWSER_RELAY_MAX_FRAMES_PER_SECOND`, 20, and
`ORCH_BROWSER_RELAY_MAX_BYTES_PER_SECOND`, 8 MiB, in bursts of up to one
second's worth), set above what a runner sends, so that a misbehaving or
compromised runner cannot make it relay an unbounded stream. The excess is
dropped, never queued, and counted in a log line at most every ten seconds
per stream. The server relays the bytes it checked,
unchanged, to each viewer whose socket has room and skips the frame for the
others, so a slow viewer delays nobody. It keeps one frame per watched
session in memory, only while that session has a viewer.

**The agent** drives the browser with the `orch-browser` command on the
sandbox's `PATH` (open, click, type, press, text, wait, scroll, eval,
screenshot, back, forward, reload, status, close). The runner owns the
browser. The command uses `/data/runner/tools.sock` (mode 0600), shared with
the Git credential helper, `orch-pr`, `submit_review`, and the orchestrator
commands. Drivers pass `ORCH_RUNNER_SOCKET` and `ORCH_SESSION_ID` in the
agent's environment.

**Server** (`apps/server/src/browser`). `BrowserRelay` checks every binary
frame (layout, a session watched through that very runner connection, the
stream it started) and drops anything else, so a sandbox cannot show its
pictures to the viewers of another session. Then the stream's rate cap
(`FrameRateLimiter`). At most four viewers per
session and eight requests waiting per runner connection. With several
servers, a viewer or a command reaching a server that does not hold the
runner is handed over to the one that does ("Several servers"), so all the
viewers and frames of a session meet on one server and these limits stay
exact.

## Several servers

Several servers of one installation can run behind a load balancer, on one
Postgres. They need Redis (`ORCH_REDIS_URL`) and S3 (`ORCH_S3_BUCKET`), the same
settings and `ORCH_INSTANCE_ID`, and each server reachable by the others at
`ORCH_INTERNAL_URL`. No sticky sessions: any server answers any request. The
compose profile `multi` runs two (docs/docker.md, "Several servers").

- **Registry.** Each process start is a server with a random id
  (`server_instances`): its URL and a heartbeat every 5 s. A server whose
  heartbeat is 30 s old is gone; it deletes its row when it stops.
- **Runners.** A runner holds one WebSocket, to one server, reached directly
  (never through the load balancer: its address is checked). Its hello
  records that server and the connection on the sandbox row
  (`runner_server_id`, `runner_connection_id`); only that connection, or its
  server before the hello, clears the record, and the runners of a gone
  server are released by the others. Clearing keeps the connection id, so
  the connections it replaced stay refused until the next hello. A server
  that still holds the latest connection of a released record records it
  again: at once when it finds it was taken for gone, and at every 15 s
  liveness pass (a release that raced its recovery).
- **What needs the runner.** Commands go through the outbox and the
  `sandbox.commands` signal, so the server holding the runner sends them.
  Workspace previews, browser commands and the browser's viewer stream are
  requests to the runner itself: a server without it forwards the request,
  as received (the user's cookie and `Origin` included), to the server
  holding it, which authorizes it again. Forwarded once at most
  (`x-orch-forwarded-by`); a server that cannot be reached is answered with
  `runner_unavailable`, as before, and the client retries. A watch whose
  runner came back on another server ends with `runner_unavailable`, and the
  viewer's retry reaches it. Frames never touch the EventBus.
- **Streams and background work** read Postgres on bus signals, which Redis
  carries to every server; jobs are pg-boss's, and the periodic passes
  (pull requests, waiting workers, reviews, automations, the sandbox monitor,
  blob cleanup) claim or lock their rows, so any number of servers run them.
  A blob write's cleanup intent is leased while it is written, so another
  server's sweep never deletes it. Issue-comment delivery claims its link
  row, outgoing webhooks lease each attempt, and delivery workers share
  pg-boss. Agent sign-in reconciliation claims rows before starting a
  container or removing a container or home volume. Builders lock matching
  Dockerfile inputs through the shared image cache check and build.
- **Admission.** Login, personal access token and automation quotas hold
  across replicas. A replica joining during first-run setup preserves the
  live issuer's token. Restricted egress uses a shared proxy credential
  file and reserves each denial notice window in Postgres alongside the
  command that reports it.
- **Redaction.** Configuration secrets are each server's own. Each replica
  recognizes issued git tokens by their format. Before returning sealed
  project or inherited organization values, the server snapshots their
  ciphertext and sealing scope for the sandbox in Postgres. External
  provider values stay in memory. Ingestion reads the snapshots even if the
  `project.environment` signal was missed or a variable has since been
  replaced. The snapshots are resealed at key rotation and removed with
  the sandbox. If a snapshot cannot be opened, the server logs the count
  and continues redacting the values it can open.
- **Kept per server on purpose**: the inbound frame and chunk budgets of
  runner connections (they bound this process's memory), the login and setup
  checks in flight (CPU), and rebuildable git host ETags and GitHub
  installation grants. The configured GitHub App's latest reach and health
  check, GitLab OAuth grants and model routing documents are read from
  Postgres on use. The model gateway tracks the requests
  this server relays, ending them through bus signals and a 15 s re-check.

## Data lifecycle

Postgres holds organization retention periods, account erasure deadlines and
single-use export state. Background workers serialize lifecycle mutations
with a transaction lock and claim external cleanup intents with row
locks. Session erasure uses the sandbox and runner-token lock order,
removes the session and its event log as a unit, then deletes the
unreferenced sandbox row. Another worker can retry compute and volume
removal after that transaction commits. The event bus carries only
invalidation and sandbox-end signals.

Postgres tracks which sessions reference each composer attachment. File
deletion requires an unreferenced row. Deleting the row records a durable
blob deletion intent. The archive job reads a repeatable snapshot and
coordinates with the blob sweep while streaming bytes. Its compressed
chunks and completion state commit together in Postgres. Redemption
spends the signed link under a row lock before streaming, so any server
can handle the download and only one can start it.

The erasure transaction reduces affected audit events to their action
envelopes through a restricted update path. Periods, ownership rules
and surviving fields are described in [Data lifecycle](docs/protocol.md#data-lifecycle).

## Observability

Details, the metric list and a dashboard: docs/observability.md.

- **Metrics** (`apps/server/src/observability`). Prometheus instruments in a
  registry per server module (`Metrics`), with low-cardinality labels only
  (route templates, status codes, protocol enums; never an id). Counters
  live in the instance's memory, which is acceptable for metrics: they
  restart at zero with the process, as Prometheus expects, and hold no
  state the product needs. Everything that describes the installation
  (sandboxes and sessions by status, the command outbox, job queues) is read
  from Postgres and pg-boss at scrape time, so every instance reports the
  same values and nothing is cached between scrapes. Served only when
  configured: `GET /api/metrics` with a bearer token, or a listener of its
  own (`ORCH_METRICS_*`).
- **Traces**. OpenTelemetry, off unless `ORCH_TRACING_OTLP_ENDPOINT` is set;
  then `main.ts` loads the SDK before the server and registers it
  process-wide. Spans: each HTTP request (a new trace, whatever the client
  sent), each Postgres query inside a span (through Kysely's query hook),
  each GitHub or GitLab call, each runner message and command, and pg-boss's
  own job spans; a job carries the trace context of the request that queued
  it. Log lines inside a sampled span carry `trace_id` and `span_id`.
- **Health**. `/api/health/live` never touches the database;
  `/api/health/ready` checks that Postgres answers and that every migration
  of the build is applied, and is what the compose healthcheck asks.
- **Runners** report no metrics of their own; what is not measured is listed
  in docs/observability.md.

## Security model (tonight)

- **Users**: one admin, password hashed with scrypt, opaque random session
  token in an HTTP-only, `SameSite=Lax` cookie, stored hashed in
  `auth_sessions`. Mutating requests are refused when `Sec-Fetch-Site` says
  cross-site or when a supplied `Origin` differs from the direct request
  origin (scheme, host and port) or the configured `ORCH_PUBLIC_ORIGIN`.
  Forwarded host and scheme headers are ignored. Mutations require JSON.
  Logout, cancel, stop and delete also accept empty requests. `AuthService`
  knows how passwords are checked; single sign-on (below) verifies identities
  in `sso/` and opens the same sessions (`insertLoginSession`). The
  admin password is changed with the `reset-admin-password` command, which
  also revokes every login session. Postgres limits login attempts per IPv4
  address or IPv6 `/64`, with a second quota per email within that address or
  prefix. Each server allows one password check per address or prefix and
  four in total.
  The login address comes from the socket by default. A reverse proxy can
  overwrite `X-Real-IP` with the client address. The server accepts that
  header only from a socket peer matching `ORCH_TRUSTED_PROXIES`.
- **Host and Origin**: HTTP requests and WebSocket upgrades validate their
  single Host field before routing. The app, runner and metrics listeners
  allow the configured public and internal names, exact entries in
  `ORCH_ALLOWED_HOSTS`, and literal loopback, private and link-local
  addresses. The dedicated preview listener validates its own per-session
  hostnames. The checks use Host directly. A refused Host returns 421
  with configuration guidance and emits a rate-limited warning. Mutations
  and viewer and runner upgrades reject cross-origin browser requests. The model gateway admits
  machine clients without an Origin. The SAML assertion consumer instead
  verifies its signed assertion and browser-bound request.
- **User streams**: session events, project board, notifications, browser
  viewers and authenticated preview WebSockets share an installation-wide
  concurrent limit per account, with a second limit for personal API tokens.
  Ordinary preview HTTP requests use the bounded relay queue.
  Postgres leases serialize admission across replicas. Disconnects release
  their reservations. Each replica renews eligible leases in one batch at
  most every 30 seconds. The lifecycle cleanup job sweeps expired rows.
  At capacity, new streams receive HTTP 429 so established streams can
  finish normally.
  SSE streams read on EventBus signals with a 30-second fallback and share
  idle authorization reads by credential and scope.
- **Sandbox capacity**: the existing Postgres allocation lock orders new
  sandboxes, wakes and owner transfers across replicas. The allocation
  transaction checks the global limit and any configured organization,
  project and user caps. The project attribution is stored on the sandbox. Starting, waking and
  stopping occupy a slot. Sleeping and failed wake attempts release it.
- **First admin**: set `ORCH_ADMIN_EMAIL` and `ORCH_ADMIN_PASSWORD` together
  (automated installs, the e2e) and the admin is seeded on the first start
  (compose fills in one left out with its former default, so older `.env`
  files keep working; the server alone refuses one without the other).
  Leave both unset (the compose default) for the first-run setup: while no
  account exists ("setup needed", always read from Postgres), the first server
  issues a random 256-bit token, stores only its SHA-256 with a one-hour
  expiry (`setup_tokens`, one row, shared by every replica) and prints it
  once in the logs. That log line is the one place a secret is logged on
  purpose: the token is registered with the redactor and only that line
  skips redaction (and the log level). `POST /api/setup` with the token, an
  email and a password creates the admin and logs it in. The token is
  compared in constant time after the password rules of a reset (8
  characters, not the placeholder); setup has a separate global quota
  (five per 60 s, four checks in flight per server).
  One transaction locks `users` against inserts, checks that no account
  exists and that the locked token row still matches and is live, inserts
  the admin, deletes the token and opens the login session, so concurrent
  requests create one admin, never two. Once any account exists the route
  answers 409 and no token is printed again; `GET /api/setup` says only
  whether setup is needed. Threat model: the token protects the window
  between the first start and the setup. Whoever can read the server's logs
  in that hour (the host's Docker users, `docker compose logs`, any log
  shipping or backup) can create the admin before the owner; nothing else
  can, short of guessing 256 bits. Anyone who can reach the server in that
  window can spend the global quota and delay the setup a minute at a time,
  not take it over. A later startup replaces the token once its issuer is
  gone or the token has expired.
- **Single sign-on** (OpenID Connect, [docs/sso.md](docs/sso.md)): an admin
  adds identity providers (issuer URL, client id and secret, allowed email
  domains, password login on or off). The server reads the issuer's
  discovery document before storing one and refuses a document whose issuer
  differs, without the code flow or `S256`, signing ID tokens only with
  symmetric algorithms, or naming a non-`https:` endpoint (`http:` only on
  a loopback host). The client secret is write-only and sealed like project
  environment values (AES-256-GCM, key derived from `ORCH_ENVIRONMENT_KEY`
  with its own HKDF info `sso-secrets-v1`, bound to the provider's row,
  sealed again with the current key at start). The library is `jose`
  (6.3.1) with the standard primitives, not a full client library: the
  checks are ours and tested against a fake provider
  (`apps/server/test/fake-oidc.ts`).
  A sign-in is a row of `sso_flows`: the SHA-256 of its 256-bit `state`, of
  its `nonce` and of a binding cookie (`orch_sso`, HTTP-only,
  `SameSite=Lax`, ten minutes, path `/api/auth/sso`), and its PKCE verifier
  sealed. The callback consumes it in a short transaction before the
  provider is asked anything: single use, ten minutes, and only from the
  browser that started it (a callback link given to someone else signs
  nobody in: login CSRF). Each provider has its own callback URL (by slug),
  and the RFC 9207 `iss` parameter is checked when the provider sends or
  announces it (mix-up). The code is exchanged with the client secret and
  the verifier, outside any transaction. The ID token is checked with
  `jose`: signature against the provider's key set (asymmetric algorithms
  only), issuer, audience and `azp`, `exp` and `iat` (60 s of skew), `sub`,
  then the nonce. Key sets and discovery documents are cached 15 minutes in
  each server's memory (caches only); a key set is fetched again once per
  validation when no key matches the token's key id, which follows key
  rotation, and only tokens the server obtained itself are validated, so a
  caller cannot drive those fetches. `email_verified` is required (Entra
  ID's `xms_edov` counts as the same); the userinfo endpoint fills a missing
  email when its `sub` matches. Accounts: the link (provider, subject) in
  `sso_identities` first, so a changed email keeps working; else the account
  with that verified email, linked now (one identity per account and
  provider); else a new account without a password when the email's domain
  is allowed; else refused. The last two steps need a provider that is
  authoritative for the address: with Google (recognized by its issuer) only
  a Gmail address or a Workspace account (`hd`), since a third-party address
  on a consumer Google account was verified once and its mailbox may have
  changed hands (`email_not_authoritative`). One transaction, under an advisory lock on the
  email, does that and opens the login session; a new account goes through
  `SsoUserProvisioning` in it. The account insert enrolls it in the deployment organization.
  `users.password_hash` is nullable: such accounts are unknown to password
  login. A provider with password login off refuses a verified password for
  its linked accounts and its domains (403 `sso_required`), never for the
  first account (the admin), so a broken provider cannot lock the instance
  out. Starting a sign-in is limited to 10 per minute per address or IPv6
  `/64` (Postgres). Logout is local.
- **SAML** ([docs/sso.md](docs/sso.md)): instance administrators pin signing
  certificates from IdP metadata and scope providers to the instance or an
  organization. Node-SAML validates the assertion signature and returns
  only the verified assertion for identity and bearer-condition checks.
  Postgres consumes the browser-bound AuthnRequest and records accepted
  assertion IDs. Account linking shares the OIDC transaction and checks the
  organization's membership for an existing account on a scoped provider.
- **SCIM** ([docs/sso.md](docs/sso.md)): each directory uses an independent,
  hashed bearer credential. Postgres scopes the directory's accounts and
  groups to that organization. Provisioning can grant up to organization
  admin through explicit mappings. Deactivation is serialized with login,
  token issuance and sandbox creation. It disables access while retaining
  the membership, revokes browser sessions and personal tokens, and enqueues
  owner session stops through the normal detach and cleanup path in the same
  transaction. Reactivation updates the same membership using current
  directory mappings.
- **Runners**: one random token per sandbox, only its hash stored, presented
  as a bearer token on the WebSocket upgrade and on the routes under
  `/api/runner`. Docker authentication also checks the direct TCP peer
  against the running container's current address on the sandbox network.
  A token carries scopes (`events`, `agent_credential`, `git`, `agent_host`),
  stored with its hash. The WebSocket and each route check the one they need
  (`insufficient_scope`). Hosted-session sandboxes get the tool channel
  scope in place of the agent credential scope. A token is
  bound to its sandbox's generation, which provisioning and the sandbox's
  end (stopped, crashed, failed) move on: from then on the token is refused
  on every route and every server instance (`token_superseded`), and an
  open connection is closed at its next frame. Events, acknowledgements and
  each command sent check the generation again with the tokens of that
  generation locked (`FOR SHARE`); the end of the sandbox locks them
  (`FOR UPDATE`) before any session: none is stored or sent after the sandbox
  ended. The sandbox row itself keeps its usual locks, so liveness updates
  and stored commands never wait for a runner. See docs/protocol.md,
  "Runner tokens".
  A runner can only write to sessions attached to its sandbox, and only ask
  git credentials for them. A session has a Postgres history budget (64 MiB by
  default). A runner event that exceeds the remaining budget fails that session
  with a recorded reason. REST history and SSE replay also limit the bytes per
  page, with a marker for any event too large to show. An event stamped more
  than 5 minutes ahead of the server's clock (`ORCH_RUNNER_CLOCK_SKEW_SECONDS`)
  fails its session the same way, so a sandbox cannot pin
  `last_activity_at` or a usage reading in the future, and the usage
  projection keeps 10 accounts per user and driver
  (`ORCH_USAGE_ACCOUNTS_PER_DRIVER`). A session has at most one unread
  `needs_input` notification, notification receipts (CI failures excepted)
  are deleted with their session, and a user keeps 10 push subscriptions
  (`ORCH_PUSH_SUBSCRIPTIONS_PER_USER`).
- **Orchestrator tools**: the runner only carries the calls. The server
  believes a request only for a session attached to the sandbox of the
  runner's token, serves it only when that session is an orchestrator
  session of a project that has not ended (one that is stopping can only
  read), and lets it reach only workers of the same project and owner
  (anything else answers `not_found`, with no detail). At most 16
  workers alive per orchestrator session and 8 requests at once per runner
  connection. A worker never gets a more permissive approval mode than its
  orchestrator session has. A worker's output is redacted again with the
  server's registry before it leaves for the orchestrator's sandbox, after
  its chunks are joined. Known limits: what a worker wrote reaches the
  orchestrator's agent through `read_worker_output` and can try to steer it
  (these rules bound what that can do), and redaction is limited to known
  values and credential formats.
- **Docker**: the server never mounts the Docker socket. It talks to a
  `wollomatic/socket-proxy:1.14.0` container that allows only the calls the
  provider makes (ping/version, list containers, create/start/stop/inspect/
  delete containers named `orch-sbx-<uuid>`, create/inspect/delete volumes
  named `orch-sbx-<uuid>-data` and agent account credential volumes named
  `orch-home-<uuid>`), **denies exec and attach entirely**, refuses
  host bind mounts (`-allowbindmountfrom` points at a directory that does not
  exist) and accepts connections only from the `server` service. Every
  operation on an existing container or volume first checks its labels
  (`orch.managed=true`, `orch.instance=<instance id>`,
  `orch.sandbox.id=<id>`). The runner token and other env values are sent in
  the request body, never in a URL. Details and every regex: docs/docker.md.
- **Sandboxes**: siblings of the server on a dedicated Docker network
  (`ORCH_SANDBOX_NETWORK`), with CPU, memory and PID limits, internet egress,
  and a non-root `agent` user. Docker and Kubernetes drop all capabilities
  and restore only the capabilities needed to install packages in the
  default `standard` profile, which keeps passwordless sudo (SEC-01).
  `ORCH_SANDBOX_PROFILE=hardened` or a policy requiring hardened sandboxes
  removes those exceptions and enforces no privilege elevation, default
  seccomp and a read-only root filesystem. Temporary files and the normal
  workspace and credential volumes stay writable. Install system packages
  into a project image for hardened sessions. Kubernetes enforces process
  limits through the kubelet and can opt into pod user namespaces with
  `hostUsers: false`. Compose supports a rootless daemon or
  `userns-remap` and checks daemon support for configured limits at startup.
  See [isolation profiles](docs/docker.md#isolation-profiles).
- **Network egress** (`ORCH_EGRESS_MODE`): `open` by default (direct, as
  above). In `restricted` mode (the compose overlay `restricted.yml`, Docker
  Engine 28 or later) new sandboxes join an internal network
  (`ORCH_SANDBOX_RESTRICTED_NETWORK`, no route out, isolated gateway so the
  bridge has no address of the Docker host) shared with the server and the
  egress proxy only. The proxy (HTTP CONNECT by host name, plain
  HTTP by URL host, no TLS interception) asks the server for each
  destination; the server finds the sandbox by its address on that network
  and allows the installation's list (`ORCH_EGRESS_ALLOWLIST`, a built-in
  list by default), the configured git hosts, the session's repository host
  and the project's additions (`ProjectSettings.egress`). The proxy then
  connects only to public addresses unless the operator allowed a private
  network. Refusals are logged and shown in the session (`network.denied`).
  The decision route answers only the proxy: a credential the server writes
  at each start to a volume the proxy mounts read-only, from the proxy's
  address. What it does not
  cover (an allowed service as a way out, domain fronting, sandboxes
  reaching each other): docs/docker.md, "Network egress".
- **Several servers**: a forwarded request carries the user's cookie from
  one server to another (plain HTTP on the internal network unless
  `ORCH_INTERNAL_URL` is `https`), and the receiving server authenticates and
  checks it again: forwarding grants nothing. The forwarding header only
  prevents forwarding. Redis carries ids, never data, and a message that is
  not a known signal is dropped; Redis and S3 credentials are redacted
  secrets. In compose, only the servers reach Redis and MinIO.
- **Outbound requests from the server**: creating a project without a
  default branch makes one HTTPS GET to the repository's `info/refs`, only
  to public addresses (checked when the socket connects, so DNS answers
  pointing at loopback, private or link-local ranges are refused), without
  credentials or redirects. `ORCH_REPO_HEAD_LOOKUP=false` disables it.
  Single sign-on calls the addresses of the providers an admin configured
  (discovery document, key set, token and userinfo endpoints), private
  addresses included (an internal Keycloak): `https:` only (or `http:` on a
  loopback host), never redirected, 10 s and 512 KiB per answer.
- **Audit log**: security-relevant actions (logins and refused ones,
  logouts, password resets, setup, settings, environment variables by name,
  agent credential requests, source control connections, projects,
  permission answers, automations, refused runner tokens, attachment
  deletions, exports and pruning of the log itself) go to the append-only
  `audit_events` table, with the actor, the target, the outcome, and the
  client address and user agent of HTTP actions. Only admins read and export
  it. No secret reaches it. See "Audit log" below.
- **Known risks, not solved tonight**:
  - **Container creation with host access remains the main risk.** The proxy
    refuses host bind mounts, but it does not inspect the rest of a create
    body: a compromised server could still ask for privileged mode, host
    networking, host PID, devices or extra capabilities, and so escape to the
    host on a rootful daemon. Rootless Docker or user namespaces reduce
    the host privileges available to a sandbox. Admission policies on
    Kubernetes or a proxy that validates create bodies can constrain
    what a compromised server can create.
  - `GET /containers/json` through the proxy lists every container of the
    host (names and labels), not only sandboxes.
  - Sandboxes on the same network can reach each other. The runner channel
    uses TLS by default. Peer-address checks rely on the
    Docker network and do not authenticate the process within a sandbox.
    Any process in the originating sandbox can use its runner token or
    relay requests through that sandbox.
  - Sandbox processes can read the runner token from the initial environment
    of Docker's init or the runner via `/proc`, even without sudo. Anyone
    who can inspect the container can also read it.
- **Model gateway (API keys never enter the sandbox)**: a session whose
  agent account is an API key (Anthropic for `claude-code`, OpenAI for
  `codex`) reaches its model through the server. The server keeps no key of
  its own: `AgentCredentialProvider.apiKeyFor` answers it (the session owner's API-key
  agent account, else the server's `ANTHROPIC_API_KEY` and
  `OPENAI_API_KEY`), registered for redaction. The agent
  process gets only the gateway's URL (`ANTHROPIC_BASE_URL`, or a Codex
  provider given on its command line) and a gateway token (`mgw_…`, 256 bits), delivered as the
  agent credential below. The server stores the token's SHA-256, bound to the
  session, its API, the sandbox's generation and the address the runner
  asked from; issuing one revokes the session's older ones. The gateway
  (`/api/model-gateway/{anthropic,openai}/…`, outside the login, browsers
  refused) checks at each request that the token is live (unrevoked, used
  within `ORCH_MODEL_GATEWAY_TOKEN_IDLE_SECONDS`), its session live on that
  sandbox without a stop queued, the sandbox at that generation, the request
  from that address and for that API; then it relays the request with the
  key in the vendor's header, streaming both bodies without buffering, with
  size, idle and total limits, and records the tokens the vendor reported
  (`usage_model_requests`). It aborts the vendor request when the agent's
  connection closes, and stops a request in flight when its token stops
  holding (bus signals and a 15 s check). Subscription logins never go
  through it (Anthropic's terms, [DECISIONS.md "Q2"](docs/decisions/2026-12-12-unattended-run-06.md)). What a compromised
  sandbox can still do: spend its owner's key through the gateway while its
  session is live (no budget yet), from its own address only. See
  docs/protocol.md, "Model gateway".
- **Agent credentials**: each user's own agent accounts (docs/protocol.md,
  "Agent accounts"), else `CLAUDE_CODE_OAUTH_TOKEN` from the server's
  environment (compose loads `.env.secrets`). A pasted key or token is
  stored only sealed (AES-256-GCM under a key derived from
  `ORCH_ENVIRONMENT_KEY`, the account id as authenticated data), listed
  masked, never answered back, and registered for redaction. A CLI sign-in
  is the unmodified CLI's own login (`claude auth login`,
  `codex login --device-auth`) in a short-lived sandbox: the server relays
  the vendor's address and the code the user pastes back (stored sealed
  until the runner takes it, once), never the credentials the CLI writes,
  which stay on the account's credential volume; only that user's sessions
  mount it, and the agent there can read it, as it can read a pasted token
  (the accepted risk below). No credential is ever in a container's
  environment (`docker inspect` does not show it).
  The server serves it on demand behind one interface
  (`AgentCredentialProvider`: `DatabaseAgentCredentialProvider`, falling
  back to `EnvAgentCredentialProvider`; when its `apiKeyFor` answers a key,
  a gateway token is served instead, so a pasted API key never enters a
  sandbox): before
  the runner runs Setup and starts the agent of a `claude-code` session, it
  asks the agent credential route with its runner token, for a session
  attached to its sandbox. The answer is sealed (X25519, HKDF-SHA256,
  AES-256-GCM, bound to the session and request) to a key pair the server
  creates with each container: the private half only in the container's
  environment, delivered like the runner token, the public half on the
  sandbox row (a new container gets a new pair). The server never trusts a
  key from a request, so no other container on the sandbox network, whether
  it listens or rewrites traffic, can open a credential response or have one
  sealed to its own key. TLS protects the WebSocket and runner HTTP routes,
  including tokens, events, commands, git credentials and environment
  values. The public CA is provisioned with the sandbox; the server uses
  a CA supplied from secrets or one whose key is sealed in Postgres.
  Legacy sandboxes can temporarily use plaintext in compatibility mode
  (see [Runner channel TLS](docs/runner-tls.md)). The runner
  opens the answer, registers it for redaction before any Setup output is
  captured, and sets it in the agent process's environment only. It keeps it
  in memory: never in its own environment, its store, a log line or an
  event, and git, the credential helper, scripts, cues and the browser never
  get it. A runner that does this announces `agent_credential.fetch`; in a
  sandbox the server provisioned with a key, a `claude-code` session is never
  attached to an older one (it fails with "rebuild the agents image"), and a
  gateway token goes only to a runner that announces `model_gateway`.
  **SEC-01.** In the default `in_sandbox` mode, the agent and the commands it
  runs share one user (with passwordless sudo), so they can still read the
  token from the agent process, or the key from the container's
  environment, via `/proc`: a subscription token, or with an API key only the
  short-lived gateway token, never the key. Codex without an account logs in
  with a device code inside its sandbox and keeps its credentials on the
  sandbox volume; the device code is shown in the session history on purpose.
  The optional [agent host mode](docs/agent-host.md) currently accepts the
  scripted fake driver and experimental Claude Code with a confined,
  sandbox-only MCP tool set. Each process has a private temporary home in the agent
  host service, while its tools execute in the session sandbox. The sandbox
  receives neither an agent credential grant nor a CLI account mount. The fake
  needs no model credential. Experimental Claude uses a credential bound
  to the active host lease at the model gateway. The host checks the CLI's
  effective tool catalog before authorizing that lease for provider requests
  or forwarding workspace calls. Its real CLI remains
  unverified in hosted mode.
  See docs/real-agents.md and docs/protocol.md, "Agent credential", "Model
  gateway" and "Agent accounts".
- **Git host credentials**: the GitHub App private key and webhook secret
  come from the server's environment and stay in the server. The key only
  signs JWTs that live nine minutes and obtain installation access tokens;
  each token is limited to one repository and to the permissions asked,
  lasts one hour, is checked against the request before use, and is never
  written to Postgres, a log or an error. See docs/github.md.
- **Git credentials in sandboxes**: never a long-lived secret. A runner asks
  the server when git needs a credential, and the server decides everything:
  the session must be attached to the sandbox of the runner token; the
  credential is for the repository of the session row, and only when that
  URL is on the server's git host (git sends a credential to the host it
  asked about); it carries one permission, on the repository's content (read
  to fetch, write to push for a worker with a branch), never one on pull
  requests, which the server opens itself. Each answer is a token of its
  own, never shared between sandboxes and never answered twice; the server
  registers it for redaction and seals GitHub sandbox tokens for revocation. A
  session gets at most 10 in 10 minutes, and each request is recorded before
  the git host is asked (`git_credential_issuances`: who, when, which
  repository and operation, never the token). Its agent's pull request
  requests are bounded the same way (10 sent to the git host in 10
  minutes, each reserved before the host is asked), so a
  sandbox cannot make the server call the git host in a loop. Until revocation
  or expiry, a token can grant access to any branch the git host allows it to
  read or write. Protect the default branch on the host. Session end queues
  revocation of outstanding GitHub App installation tokens and GitLab deploy
  and project access tokens. See [GitHub](docs/github.md) and
  [GitLab](docs/gitlab.md) for revocation and expiry details.
- **GitHub webhooks**: `POST /api/webhooks/github` checks the HMAC of a
  request body up to 5 MB and schedules a fresh host read. Check output and
  review comments included in prompts go through secret redaction.
- **Live browser**:
  - **Who may watch and command.** The viewer stream is accepted for the
    owner of the session only, with the login cookie, and only from the
    server's own origin: a WebSocket handshake is not subject to the
    same-origin policy, so the server checks `Origin` itself, with the rule
    of mutating requests. The login is rechecked every second while the
    stream is open. The command route is an ordinary mutating route.
  - **Addresses.** A user may only open `http` and `https` addresses without
    credentials (`isBrowserNavigateUrl`), checked by the server and again by
    the runner: no `file:` (the sandbox's disk), no `javascript:` or `data:`.
    The agent's own command is not bound by this list: it drives its own
    browser in its own sandbox, where it already has a shell.
  - **What a page can reach.** Exactly what the sandbox reaches, since the
    browser is a process of the sandbox and uses its network alone: the
    internet (in restricted egress mode, the allowed hosts through the
    egress proxy); what the agent serves inside the sandbox (`localhost`); the
    server's port 3000 on the sandbox network (a page without a login
    cookie gets the login page and the public API) and the internal runner
    TLS listener, which authenticates runner or model gateway credentials;
    other sandboxes on the same network (the known risk below); and the
    Docker host's own services where the engine gives containers a way to
    them (see "Known limitations"). It cannot reach the Docker socket proxy
    or Postgres, which are on other compose networks: the e2e checks both,
    by name and by address. A page cannot
    drive the browser either: the DevTools endpoint listens on a loopback
    port, refuses a connection that carries an `Origin` and a request whose
    `Host` is not local.
  - **Chromium runs without its own sandbox** (`--no-sandbox`), in the
    sandbox image only (`ORCH_BROWSER_NO_SANDBOX=1`; the runner's default
    keeps the sandbox). The probes with Chromium 156 on Docker 29 used a
    provider-shaped container with default seccomp and capabilities:

    | Container                                | Chromium's sandbox                                                             |
    | ---------------------------------------- | ------------------------------------------------------------------------------ |
    | default seccomp profile and capabilities | fails: the setuid helper cannot create namespaces, user namespaces are blocked |
    | plus `no-new-privileges`                 | fails: the setuid helper cannot gain root                                      |
    | `seccomp=unconfined`                     | starts                                                                         |
    | `--cap-add SYS_ADMIN`                    | starts                                                                         |

    The settings that allow Chromium's sandbox broaden the kernel surface
    available to every container process. The image keeps the provider's
    sandbox profiles' capability and seccomp restrictions and uses the container as the
    isolation boundary. A compromised renderer can access the workspace,
    passwordless `sudo` in standard, the runner token readable by the sandbox user, the
    local tool socket, and any network services reachable from the sandbox.
    The sandbox's agent credentials have the same exposure described above.
    For a session with Git credentials, the same tool socket can request
    the repository access described above.
    Chromium starts with a temporary profile, a filtered environment, and
    downloads disabled. The image pins Debian's security-supported build.

  - **Pictures cannot be redacted.** The address and the title are redacted
    like any event text, in events and in frame metadata. A secret a page
    displays is in the picture: frames are shown to the session's owner and
    never stored.
  - **What a runner can make the server relay.** A compromised runner can
    send binary frames as fast as its link allows. The server bounds each
    frame (8 MiB `maxPayload`, then the browser frame's own limits), each
    stream's rate (a cap of frames and bytes per second, 20 and 8 MiB by
    default, see "Live browser"), and what it writes to a viewer (only while
    the viewer's socket has room). The excess is dropped, never queued.
    Frames that fail the checks are dropped after their metadata is read and
    are not counted against the cap.
- **Environment variables**: organization variables are inherited by each
  project; project definitions override by name. Values are write-only. The
  built-in provider seals them in Postgres with AES-256-GCM using a key
  derived from `ORCH_ENVIRONMENT_KEY`, bound to the scope and name. The
  Vault KV v2 and AWS Secrets Manager providers resolve organization-scoped
  references at delivery and cache successful reads briefly in memory.
  Delivery requires the sandbox's runner token, uses HTTP with `no-store`,
  and records an audit event by name. Provider failures stop startup
  before Setup or the agent. The runner redacts the delivered values before
  it starts processes. See apps/server/README.md for configuration and key
  rotation.
- **Metrics and traces**: never public by default. `GET /api/metrics` exists
  only with `ORCH_METRICS_TOKEN` and is compared in constant time; the login
  cookie does not open it. The separate metrics listener binds to
  `127.0.0.1` by default, and a wildcard address requires the token, since
  sandboxes share a network with the server. Metric labels hold no id. The
  token and the OTLP headers are redacted from logs. Spans hold route
  templates, paths with ids, SQL text without its parameters (redacted) and
  git host URLs without query strings; no trace context is taken from
  clients or sent to git hosts.
- **Redaction**: the runner replaces known secret environment values,
  including its own token, in logs and outgoing frames. The server redacts
  configured secrets (including credential environment variables, admin and
  database passwords, the GitHub App key and webhook secret, and the
  environment keys), project environment values it stores or serves, the
  identity providers' client secrets (not the PKCE verifiers of sign-ins,
  which never reach a log, an event or an error), the
  first-run setup token (except in the line that prints it), and the values
  of git host tokens and model gateway tokens it issued until a day after
  their (first) expiry or until the server restarts, whichever comes first. The server redacts these in logs
  and stored events. In events, only free-form content is rewritten
  (text, titles, outputs, tool inputs with their property names): enum
  values and identifiers stay as they are, so an event stays valid even when
  a secret equals a protocol value. Only known values are caught: a
  credential the server and runner never held (for example one a tool
  prints from a file) is not. The server also redacts tokens that match
  known formats (`runner_…` for newly issued runner tokens, `mgw_…` for model
  gateway tokens and `ghs_…` for GitHub), including after a restart. Older unprefixed runner tokens still
  rely on runner-side redaction. See docs/github.md, "Secrets".

## Audit log

An append-only record of who did what, readable by admins
(`/settings/audit-log`; routes and event shape in docs/protocol.md, "Audit
log"; where each action is recorded in apps/server/README.md).

- **One table, protected history.** A trigger allows deletion only in the
  retention transaction (`orch.audit_prune`) and restricts updates to
  clearing identifying fields during erasure (`orch.audit_anonymize`).
  Actor, target and organization IDs outlive the account, project or sandbox
  they name, subject to erasure and retention.
  The organization ID scopes project and organization actions. It is
  null for instance-wide actions and objects outside an organization.
- **Recorded where the outcome is known.** Mostly in the controllers,
  around the service call (`AuditService.audited`: `success`, or `denied`
  for 401/403/429, `failure` otherwise, with the status and error code).
  Where only a service knows the outcome (GitHub's callbacks, runner token
  checks in `SandboxesService.authorizeRunner`, password resets shared with
  the command), the service records it. Web and signed Slack callbacks use
  the same permission audit writer, with the linked account as actor. The
  protected-route guard records access refusals. The controller parity test
  requires a writer or a route-specific exception for each mutation.
- **Fails open, except for the log itself.** The audit row is written after
  the action, in its own statement; a failure to write it is logged and
  never fails the action (an outage of the audit table must not lock an
  admin out, and the table lives in the same Postgres as the action, so in
  practice both fail together). The cost: a server that stops between the
  action and its event loses the event. Exporting the log fails closed (no
  export without its record), and pruning deletes and records each batch
  in one transaction.
- **No secret.** Metadata holds names, ids, codes and counts: variable
  names, changed field and section names, permission request ids. It goes
  through the server's redactor, a credential-named key loses its value,
  and its size is bounded. Error messages are not recorded, only status and
  code.
- **Bounded by what callers can repeat.** Unauthenticated sources are
  recorded once a minute per key (a refused runner token, a throttled login,
  a refused setup), from Postgres: no state in memory. Login attempts are
  already bounded by their quotas, and callbacks without a known flow are
  not recorded.
- **Retention.** The hourly `audit.retain` job applies the instance maximum
  (`ORCH_AUDIT_RETENTION_DAYS`, unlimited when 0) and each organization's
  shorter period. It records an `audit.prune` event with each batch.
- **Export.** CSV or JSON lines of what the filters select, streamed newest
  first, with a CSV cell a spreadsheet would run as a formula neutralised
  (user agents and emails come from whoever made the request).

## Known limitations

- Workspace previews and the live browser need the runner: with several
  servers they are forwarded to the server holding it, which must be
  reachable at `ORCH_INTERNAL_URL`; otherwise, and while the runner is away
  or its session still attaching, they answer `runner_unavailable` (503, or
  an `error` message to a viewer) and clients retry. Pending requests are
  lost on restart. Preview data never goes through the EventBus or the event
  log.
- Several servers: every server runs the sandbox monitor, so each sandbox is
  inspected once per server and interval. Switching blob stores does not
  move existing blobs, and objects written outside the S3 store (a copied
  bucket) are served but not counted against its limits.
- The sandbox's browser has the sandbox's reach, no less. In open egress
  mode nothing blocks: other sandboxes on the sandbox network; link-local
  and cloud metadata addresses (`169.254.169.254`) when the Docker host is a
  cloud machine; and the Docker host's own services. Restricted egress mode
  removes the last two (no route out, and the egress proxy connects only to
  public addresses); other sandboxes stay reachable. With Docker Desktop the name
  `host.docker.internal` reaches them from a sandbox, including a service
  bound to the host's loopback interface only (tested); on a Linux engine
  the host is the network's gateway (not tested). The agent's own tools
  reach the same, so this is not new with the browser, but a web page now
  can too. A network policy on the sandbox network would cover all of it; a
  filter in the browser alone would not.
- Chromium runs without its own sandbox inside the sandbox container (see
  "Security model", "Live browser").
- The fake driver drives the browser in the tests. The Codex and Claude Code
  handshakes are tested with scripted servers. Claude Code receives the
  instructions when its adapter advertises support for appending them.
- Attachments share the blob store's global budget
  (`ORCH_BLOB_MAX_STORE_BYTES`) with large tool outputs. The per-user caps
  bound each user, but several users together can still fill the store;
  large tool outputs are then kept as their preview only.
- The audit log is append-only for the server, not tamper-evident: whoever
  holds the database credentials (or Postgres superuser) can drop the
  trigger and edit rows; there is no hash chain or external copy. An event
  is lost when the server stops between an action and its record. Behind a
  reverse proxy, client addresses are the proxy's unless it is listed in
  `ORCH_TRUSTED_PROXIES` and sets `X-Real-IP`.
- GitLab sandboxes get a push credential only where the server can verify
  that GitLab confines it to one repository; elsewhere workers fetch only.
  Whether GitLab accepts an OAuth token on its project access token
  endpoints is undocumented and was never checked on a real GitLab, so
  GitLab workers may only fetch until it is (docs/gitlab.md, "Not covered
  yet").

Findings of the first review (`REVIEW.md`) not fixed yet, one line each:

- **F12 (legacy runners)** Older runners keep a 1,000-id receipt cache and retry pending commands on ordinary reconnects. The server's periodic outbox read works with them.
- **F13 (rest)** Docker can complete an already accepted mutation after its client request is cancelled. A late mutation can race with reconciliation because container names are reused across provision attempts.
- **F14 (rest)** A cancel timeout fails the session's agent. A follow-up should restart the driver and resume the agent session. On POSIX, descendants that leave the agent's process group can survive until the sandbox stops. On Windows, cleanup signals the direct child.
- **F19 (historical)** A fatal error already stored before failure cleanup was introduced keeps its original history; the server schedules cleanup when it first ingests a fatal error.
- **F10 (rest)** A connection, acknowledgement or request whose token is of an earlier generation of its sandbox (stopped, crashed, failed, provisioned again or deleted) is refused on every server instance (S8), and so is a connection a newer one replaced, on any server ("Several servers"). Two runner processes sharing one token still replace each other, and `welcome` carries only a seq per session: a runner whose buffer holds a different event at a seq the server already stored treats that event as acknowledged and never sends it.
- **F23 (rest)** Claude records unfinished tools on cancelled or refused turns as `failed`. Distinct tool outcomes for cancellation and refusal would require extending `tool.result.status`.

## Planned next (not built tonight)

- Invitations for other accounts (the first admin comes from the first-run
  setup page, or from the environment).
- Several sessions per sandbox, one session using several sandboxes, stopping
  idle sandboxes with restart on demand.
- Custom sandbox image per project.
- Resource requests from agents: auto-approved under an admin-set ceiling,
  sent to the user for approval above it.
- Protect the agent process from the OOM killer so heavy commands die first;
  restart a crashed sandbox on its volume to resume the session (the runner
  buffer already survives on the volume).
- Git in sandboxes: revoking a session’s short-lived credentials when it ends.
- Optional mode where the agent runs in a separate host service and executes
  tools in remote sandboxes.
- Sandbox hardening: rootless Docker or user namespaces, dropped capabilities,
  and the trade-off between sudo and `no-new-privileges`.
- TLS for the runner channel (WebSocket and runner HTTP routes): today only
  the agent credential is encrypted on the sandbox network; the runner
  token, events, git credentials and environment values travel in clear on
  the internal Docker network.
- Git access through short-lived, single-repository tokens issued by the
  server, the repository taken from the session, never from the sandbox.
- The model gateway and restricted egress are prerequisites before any
  autonomous permission mode on untrusted repositories and before several
  users (owner's SEC-01 decision, 2026-12-12 21:48). The gateway covers API
  keys; subscription logins stay in the sandbox (Anthropic's terms forbid
  relaying them), so these modes need API keys. Restricted egress is built
  (the compose overlay `restricted.yml`, docs/docker.md, "Network egress"). Still
  to do for egress: a settings tab for a project's allowed hosts, an admin
  ceiling on what a project may add, and isolating sandboxes from each other
  on the restricted network.
- Model gateway follow-ups: budgets on the recorded usage (E13), refreshing
  the gateway token without restarting the agent (Claude Code's
  `apiKeyHelper`, Codex's provider `auth.command`) so it can be shorter-lived,
  and per-user keys from the agent accounts store (Q2, implementing
  `apiKeyFor`).
- Session handoff, dev-server preview, team features (audit log, budgets,
  policies).
