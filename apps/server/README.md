# @app/server

NestJS API server. It serves the REST API under `/api`, session event streams
and project streams over SSE, the runner WebSocket endpoint (`/api/runner`) and
the built web SPA.
Postgres is its only state (Kysely + pg, pg-boss jobs); it reaches Docker only
through the socket proxy.

## Layout

| Path                     | Content                                                                                                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/main.ts`            | Process entry point: config, Docker provider, signals                                                                                                                                       |
| `src/server.ts`          | `startServer()`: migrations, admin seed, jobs, monitor, HTTP, WebSocket                                                                                                                     |
| `src/app.module.ts`      | Nest module wiring; selects EventBus and BlobStore implementations                                                                                                                          |
| `src/config/`            | `ORCH_*` environment variables, validated with zod                                                                                                                                          |
| `src/db/`                | Kysely schema types, migrations, pg-boss transaction adapter                                                                                                                                |
| `src/auth/`              | `AuthService` (seeded admin, scrypt, cookie sessions), global guard,                                                                                                                        |
|                          | `SetupService` (first-run setup token, first admin)                                                                                                                                         |
| `src/sessions/`          | Sessions API, collaborator access, SSE stream, commands                                                                                                                                     |
| `src/settings/`          | Installation settings stored in Postgres, and their copy from the environment at start-up (docs/settings-store.md)                                                                          |
| `src/sessions/presence/` | Viewer heartbeats, presence refresh signals and shared composer leases                                                                                                                      |
| `src/share-links/`       | Signed-in redemption and management of expiring project and session links                                                                                                                   |
| `src/teams/`             | Organization teams, resource grants, effective access and removal impact                                                                                                                    |
| `src/onboarding/`        | First-task readiness and per-user Home dismissal                                                                                                                                            |
| `src/projects/`          | Projects API, board, project stream, default branch lookup                                                                                                                                  |
| `src/pins/`              | Personal sidebar pins, visibility filtering and pin ordering                                                                                                                                |
| `src/memory/`            | Project memory: entries, modes, review, agent command route, session injection                                                                                                              |
| `src/context/`           | Organization context: documents, scope, versions, agent command route, session injection                                                                                                    |
| `src/reviews/`           | Built-in review runs, review history, runner prompts and recovery                                                                                                                           |
| `src/orchestrator/`      | Orchestrator session of a project, its agent's tools, waiting workers                                                                                                                       |
| `src/worker-reports/`    | Worker reports, delivery scheduling, and sandbox-aware activity                                                                                                                             |
| `src/project-settings/`  | Agents per role, what new sessions inherit, attach requirements                                                                                                                             |
| `src/environment/`       | Project environment variables: sealed values, browser and runner routes                                                                                                                     |
| `src/cues/`              | Cues API, running a cue in a session, stopping a command cue                                                                                                                                |
| `src/events/`            | Append-only event log, ingest, status and activity projection                                                                                                                               |
| `src/streams/`           | Shared admission leases and idle authorization for user streams                                                                                                                             |
| `src/usage/`             | Usage projection, authenticated account usage API, tokens of each model gateway request                                                                                                     |
| `src/sandboxes/`         | Sandbox lifecycle: provisioning and stop jobs, crash monitor, runner tokens (scopes, generations)                                                                                           |
| `src/workspace-review/`  | Per-user viewed identities for session workspace patches                                                                                                                                    |
| `src/runner-gateway/`    | Runner WebSocket: auth, hello/welcome, acks, commands, inbound budget, agent host tool mailbox                                                                                              |
| `src/browser/`           | Live browser: command route, viewer WebSocket, relay of frames                                                                                                                              |
| `src/preview/`           | Dev-server preview listener, session grants and bounded HTTP/WebSocket relay                                                                                                                |
| `src/sandbox/`           | `SandboxProvider` interface and its Docker and Kubernetes implementations                                                                                                                   |
| `src/egress/`            | Restricted network egress: the egress proxy's decision route, allowlists, sandbox proxy environment                                                                                         |
| `src/bus/`, `src/blob/`  | `EventBus` (in-memory, Redis) and `BlobStore` (local disk, S3) interfaces and implementations                                                                                               |
| `src/instances/`         | Several servers: the registry of running servers, forwarding of runner requests to the server holding the runner                                                                            |
| `src/pull-requests/`     | Pull request of each worker: sync job, stored copy, toggles, webhook                                                                                                                        |
| `src/git-host/`          | `GitHostProvider` interface, its errors, selection by configuration                                                                                                                         |
| `src/source-control/`    | Source control connections: registry, sealed secrets, flow states, kits, admin repository inventory, connection routes and cleanup                                                          |
| `src/github/`            | GitHub App: JWT, single-repository tokens, REST client, webhook check, kit, one-click App flow                                                                                              |
| `src/gitlab/`            | GitLab: OAuth application and refresh, REST client, provider, sandbox tokens and their revocation                                                                                           |
| `src/git-credentials/`   | Git credentials for sandboxes: the runner route, rules, limit, record                                                                                                                       |
| `src/agent-credentials/` | `AgentCredentialProvider` interface, server-environment implementation, sealing to the sandbox key, runner route                                                                            |
| `src/agent-accounts/`    | Users' agent accounts (sealed pasted keys, CLI sign-ins), the database-backed `AgentCredentialProvider`, the sign-in sandboxes and their runner routes (docs/protocol.md, "Agent accounts") |
| `src/model-gateway/`     | Model gateway: relay to the vendor APIs, gateway tokens, retention                                                                                                                          |
| `src/observability/`     | Prometheus metrics and their endpoints, OpenTelemetry spans and export (docs/observability.md)                                                                                              |
| `src/health/`            | Liveness and readiness probes                                                                                                                                                               |
| `src/audit/`             | Audit log: recording (fail open), admin list and export, retention job; `audit-record.ts` is server-free                                                                                    |
| `test/`                  | Integration harness: test Postgres, stub provider, scripted runner,                                                                                                                         |
|                          | fake GitHub server (`fake-github.ts`)                                                                                                                                                       |

## Adding a database migration

Add `src/db/migrations/NNNN-<name>.ts` with a unique four-digit prefix and an
exported `up` function. Export `down` if the migration supports rollback. The
server discovers numbered files at startup and applies them in filename order.
Kysely records each filename without its extension. Keep filenames stable once
applied, and assign new migrations numbers that sort after those already applied.

## Sandbox jobs and recovery

Provision and stop take a Postgres row lock for the sandbox while performing
Docker lifecycle operations. They check the claimed pg-boss attempt before
side effects and commit the successful job and lifecycle update together.
Provision publishes the runner token when the start commits. A runner that
connects during that window retries its WebSocket connection.

Migration `0021-runner-token-scopes` adds `sandboxes.generation` and
`runner_tokens` (hash, sandbox, generation, scopes), and moves each existing
token there with every scope. Provisioning issues a token for the sandbox's
next generation; stopping, a crash and a failure move it on in the same
update as the status. Those transactions, and deleting a sandbox, lock its
`runner_tokens` rows `FOR UPDATE` right after the sandbox row and before
any session; the runner's writes and each command sent lock their own
token rows `FOR SHARE` before any of their sandbox's sessions (`src/sandboxes/runner-tokens.ts`,
`checkRunnerGrant`, `lockRunnerTokens`). So the end waits for writes in
progress and nothing is stored or sent after it, while the sandbox row
keeps its usual `FOR NO KEY UPDATE`.
`SandboxesService.authorizeRunner(request, scope)` is the check every runner
route and the WebSocket upgrade call.

The stop grace period starts with the persisted detach command. After queue
retries are exhausted, the monitor resumes pending stops and fails sandboxes
whose provisioning jobs are gone. Failed sandboxes retain a database cleanup
marker until their containers are removed. Migration `0002-sandbox-cleanup`
adds the marker and indexes runner commands by session for detach lookups.
Cleanup and stop retries preserve the workspace volume. Each Docker request
has a 15-second deadline.

## Git credentials and pull requests

Migration `0011-git` adds `git_credential_issuances`, `session_branches`,
`session_pull_request_links`, `session_pull_request_admissions` and a unique
index on `runner_commands`. The
rules and their reasons are in `docs/github.md`; in short:

- **Credentials** (`src/git-credentials/`). `RunnerGitController` is the one
  route opened by a runner token over HTTP
  (`POST /api/runner/sessions/:id/git-credential`); it ignores login cookies
  and answers `Cache-Control: no-store`. `GitCredentialsService` decides
  (`decideGitCredential`, then `GitHostProvider.repositoryOf` on the
  session's own repository), applies the limits and writes the record in one
  transaction under a per-session advisory lock, then asks the git host for
  an `exclusive` credential. The record is written first, so a token never
  leaves without one, and it is what the limit counts: nothing about either
  lives in server memory.
- **Branches.** `session.attach` carries the worker's branch and its base
  (stripped for a runner without `git.branches`). `EventLogService` projects
  `branch.created` and `branch.pushed` into `session_branches` in the
  transaction that stores the event. That table is what a sandbox reported:
  read it to know when the git host is worth asking, never to decide.
- **Pull requests** (`src/pull-requests/`). `PullRequestsService.open` is
  shared by the user's route and by the job `pull_request.open`, which
  `EventLogService` enqueues in the transaction that stores a
  `pull_request.requested` event. The answer to an agent is a command, stored
  with `CommandsService.enqueueAnswer`: the unique index allows one per
  session and request id. A command is checked against `RunnerCommandSchema`
  before it is stored, since a runner refuses a frame it cannot parse. The
  job handles a request only for a live session whose runner announced
  `pull_requests`, and lets at most 10 per session through in 10 minutes
  (`PullRequestsService.admit`). A request reserves its place in
  `session_pull_request_admissions` before the git host is asked, under a
  per-session advisory lock, and finds it again when the job retries; only
  those rows are counted.
- **Adopting the link.** Migration `0013-pull-requests` renames and extends
  `session_pull_request_links`. Opening and sync write the same
  `pull_requests` row for each session.

## Projects and session metadata

A project is a repository and its settings, owned by one user
(`src/projects/`). Migration `0005-projects` adds the `projects` table and the
session columns for the project, role, title, branch, parent, pin, archive,
agent settings, activity and last activity; existing sessions belong to no
project and get their activity from their history.

- **Creation.** Without `defaultBranch`, the server reads the repository's
  `HEAD` with one HTTPS request (`<repo>/info/refs?service=git-upload-pack`,
  5 s, 64 KiB, no redirects) and uses `main` when that fails. The request
  only reaches public addresses: the socket's `lookup` drops loopback,
  private, link-local (cloud metadata), carrier-grade NAT, documentation,
  multicast and reserved ranges, so a hostname that resolves to one of them
  is refused at connection time (`ENONPUBLIC`, then `main`).
  `ORCH_REPO_HEAD_LOOKUP=false` turns the request off (tests do).
- **Sessions in a project** clone the project's repository. A worker gets the
  branch `<prefix>/<slug>/root`, its slug made unique in the project under the
  creation lock (unique index on `(project_id, branch)`). Creating a session
  in an archived project answers 409.
- **Session automation.** The `sessions.automation` JSONB column stores all
  four protocol toggles. Existing sessions start with `SESSION_AUTOMATION_OFF`,
  new workers use `DEFAULT_WORKER_AUTOMATION`, and session PATCH requests merge
  the supplied toggles into the stored object.
- **Activity.** `EventLogService` is the only writer of the status and the
  activity: every event moves both (`nextSessionActivity`) and
  `last_activity_at` in the transaction that stores it. The runner's
  `session.detached` event projects `stopping`.
- **Reads.** Every read that becomes a `SessionSummary` (lists, details, the
  board, the project stream) starts from `selectSessions`
  (`src/sessions/session-query.ts`), which joins the session's pull request
  (`pull_requests`). Lists return at most 500 sessions, newest first.
- **Signals.** `session.changed {sessionId}` for status and activity changes,
  `project.changed {projectId}` (null: project-less sessions) when a session
  of the scope is created, removed or has its metadata or its pull request
  changed, or the project changes, and `pull_request.changed {sessionId}`
  for the `pull-request` frame of the session stream.
- **Project stream** (`GET /api/projects/:scope/stream`, `project-stream.ts`):
  each connection holds only what its client holds (the JSON of each active
  session sent, the ids of the archived ones, the project) and sends the
  differences of a fresh Postgres read: on `project.changed` (whole scope), on
  `session.changed` for a session it holds (that session), and every 10 s
  (whole scope, which recovers a lost signal). One `session` frame per
  session per second at most, with the last state. While the client reads too
  slowly, frames are skipped and a full re-read follows the `drain`; after
  30 s without `drain` the stream ends (the client reconnects and gets a new
  snapshot). The login
  session is checked before every write and every second; the stream ends
  after logout or expiry. It also ends when newer sessions push a session
  the client holds out of the 500-session list, or when the archived count
  changes with no frame to carry it, so the client reconnects to a fresh
  snapshot. Each refresh reads its data in one repeatable-read
  transaction. Keep-alive comment every 15 s.

## Account usage

`GET /api/usage` reads a per-user projection in Postgres. Runner ingest
writes it in the same transaction as the accepted `usage.updated` event,
using the session's owner and accepting reports for its configured driver.
The newest event wins for each driver and exact reported account label,
ordered by event time, then sequence number, then source session ID for
identical times and sequence numbers across sessions. A null account label
has its own entry per driver.

The usage migration backfills from events in sessions that still exist.
After migration a reading survives deletion of its source session, including
its provenance ID. Deleting the owner removes the projection rows. The
route returns expired windows as reported. The existing session stream
carries live `usage.updated` events.

## Built-in review runs

A review request commits the run, its reviewer session, and the attach and
review commands together. The reviewer has the worker as its parent, with
the same project and repository. It has no branch. The runner must announce
`reviews` (which implies `prompt.source`), fetch and check out the pinned
`review_request.headCommit`, and expose the `submit_review` tool. A hello
without `reviews` fails the assigned run and the prompt is withheld. The
git credential contract permits the reviewer to fetch only.

The event-log transaction records the review's first matching turn start and
submission. A submission must name the active run owned by that reviewer
session. Ending its turn without a submission fails the run. Review history
and its `reviews` stream frame include finished and archived runs.

Review completion schedules the notification and automatic comment delivery
in Postgres. Automatic and manual delivery share the same transaction and
receipt. The worker's runner must support sourced prompts, and archived or
closed workers cannot receive them. A finished review's isolated sandbox is
stopped through the normal detach and cleanup path, which preserves the
review session's history. A fenced recovery job also settles runs whose
reviewer or prompt disappeared during an interruption.

Pull request sync supplies the `ReviewPullRequests` snapshot adapter and
calls `ReviewsService.applyPullRequestChange` in the same transaction for
link, ready, head, close and merge changes. Completed built-in reviews are
combined with host reviews using `reviewStateOf`. The optional
`ReviewNotifications` adapter can write one `review_completed` notification
per run in the job transaction.

## Orchestrator agent

Each project has one orchestrator session, whose agent creates workers and
talks to them (`src/orchestrator/`; the contract is "Orchestrator agent" in
`docs/protocol.md`). Migration `0012-orchestrator` adds the unique index,
the request and cursor tables, and per-session worker start and redaction state.

- **Home.** `GET /api/projects/:id/orchestrator` reads the project's
  orchestrator session (the one with the `orchestrator` role that has not
  ended and is not archived) and the suggestions; it starts nothing. `POST`
  creates the session through `SessionsService.create` when there is none
  (201, else 200). "At most one" is a unique index on `sessions`
  (`sessions_project_orchestrator_idx`), so two requests at once create one,
  and a second one through `POST /api/sessions`, or by unarchiving an older
  one, answers 409. `session.attach` carries the session's role.
- **Tools.** A runner sends `orchestrator.request` on its WebSocket; the
  gateway hands it to `OrchestratorChannel`, which serves it beside the
  connection's message queue (at most 8 at once per connection, `busy`
  beyond) and answers with `orchestrator.response`. A request whose body does
  not parse is answered `invalid_request` and does not close the connection.
- **Authorization** (`OrchestratorToolsService`), from the server's rows on
  every request, in the protocol's order: the asking session is attached to
  the sandbox of the runner's token (`forbidden`); a request already served
  gets its stored answer, as it is; then `decideOrchestratorTool`: the asking
  session is an orchestrator session of a project (`forbidden`) that has not
  ended, and is not stopping when the request would change something
  (`session_closed`); the session named is a worker of the same project and
  owner (`not_found`, one answer whatever the reason); the limits hold. A
  request that changes something share-locks the asking session's row in its
  transaction, so a stop request either came first or waits for it.
- **Effects.** `create_worker` goes through `SessionsService.create` like
  "+ Task", with the orchestrator session as parent, an approval mode capped
  to the orchestrator's own, and the first prompt stored in the same
  transaction. The selected image is refused when none of its runners ever
  announced `orchestrator.prompts` (merged per configured image in
  `runner_image_capabilities`); an image never seen starts once. If the
  connected runner lacks `orchestrator.prompts` or rejects that command, the
  server fails the worker and releases its sandbox slot. `message_worker`
  stores a `session.prompt` whose source is the orchestrator. `stop_worker`
  uses the session stop path. `read_worker_output`
  gives `recentWorkerOutput` the worker's last 2,000 events, every one and in
  order, with the server's secret registry: the fold redacts each text after
  joining its chunks, and detects when older events are missing. It includes
  assistant text only when every runner connection announced
  `redaction.stream`. Postgres keeps this guarantee across reconnections
  and server restarts. Earlier sessions start with unknown provenance and
  have their assistant text withheld.
- **Idempotency.** The answer of a request that changed something is a row
  of `orchestrator_requests`, written in the transaction of the effect and
  kept a day. The same request id from the same session gets that answer
  again, also after a restart; under another request it is refused.
- **A worker waits** (`WorkerWaitingService`). On `session.changed`, and in a
  sweep at start and every 30 s, the new events of a worker that has a parent
  are folded from where the last fold stopped (`orchestrator_worker_cursors`).
  When its activity became `needs_input`, `idle` after a turn, or `failed`,
  one `session.prompt` with the source `worker_waiting` is stored for its
  orchestrator session, in the transaction that moves the cursor. Nothing is
  sent to a session that ended or is stopping, to a runner that did not
  announce `orchestrator.prompts`, while a notice about the same worker is
  still queued, or for an idle worker that has a prompt queued. The notice
  names the user's `needs_input` notification through `WorkerWaitNotifications`
  (`worker-notifications.ts`) when the notification is available.
- The runner writes and numbers `worker.spawned` and `user.message` in
  the session it owns. The server ends runner ownership before persisting
  `session.failed` for a rejected initial worker prompt. A prompt whose
  source is `orchestrator` or `worker_waiting` is delivered only to a runner
  that announced `orchestrator.prompts`, and rejected otherwise.

## Project settings, environment and cues

Migration `0017-settings` adds `projects.default_branch_auto`, the
`project_environment` table and the `cues` table; the settings themselves
stay in the `projects.settings` JSON (docs/protocol.md, "Project settings").

- **Settings** (`PATCH /api/projects/:id` with `settings`) are applied with
  `applyProjectSettingsPatch` under the project's row lock, after
  `ProjectSettingsService.checkAgents` checked each role the patch names
  against the owner's driver catalog (422 `AgentSettingsApiError`). A project created
  without a default branch follows the remote's `HEAD`
  (`defaultBranchAuto`), read again before each worker is created.
- **New sessions** get their agent from `ProjectSettingsService.prepareSession`
  (`resolveSessionAgent` with the choices the raw body holds). The project's
  enabled Setup and Cleanup steps are frozen in the stored `session.attach`;
  the gateway drops them for a runner without `scripts`, and fails a session
  that has Setup steps (or a set environment variable) rather than attach it
  to a runner without `scripts` (or `environment`). A stop waits for
  `session.detached` the cleanup's time limits longer, and so does its job.
- **Environment values** are sealed with AES-256-GCM (`environment-cipher.ts`):
  a key derived with HKDF-SHA-256 from `ORCH_ENVIRONMENT_KEY` (base64 of 32
  random bytes), a random 96-bit nonce per value, the project id and the
  variable name as authenticated data (a value moved to another row does not
  open), and the key's id next to each value. Without a key the server stores
  no value (409) but lists, deletes and stores empty variables. Values are
  answered only by the runner route (`POST /api/runner/sessions/:id/environment`,
  runner token, `no-store`); every value the server stores or serves is
  registered with the redactor first, and at start the values of projects
  with a live session are registered again. A malformed JSON body is answered
  with a fixed message (`src/common/json-body.ts`), never quoted or logged.
- **Rotating the key**: set the new key in `ORCH_ENVIRONMENT_KEY` and the old
  one in `ORCH_ENVIRONMENT_PREVIOUS_KEYS` (comma-separated), then restart the
  server: the server seals every value again with the new key at start (it
  logs how many). Then remove the old key and restart it again, so the
  running server no longer holds it. With compose, each restart is a
  recreation, from the repository root:
  `docker compose -f deploy/compose/docker-compose.yml up -d`
  (`docker compose restart` keeps the old environment).
- **A lost key** cannot be recovered: values sealed with it stay listed as
  set, the runner route answers `internal` for their projects (the runner
  then fails the session with `environment_unavailable`), and the server logs
  how many it cannot open at start. Entering each value again (or deleting
  it) repairs the project.
- **Cues**: CRUD under `/api/projects/:id/cues` and `/api/cues/:id`. Running a
  prompt cue goes through `SessionsService.prompt`; a command cue becomes a
  `session.run_script` built from the cue's row, one at a time per session.

### External environment providers

The organization Secrets page manages variables shared by all projects in
the organization. The project Environment tab lists inherited names and
shows where the project overrides them. Both scopes can store a sealed value
or a reference. Route permissions require a member to list and an admin to
manage variables. The runner receives values before Setup and agent startup.

The default sealed provider uses `ORCH_ENVIRONMENT_KEY`. During startup
rotation, `ORCH_ENVIRONMENT_PREVIOUS_KEYS` opens existing project and
organization ciphertext so both stores can be resealed. External
references are left as stored.

Configure external providers on the **server**. With Compose, supply
these variables through its server secrets file (`ORCH_SECRETS_FILE`) and
recreate the server.

- **Vault KV v2.** Set `ORCH_VAULT_ADDR` to the Vault base URL and
  `ORCH_VAULT_KV_MOUNT` to the mount name (default `secret`). Set
  `ORCH_VAULT_TOKEN`, or set both `ORCH_VAULT_ROLE_ID` and
  `ORCH_VAULT_SECRET_ID` for the default AppRole auth mount. The token must
  be able to read `<mount>/data/<organization UUID>/*` for the organizations
  that use the mount. The variable's reference names a path relative to the
  UUID and a top-level string field. [Vault KV v2 API](https://developer.hashicorp.com/vault/api-docs/secret/kv/kv-v2)
  · [AppRole API](https://developer.hashicorp.com/vault/api-docs/auth/approle)
- **AWS Secrets Manager.** Set `ORCH_AWS_SECRETS_REGION`. The SDK uses the
  server's workload role or the environment pair `AWS_ACCESS_KEY_ID` and
  `AWS_SECRET_ACCESS_KEY`, with optional `AWS_SESSION_TOKEN`. Grant
  `secretsmanager:GetSecretValue` for the named secrets and `kms:Decrypt`
  when the secret uses a customer-managed KMS key. Name the secret
  `<organization UUID>/<relative path>` in AWS and enter only the relative
  path in the reference. An optional key selects a top-level JSON string
  from `SecretString`. [GetSecretValue API](https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_GetSecretValue.html)
  · [AWS SDK credential chain](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/setting-credentials-node.html)

A provider outage, missing field, or invalid value prevents startup. The
session error identifies the external dependency and the audit log records
the failed variable name. Successful reads can be reused for 30 seconds in
server memory. Updates apply at the next delivery beyond that cache window.

## History, runner and blob budgets

The server accepts these limits in bytes, or in frames where the name says so.
Compose exposes the same settings in its `.env`. The event log and per-event
chunk settings are passed to new runner containers. The runner's chunk budget
is capped at the server-wide budget.

| Server history variable               |             Default | Scope                        |
| ------------------------------------- | ------------------: | ---------------------------- |
| `ORCH_SESSION_HISTORY_PAGE_MAX_BYTES` |   `4194304` (4 MiB) | One REST or SSE history page |
| `ORCH_SESSION_HISTORY_MAX_BYTES`      | `67108864` (64 MiB) | Stored events per session    |

Postgres measures each event as the UTF-8 bytes of its stored JSON payload plus
192 bytes for the event envelope and overhead. History pages keep their row
limits and advance in sequence order. An event larger than the page limit is
represented by an omission marker at its original sequence. Page limits can
be set from 1 KiB to 4 MiB. SSE holds one page and waits for socket backpressure
before requesting the next.

The session budget counts redacted payloads and inline tool previews. Out-of-line
tool outputs use the separate blob budget. When a batch reaches the history
budget, the server commits the prefix that fits, records a small terminal
`session.failed` event (which can exceed the remaining allowance), and sends
`protocol_error` and `session.closed` to the runner. Retried events are counted
once. Existing history is included in the budget on upgrade and remains readable.
If the sandbox has no live sessions left, the server reclaims its container and
keeps its workspace volume.

| Variable                                   |               Default | Scope                                                                              |
| ------------------------------------------ | --------------------: | ---------------------------------------------------------------------------------- |
| `ORCH_RUNNER_EVENT_LOG_MAX_BYTES`          | `268435456` (256 MiB) | JSONL buffer per runner session                                                    |
| `ORCH_RUNNER_CHUNK_MAX_BYTES`              |   `33554432` (32 MiB) | UTF-8 bytes of one chunked event                                                   |
| `ORCH_RUNNER_CHUNKS_TOTAL_BYTES`           |   `67108864` (64 MiB) | UTF-8 bytes of unfinished events across connections on one server                  |
| `ORCH_RUNNER_INBOUND_CONNECTION_BYTES`     |   `16777216` (16 MiB) | Bytes of frames one runner connection has waiting to be handled                    |
| `ORCH_RUNNER_INBOUND_CONNECTION_FRAMES`    |                `1024` | Frames one runner connection has waiting to be handled                             |
| `ORCH_RUNNER_INBOUND_TOTAL_BYTES`          | `134217728` (128 MiB) | Bytes of waiting frames across connections on one server                           |
| `ORCH_RUNNER_INBOUND_TOTAL_FRAMES`         |               `16384` | Waiting frames across connections on one server                                    |
| `ORCH_BROWSER_RELAY_MAX_FRAMES_PER_SECOND` |                  `20` | Live browser frames relayed per second for one stream                              |
| `ORCH_BROWSER_RELAY_MAX_BYTES_PER_SECOND`  |     `8388608` (8 MiB) | Bytes of live browser frames relayed per second for one stream (at least `540676`) |
| `ORCH_BLOB_MAX_OBJECT_BYTES`               |   `33554432` (32 MiB) | One stored blob                                                                    |
| `ORCH_BLOB_MAX_SESSION_BYTES`              | `536870912` (512 MiB) | All blob bytes in one session namespace                                            |
| `ORCH_BLOB_MAX_STORE_BYTES`                |  `8589934592` (8 GiB) | All blob bytes of the store (the local directory, or what the S3 store wrote)      |
| `ORCH_ATTACHMENT_MAX_USER_COUNT`           |                 `200` | Composer attachments no prompt used yet, per user                                  |
| `ORCH_ATTACHMENT_MAX_USER_BYTES`           |  `1073741824` (1 GiB) | Bytes of the composer attachments no prompt used yet, per user                     |
| `ORCH_ATTACHMENT_MAX_USER_TOTAL_COUNT`     |               `10000` | Composer attachments one user keeps, used ones included                            |
| `ORCH_ATTACHMENT_MAX_USER_TOTAL_BYTES`     |  `2147483648` (2 GiB) | Bytes of all the composer attachments one user keeps, used ones included           |
| `ORCH_ATTACHMENT_UNREFERENCED_TTL_HOURS`   |                   `6` | Hours an attachment no prompt used is kept after its upload                        |
| `ORCH_ATTACHMENT_REFERENCED_TTL_HOURS`     |             `0` (off) | Hours an attachment a prompt used is kept after its last use                       |
| `ORCH_AUDIT_RETENTION_DAYS`                |             `0` (off) | Days the audit log keeps an event; 0 keeps every event                             |

A chunk quota breach closes the runner connection with a protocol error and
leaves the event unacknowledged. When a blob quota prevents offloading, the server
keeps and acknowledges the inline tool output preview. It records a private
digest to recognise an identical resend. The local store inventories existing
files at its first quota check, including legacy blobs and files awaiting
cleanup. The server maintains byte totals as it writes and deletes files.
Cleanup of a nested prefix measures only that subtree. After a failed disk
mutation, the next quota check rebuilds the totals from disk. One server owns
the directory. Full tool outputs that fit the blob quotas stream from disk.
Pending events written under larger limits retain their original size on resend.
The S3 store keeps the same limits in Postgres, for every server (see
"Several servers").

The attachment draft quotas (SEC-08) count the user's attachments no prompt
has used yet (pending or ready). Used ones stay with the session history and
leave the draft quotas, but `ORCH_ATTACHMENT_MAX_USER_TOTAL_COUNT` and
`ORCH_ATTACHMENT_MAX_USER_TOTAL_BYTES` bound the number and bytes of all of
them, used ones included (an empty file weighs nothing but still takes a
directory on the blob volume). The server never deletes a used one
to make room: above the total, uploads are refused until retention frees space.
The server checks the quotas before it reads the body (from `Content-Length`) and again,
under a lock on the user's row, before it stores the bytes. An upload above
either answers 409 with the code `limit_reached`, and nothing is stored.

An upload records its row as `pending` before it writes the bytes and marks it
`ready` after. The bytes are `attachments/<owner>/<id>/data`, one directory per
attachment, so deleting `attachments/<owner>/<id>` also removes the temporary
file of a write a crash interrupted. Attachments stored before this layout are
the file `attachments/<owner>/<id>`, which the same deletion removes. A prompt can name only ready attachments, and naming one records
its use (`referenced_at`). The `attachments.retain` job runs every 5 minutes
(`AttachmentRetentionService`). It deletes rows left pending for more than 10
minutes (a crash between the row and the bytes), ready rows no prompt used
within `ORCH_ATTACHMENT_UNREFERENCED_TTL_HOURS`, and, only when
`ORCH_ATTACHMENT_REFERENCED_TTL_HOURS` is set (it is 0, off, by default), rows
whose last use is older than that and whose session references have gone.
The owner deletes a row no prompt named with `DELETE /api/attachments/:id`
(409 `in_use` once a prompt named it). Account erasure deletes its unreferenced
attachments and clears ownership of files still referenced. A trigger queues
the blob of every deleted row in `blob_deletions` in the same transaction.
`BlobCleanupService` removes the bytes.

The inbound limits close nothing (SEC-02). The server handles a runner's
messages one at a time. While the frames waiting for their turn reach a
connection's limit, it stops reading that runner's socket until they are
handled. At a server-wide limit it stops reading every runner with frames
waiting; one with nothing waiting is still read a frame at a time, so that a
stop's last events or a handshake go through. The runner's sends then wait in
its own socket, which it already watches, and a stalled runner is not counted
as dead meanwhile. A replacement connection is not read until what the
connection it replaces was still handling is done (its `hello` would wait for
the same rows, holding budget and a database connection). A limit is a threshold: the frame that reaches it is kept, so a
connection can hold its limit plus one frame (8 MiB), and the server its
limits plus about one frame per connected runner. Keep the server-wide
budgets above `ORCH_MAX_SANDBOXES` times the per-connection ones, so that one
runner cannot pause the others.

The live browser's relay caps the frames of each stream: at most
`ORCH_BROWSER_RELAY_MAX_FRAMES_PER_SECOND` frames and
`ORCH_BROWSER_RELAY_MAX_BYTES_PER_SECOND` bytes a second per watched session,
in bursts of up to one second's worth. A runner already sends at most 10
frames a second of at most 512 KiB each, so the defaults leave a normal
screencast untouched; they bound what a misbehaving or compromised runner can
make the server relay. A frame is charged when it is relayed: on arrival, or,
for the picture kept while a stream starts, when `ready` is sent with it (the
runner chooses when it answers). A frame above the cap is dropped and not
kept, never queued, and the connection stays open. The allowance belongs to
the watched session, not to one stream id: a runner that reconnects does not
get a fresh one. The drops are counted per stream and logged as one `warn`
line (`browser frames dropped above the rate cap`: ids and counts, never a
frame or its metadata) at most every ten seconds, and once more when the last
viewer leaves. Each of a session's viewers (four at most) gets at most the
cap.

Migration `0006-blob-deletions` adds a durable queue and the preview digest column. Ingest records a cleanup
intent for its unique blob prefix before creating files and cancels it in the
transaction that commits the events. Deleting a session commits its blob cleanup
intent with the database deletion. The server processes both kinds of intent in
the background and retries failures across restarts. Files orphaned before this
migration require manual cleanup.

## What a sandbox can make the server keep (SEC-09)

Anything in a sandbox holds its runner token, so the server bounds the rows
and times a runner's events produce. Compose exposes the same settings.

| Variable                           | Default | Scope                                                            |
| ---------------------------------- | ------: | ---------------------------------------------------------------- |
| `ORCH_RUNNER_CLOCK_SKEW_SECONDS`   |   `300` | How far ahead of the server's clock a runner event's `ts` may be |
| `ORCH_USAGE_ACCOUNTS_PER_DRIVER`   |    `10` | Usage readings (account labels) kept per user and driver         |
| `ORCH_PUSH_SUBSCRIPTIONS_PER_USER` |    `10` | Push subscriptions kept per user, the newest                     |

An event stamped later than that fails its session, as the history budget
does: the server stores the events before it, records `session.failed`
(`protocol_error`, "Event N is stamped more than 300 s ahead of the server
clock."), cancels the session's pending commands, sends `protocol_error` and
`session.closed` to the runner (which drops the session and its buffer) and
releases the sandbox if no live session is left. The event time,
`last_activity_at` and the order of usage readings all come from `ts`. The
server neither clamps it (a stored event keeps the `ts` it was sent with, which
an identical resend must match) nor only refuses the batch (the runner would
resend it at every reconnection). Migration `0020-sandbox-volume-caps` deletes
usage readings stamped more than 5 minutes in the future and brings such a
`last_activity_at` back to the migration time; the stored events keep their
`ts`.

A runner names the account of each usage reading, so the usage projection
keeps the newest readings of at most `ORCH_USAGE_ACCOUNTS_PER_DRIVER` accounts
per user and driver, in the order that replaces a snapshot (event time, seq,
session), in the transaction that stores them. A flood of invented accounts can
push an honest one out until it reports again; it cannot grow the table.
Existing rows over the limit go at the user's next reading for that driver.

A runner also chooses the request id of each `permission.requested`. A session
has at most one unread `needs_input` notification: while the owner has not read
it, a further request adds no row, no receipt and no push (the session is
already known to wait); the orchestrator's notice about such a request links the
unread one. It stands for the requests made since the one that raised it
(those already waiting then were covered by an alert the owner had read):
answering one while another of those waits leaves it unread (and its push is
still sent). Otherwise an automatic answer to the request that raised it
deletes it, before its push, and any other answer marks it read. Once it is read, the next
request raises a new one. Each subscription gets one push per notification, so registering a
push subscription beyond `ORCH_PUSH_SUBSCRIPTIONS_PER_USER` drops the user's
oldest (by registration), and so does a notification for a user still above
the limit (after an upgrade or a lowered setting) before its pushes are queued.
Notification receipts (which make a notification appear once even after it
was cleared) record their session and are deleted with it, except CI failure
receipts: pull request sync dedupes those by the git host's own pull request
identifier and head across the sessions of a branch. A repository rename does
not change that identifier, whereas sessions created before and after it read
the repository under different names. A receipt stored under the earlier key
(repository name, number, head) still counts, and the new receipt is recorded
beside it, so a later rename cannot lose it. The migration marks all but the oldest unread `needs_input` of a
session read (the oldest covers the requests made since it), and gives existing receipts their session where it can be known:
from a permission receipt's key, or from its notification while it is shown.
Permission receipts of deleted sessions are deleted; other receipts whose
notification is gone keep no session and stay.

## Audit log

Migration `0028-audit-log` adds `audit_events` (docs/protocol.md, "Audit
log"; ARCHITECTURE.md, "Audit log"). `AuditService.record` writes one event
after the action it describes and never throws: a row it cannot write is
logged (`audit event not recorded`, with the action and outcome) and the
action keeps its result. `AuditService.audited` wraps a controller's call
and records `success`, or the outcome of what it threw (401, 403 and 429
are `denied`, anything else `failure`, with the HTTP status and the body's
`code`, never the message). Two actions fail closed: an export is recorded
before its first byte and refused (503 `unavailable`) when it cannot be,
and the retention job deletes and records each batch in one transaction.

Where each action is recorded:

| Action                        | Where                                                                                                                                                                       |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth.login`, `auth.logout`   | `AuthController` (a throttled login once a minute per address bucket)                                                                                                       |
| `auth.password_reset`         | `resetUserPassword` (the command and `AuthService`), actor `system`                                                                                                         |
| `auth.setup`                  | `SetupController` (refusals once a minute per address bucket and status)                                                                                                    |
| `project.*`                   | `ProjectsController` (`projectChanges`: one event per kind of change)                                                                                                       |
| `session.config_update`       | `SessionsController.configure`                                                                                                                                              |
| `permission.approve`, `.deny` | `SessionsController.answerPermission`                                                                                                                                       |
| `environment.*`               | `EnvironmentController` (names only)                                                                                                                                        |
| `agent_credential.issue`      | `RunnerAgentCredentialController`                                                                                                                                           |
| `source_control.*`            | `SourceControlController.remove`, `GitLabController`, `GitHubAppFlowService` (callbacks that name a flow; refusals once a minute per address bucket, connection and result) |
| `automation.*`                | `AutomationsController` (field names only)                                                                                                                                  |
| `runner.token_refused`        | `SandboxesService.authorizeRunner` (once a minute per address bucket, sandbox, code and scope)                                                                              |
| `attachment.delete`           | `AttachmentsController.delete`                                                                                                                                              |
| `audit.export`, `audit.prune` | `AuditController.export`, `AuditService.prune`                                                                                                                              |

A trigger allows deletion only in the audit retention transaction.
Erasure can clear identifying fields while keeping the event envelope.
The hourly `audit.retain` job applies the instance maximum
(`ORCH_AUDIT_RETENTION_DAYS`, unlimited when 0) and any shorter organization
period.
The address bucket is the login quota's (`clientAddressBucket`: an IPv4
address, or an IPv6 /64), so a caller cannot get a new key by changing an
email or an address within its prefix. Metadata goes through
`sanitizeAuditMetadata` (the server's redactor, a
credential-named key loses its value, bounded sizes). The
`reset-admin-password` command records with `insertAuditEvent` directly and
warns on stderr when it could not.

## Automation firing receipts

A scheduled `automation.run` delivery first records a receipt
(`automation_firings`: the automation and the UTC minute its job was created).
A second delivery of the same minute finds the receipt and records nothing.
Admission (overlap, minimum interval) reads the automation row and the run
history, not the receipts. A receipt therefore matters only while a delivery of
its minute can still arrive. pg-boss keeps a queued job deliverable for its
queue's retention (14 days by default, not overridden for `automation.run`),
and a retry postpones that by a few minutes. The hourly `automations.retain`
job (`AutomationRunsService.pruneFirings`) deletes receipts older than 30 days
(`AUTOMATION_FIRING_RETENTION_DAYS`), at most 10,000 per run in batches of
1,000. The next run continues where it stopped.

## Event automations

`src/automations/automation-events.service.ts` records the events event
automations listen to, in the transaction that changes what they are
about: `PullRequestSyncService.storeFound` and `PullRequestsService`'s link
(the events `pull-request-events` finds between the stored copy and the
reading), `EventLogService.advance` (a worker's terminal status) and
`AutomationRunsService` (a run marked failed). An event is kept only when
an enabled automation of its project (not archived) lists its kind (`automation_events`,
primary key `(project_id, id)`), and a new row queues `automation.event`.
That job (`AutomationRunsService.deliver`) offers the event to the
automations that listened when it was recorded (`automation_events.listeners`)
in id order, each under its row lock: a receipt in
`automation_event_deliveries` (one per automation and event), then the run,
admitted under the rate limit (`recent_event_starts`, the
admitted starts of the last hour). Event runs may overlap, so the unique
index `automation_runs_active` leaves them out. `automation_sessions`
keeps the chain of every session a run created; `automation_review_states`
numbers each review's requests for changes per project and pull request, so a
session that replaces a deleted one reads the same request; an event carries the chain
of its session or run, and is never offered to an automation in it. The
hourly `automations.retain` job deletes events and receipts after 30 days
(`AUTOMATION_EVENT_RETENTION_DAYS`). Recording never fails its caller: an
event the protocol cannot carry is logged and dropped.

## Pull requests

`src/pull-requests/` follows the pull request of each worker session and
acts on the session's automation toggles. Nothing in it runs without a git
host. What it does, its periods and its failure handling are in
[docs/github.md](../../docs/github.md), "Pull request sync"; the contracts
are in `docs/protocol.md`.

| File                        | Content                                                                  |
| --------------------------- | ------------------------------------------------------------------------ |
| `pull-request-sync.service` | Dispatcher pass, the `pull_request.sync` job, the automatic fix          |
|                             | projection, webhook matching                                             |
| `pull-requests.service`     | Opening jobs, stored detail, links, sync requests and signals            |
| `pull-request-mapping`      | Git host answers to the stored copy, the summary and `PullRequestDetail` |
| `pull-request-automation`   | Which action a reading calls for, the prompt texts, a prompt's progress  |
| `pull-request-events`       | The automation events a reading shows (CI, opened, reviews, merged)      |
| `pull-request-schedule`     | When to read next, and how long to wait after a failure                  |
| `pull-requests.controller`  | GET and POST pull request routes and the activity route                  |
| `github-webhook.controller` | `POST /api/webhooks/github`                                              |
| `session-activity.service`  | `GET /api/sessions/:id/activity`: the Activity section from the log      |
| `session-automation`        | Reads the session's toggles (`sessions.automation`)                      |

Migration `0013-pull-requests` extends the table from `0011-git` in place
and adds `pull_request_actions`.
The toggles are a column of `sessions` that the session API owns; the sync
only reads it (`automationOf`), and a dispatcher pass notices a session whose
toggles changed (`pull_requests.automation_seen`) and reads its pull request.

- **One sync** = one pg-boss job: read the git host, then one transaction
  that locks the session and its row, stores the copy, the next time and the
  actions, and completes the job (`JobsService.complete`). Successful reads
  take the session-creation lock before the session and pull request rows
  because they may start a reviewer.
- **Once.** An automatic action is a row of `pull_request_actions`, unique
  per `(session_id, kind, key)`, inserted in the transaction that stores its
  command. A second insert fails and rolls the transaction back. A reading
  that a newer request superseded (`sync_requested_at` moved while the git
  host was read) stores its copy and defers action until a fresh read. An
  obsolete prompt's action record is released if delivery has never been
  reserved, freeing the session to act on the current pull request.
- **Deadline.** `not_before` holds the end of the git host's rate limit; a
  request for an immediate sync never makes a row due before it.
- **`link()`** writes the initial snapshot in the same transaction as the
  opening receipt. A repeat link preserves the synced details and requests a
  fresh read. When creation also queued a link command, sync records that
  the notification was handled. The callback publishes after commit.
- **Changes.** A link, a pull request marked ready, a new head commit, a
  close and a merge are detected in one function (`pullRequestChanges`) and
  go through `PullRequestsService.announce`, inside the transaction that
  stored the new copy; `PullRequestsService.find` reads that copy back.
  That is where another module (reviews) listens.
- **Tests** drive the dispatcher themselves (`tick()` after `stop()`), so
  nothing happens between two steps; `test/pull-requests-wiring.int.test.ts`
  leaves the timer and the bus running for one flow.

## Commands

```bash
pnpm --filter @app/server build             # tsc into dist/
pnpm --filter @app/server test              # unit tests
pnpm --filter @app/server test:integration  # Postgres + Docker (needs Docker)
```

Integration tests start a labeled Postgres container (or use
`ORCH_TEST_DATABASE_URL`). `ORCH_SKIP_DOCKER_TESTS=1` skips the Docker
provider suite.

## HTTP request policy

The listeners validate Host before routing HTTP requests or WebSocket
upgrades. See the [installation settings](../../docs/install.md#http-hosts-and-origins)
for accepted names, IP literals and `ORCH_ALLOWED_HOSTS`.

Mutations, including login and logout, reject cross-site fetch metadata and
require any supplied `Origin` to match the server's expected origin. For
direct access the expected origin uses the connection scheme and `Host`,
including its port. Requests without `Origin`, such as CLI requests, can
proceed if the other checks pass.

Set `ORCH_PUBLIC_ORIGIN` to the browser-facing HTTP(S) origin when a reverse
proxy terminates TLS or rewrites `Host`. With this setting, browser mutations
use that one origin. The server ignores forwarded host and scheme headers.
Set `ORCH_COOKIE_SECURE=true` when serving the application over HTTPS.

Login, first-run setup, project creation and updates, session creation and
updates (the orchestrator home's `POST` included), prompts and permission
answers require `Content-Type: application/json`.
Logout, cancel, stop and delete also accept
an empty request without a content type. A body sent to any mutation must use
`application/json` or the server responds with 415.

Login admits up to ten attempts per IPv4 address or IPv6 `/64` and five per
case-insensitive email within that address or prefix, each in a fixed
60-second window. IPv4-mapped IPv6 addresses use their corresponding IPv4
quota. Postgres shares the quotas across server instances and restarts and
removes expired buckets as new attempts are admitted. The server charges
the address or prefix quota first. Successful logins and unknown emails
count. Requests over either quota receive `429 Too Many Requests` with
`Retry-After: 60`. Each server allows one password check in flight per
IPv4 address or IPv6 `/64` and four in total. Requests over these concurrency
limits receive `429` with `Retry-After: 1` before either quota is charged.

The client address defaults to the socket address. Set `ORCH_TRUSTED_PROXIES`
to a comma-separated list of trusted proxy IP addresses or CIDR ranges,
such as `192.0.2.10,2001:db8:20::/64`. Each listed proxy must overwrite
`X-Real-IP` with a single client IP. In Compose, use the proxy's socket
address as seen by the server container. Keep the sandbox network and
any gateways shared with untrusted clients outside these ranges.
The default empty list trusts no peers. Requests from other peers or with
a missing or invalid header use the socket address. This setting applies
only to login limits.

HTTP responses include `X-Content-Type-Options: nosniff`,
`X-Frame-Options: DENY`, and `Referrer-Policy: same-origin`. The Content
Security Policy disallows framing and loads resources, including the push
service worker, from the server's own origin.

First-run setup (`POST /api/setup`) uses one shared quota of five attempts
per 60 seconds for every caller. The secret is the token, so the quota caps
guesses globally. A request whose password breaks the rules
(400) or that comes once an account exists (409) is answered before the
quota is charged; a wrong or expired token is answered (403) before the
password is hashed.

## First-run setup

Without `ORCH_ADMIN_EMAIL` and `ORCH_ADMIN_PASSWORD` (both unset or empty;
setting only one is a configuration error, but compose fills in the other
with its pre-setup default, see `deploy/compose/docker-compose.yml`), `SetupService.prepare` runs at
start: while the `users` table is empty it stores the SHA-256 of a new
random token in `setup_tokens` (migration `0007-setup`, one row, one-hour
expiry) and prints the token once, in a warning line containing
`FIRST-RUN SETUP`. That line bypasses the redactor and the log level
(`JsonLogger.unredactedSetupNotice`); the token is registered with the
redactor, so it cannot appear in any other line. With both variables set,
`seedAdmin` creates the admin as before and `prepare` deletes any leftover
token. The web app shows the setup page while `GET /api/setup` answers
`{ "needed": true }`; a successful `POST /api/setup` sets the session
cookie like a login. Tests: `test/setup.int.test.ts`.

Open SSE streams recheck the login session in Postgres before sending event
pages or status snapshots and every second while idle. The server ends the
response within two seconds of logout, password-reset revocation or expiry
under normal event-loop scheduling. A failed or stalled auth check also ends
the response.

SSE replay reads one page at a time, bounded by 500 events and the history
page byte limit. An event larger than the page limit yields an omission marker
at its original sequence. When the response buffer fills, subsequent writes
and page reads wait for drain. The server disconnects a reader after 30 seconds
without drain, and the client can resume from its last received event id.

The browser viewer stream (`GET /api/sessions/:id/browser/stream`) is a
WebSocket, and a WebSocket handshake is not subject to the same-origin
policy. The server applies the rule of mutations to it: cross-site fetch
metadata is refused and a supplied `Origin` must match the expected origin
(403). It then needs the login cookie (401) and a session the user owns
(404). A request without `Origin` is not a browser's and still needs the
cookie. While the stream is open the login is rechecked every second, and
the stream closes within about two seconds of a logout, a revocation or an
expiry. Until `ws` takes over, the raw socket of an upgrade has an `error`
listener, added before the first `await`.

## Encryption key

`ORCH_ENVIRONMENT_KEY` (the base64 of 32 random bytes:
`openssl rand -base64 32`) seals project and organization environment values and the secrets
of source control connections, each under its own key derived with HKDF
(`src/environment/environment-cipher.ts`). The built-in runner CA also uses
this key. Supply a CA to enable runner TLS without it (see
[Runner channel TLS](../../docs/runner-tls.md)). When the server runs without
the settings key, it logs one warning naming what is off and where the key goes
(`src/environment/environment-key-notice.ts`); it then stores no value (409
`encryption_key_missing`) and offers no connection (`encryptionAvailable:
false`), and the web app shows the steps below. A value that is not 32 bytes
of base64 stops the server with a configuration error that never quotes it.

Generate one when first configuring settings encryption. An installation
that already stored values or connections needs the
key it used: a new key enables new writes but cannot open what the former
one sealed (the values stay listed as set, the connections go to `error`
with `key_unavailable`). Put the former key back as `ORCH_ENVIRONMENT_KEY`,
or, to keep a new key, give the former one in
`ORCH_ENVIRONMENT_PREVIOUS_KEYS` (rotation: the server seals everything again
at start). With compose, put it in the secrets file (`ORCH_SECRETS_FILE`,
default `.env.secrets` at the repository root, mode `0600`), not in
`deploy/compose/.env`: the server only gets the variables the compose file
lists, plus the secrets file as it is. Then recreate the server with
`docker compose -f deploy/compose/docker-compose.yml up -d`
(`docker compose restart` does not read env files again). Back the key up
with the database. Rotating it and losing it: "Project settings, environment
and cues" above.

## Several servers

ARCHITECTURE.md, "Several servers", says what changes with several servers;
this is how the code does it. Compose's `multi` profile runs two
(docs/docker.md, "Several servers").

Settings, every server with the same (`deploy/compose/.env.example`):

| Variable                             | Default        | Meaning                                                                             |
| ------------------------------------ | -------------- | ----------------------------------------------------------------------------------- |
| `ORCH_EVENT_BUS`                     |                | Deprecated: `ORCH_REDIS_URL` selects Redis; a contradicting value warns             |
| `ORCH_REDIS_URL`                     |                | Selects Redis (several servers); `redis(s)://` URL, password redacted               |
| `ORCH_BLOB_STORE`                    |                | Deprecated: `ORCH_S3_BUCKET` selects S3; a contradicting value warns                |
| `ORCH_S3_BUCKET`                     |                | Selects S3 (several servers); existing bucket, checked at start                     |
| `ORCH_S3_REGION`                     | `us-east-1`    | Signing region (`auto` for R2)                                                      |
| `ORCH_S3_ENDPOINT`                   | (AWS S3)       | Endpoint of an S3-compatible service                                                |
| `ORCH_S3_ACCESS_KEY_ID`, `…_SECRET…` | (SDK chain)    | Key pair, both or neither; the secret key is redacted                               |
| `ORCH_S3_FORCE_PATH_STYLE`           | with endpoint  | Path-style addressing (MinIO)                                                       |
| `ORCH_S3_PREFIX`                     |                | Prefix of every object key, segments ending with `/`                                |
| `ORCH_INTERNAL_URL`                  | listen address | How the other servers reach this one; the host name when listening on every address |

The Redis bus and the S3 store are connected by async provider factories
(`createEventBus`, `createBlobStore`), so a server that cannot reach Redis
(30 s) or its bucket does not start.

Migration `0035-multi-server` adds:

- `server_instances` (`ServerInstances`): one row per process start, its URL
  and heartbeat (5 s; gone after 30 s), deleted at a clean stop.
  `SandboxesService.releaseGoneRunners` runs at start and with the monitor:
  it clears the runner connection of every sandbox whose server is gone. A
  server taken for gone while it lived (its row deleted, or its previous
  heartbeat stale) records its connections again (`onRejoin`,
  `reassertRunners`); the gateway also does it at every liveness pass (15 s),
  which repairs a release that raced the recovery.
- `sandboxes.runner_server_id`, `runner_connection_id`: written by
  `runnerConnected` at each hello, with the sandbox's runner tokens locked
  `FOR UPDATE` after its row and before its sessions (the lifecycle order),
  then the hello reads the watermarks. `checkRunnerGrant` and
  `runnerRefusals` refuse a connection whose id is no longer recorded
  (`replaced`): the gateway closes it with `4000`, without an error message.
  `runnerDisconnected` clears only its own record (its connection id, or its
  server before the hello), and only the liveness: the connection id stays,
  so a connection it replaced stays refused after it leaves (and after
  `releaseGoneRunners`); only the next hello replaces it.
- `blob_objects`, `blob_reservations` (`S3BlobStore`): a write reserves its
  bytes under the advisory lock `orch.blob.usage`, after summing what is
  stored and reserved for its session and for the store; the reservation
  becomes the key's row once the object is stored. A reservation its server
  never released counts for six hours. A blob is sent once its stream was
  read and verified: one `PutObject` up to 8 MiB, else a multipart upload
  completed at the end (aborted on error).

`RunnerForwarding` decides whether a request about a runner goes to another
server (the runner is not connected here, the request was not already
forwarded, the registry names another live server); `forwardRequest` and
`proxyUpgrade` (`src/instances/forwarding.ts`) send it with the user's own
headers, `Host`, `Origin` and cookie included, so the other server's guard
and checks apply unchanged. Used by the workspace previews, the browser
command route and the viewer stream.

Two signals were added: `sandbox.runner` (a hello happened: the server of a
replaced connection closes it) and `project.environment` (values were served
to a runner: every server registers them for redaction). A staging intent of
`BlobCleanupService` is due only after a lease (10 minutes, renewed while the
write runs, given up when it ends).

Tests: `test/redis-event-bus.int.test.ts`, `test/s3-blob-store.int.test.ts`
and `test/multi-server.int.test.ts` start Redis and MinIO containers
(`test/containers.ts`, labeled `orch.managed=test`, removed after) and run two
servers in one process on one database.

## Running outside Docker

Run the server on the Docker Engine's Linux host for this recipe. Runner
authentication requires the server to see the sandbox's original Docker
network IP. Use the Compose stack with Docker Desktop, where routing from a
sandbox to the host can rewrite its source IP.

Leave out the two `ORCH_ADMIN_*` variables to try the first-run setup page
instead (the token is printed at start). Set `ORCH_ENVIRONMENT_KEY` (see
"Encryption key") to seal the runner CA signing key, environment values and
source control connections. Reuse the same key on subsequent starts. See
[Runner channel TLS](../../docs/runner-tls.md).

```bash
docker run -d --name orch-dev-pg --label orch.managed=dev -e POSTGRES_PASSWORD=orch -p 127.0.0.1:5432:5432 postgres:17.12-alpine3.25
pnpm build
ORCH_DATABASE_URL=postgres://postgres:orch@127.0.0.1:5432/postgres \
ORCH_ADMIN_EMAIL=admin@example.com ORCH_ADMIN_PASSWORD=change-me-now \
ORCH_DOCKER_HOST=unix:///var/run/docker.sock ORCH_SANDBOX_NETWORK=bridge \
ORCH_RUNNER_SERVER_URL="wss://$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}'):3443" \
ORCH_BLOB_DIR=.data/blobs \
node apps/server/dist/main.js
```

With `unix://` the server talks to Docker directly, without the proxy's
allowlist: development only. This recipe is not covered by the automated
tests (compose is).

## Git host (GitHub App)

Optional. With `ORCH_GITHUB_APP_ID` and a private key the server acts as a
GitHub App: it issues short-lived tokens limited to one repository and to the
permissions a caller names, opens pull requests and reads their commits,
checks, statuses, reviews and mergeability. Without them the provider reports
"not configured", the pull request routes answer 501, no sync job runs, and
everything else works. Setup, variables and behaviour:
[docs/github.md](../../docs/github.md). Tests use the fake server in
`test/fake-github.ts`; none calls github.com.

## Resetting a password

```bash
ORCH_DATABASE_URL=... node dist/cli/reset-admin-password.js <email>   # new password on stdin
```

In compose: `docker compose -f deploy/compose/docker-compose.yml exec -T server node dist/cli/reset-admin-password.js <email>`.
The password must have 8 characters or more and differ from the placeholder;
every login session of the account is revoked.

See the repository `ARCHITECTURE.md` for the design and `docs/protocol.md`
for the wire formats.
