# @app/server

NestJS API server. It serves the REST API under `/api`, session event streams
and project streams over SSE, the runner WebSocket endpoint (`/api/runner`) and
the built web SPA.
Postgres is its only state (Kysely + pg, pg-boss jobs); it reaches Docker only
through the socket proxy.

## Layout

| Path                    | Content                                                                 |
| ----------------------- | ----------------------------------------------------------------------- |
| `src/main.ts`           | Process entry point: config, Docker provider, signals                   |
| `src/server.ts`         | `startServer()`: migrations, admin seed, jobs, monitor, HTTP, WebSocket |
| `src/app.module.ts`     | Nest module wiring; selects EventBus and BlobStore implementations      |
| `src/config/`           | `ORCH_*` environment variables, validated with zod                      |
| `src/db/`               | Kysely schema types, migrations, pg-boss transaction adapter            |
| `src/auth/`             | `AuthService` (seeded admin, scrypt, cookie sessions), global guard,    |
|                         | `SetupService` (first-run setup token, first admin)                     |
| `src/sessions/`         | Sessions API (create, list by scope, metadata), SSE stream, commands    |
| `src/projects/`         | Projects API, board, project stream, default branch lookup              |
| `src/project-settings/` | Agents per role, what new sessions inherit, attach requirements         |
| `src/environment/`      | Project environment variables: sealed values, browser and runner routes |
| `src/cues/`             | Cues API, running a cue in a session, stopping a command cue            |
| `src/events/`           | Append-only event log, ingest, status and activity projection           |
| `src/sandboxes/`        | Sandbox lifecycle: provisioning and stop jobs, crash monitor            |
| `src/runner-gateway/`   | Runner WebSocket: auth, hello/welcome, acks, command delivery           |
| `src/sandbox/`          | `SandboxProvider` interface and `DockerSandboxProvider`                 |
| `src/bus/`, `src/blob/` | `EventBus` and `BlobStore` interfaces and implementations               |
| `src/git-host/`         | `GitHostProvider` interface, its errors, selection by configuration     |
| `src/github/`           | GitHub App: JWT, single-repository tokens, REST client, webhook check   |
| `test/`                 | Integration harness: test Postgres, stub provider, scripted runner,     |
|                         | fake GitHub server (`fake-github.ts`)                                   |

## Sandbox jobs and recovery

Provision and stop take a Postgres row lock for the sandbox while performing
Docker lifecycle operations. They check the claimed pg-boss attempt before
side effects and commit the successful job and lifecycle update together.
Provision publishes the runner token when the start commits. A runner that
connects during that window retries its WebSocket connection.

The stop grace period starts with the persisted detach command. After queue
retries are exhausted, the monitor resumes pending stops and fails sandboxes
whose provisioning jobs are gone. Failed sandboxes retain a database cleanup
marker until their containers are removed. Migration `0002-sandbox-cleanup`
adds the marker and indexes runner commands by session for detach lookups.
Cleanup and stop retries preserve the workspace volume. Each Docker request
has a 15-second deadline.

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
- **Activity.** `EventLogService` is the only writer of the status and the
  activity: every event moves both (`nextSessionActivity`) and
  `last_activity_at` in the transaction that stores it; a stop request sets
  `stopping` through `setStatusWithoutEvent`.
- **Reads.** Every read that becomes a `SessionSummary` (lists, details, the
  board, the project stream) starts from `selectSessions`
  (`src/sessions/session-query.ts`): the pull request columns will be joined
  there. Lists return at most 500 sessions, newest first.
- **Signals.** `session.changed {sessionId}` for status and activity changes,
  `project.changed {projectId}` (null: project-less sessions) when a session
  of the scope is created, removed or has its metadata changed, or the
  project changes.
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

## Project settings, environment and cues

Migration `0097-settings` adds `projects.default_branch_auto`, the
`project_environment` table and the `cues` table; the settings themselves
stay in the `projects.settings` JSON (docs/protocol.md, "Project settings").

- **Settings** (`PATCH /api/projects/:id` with `settings`) are applied with
  `applyProjectSettingsPatch` under the project's row lock, after
  `ProjectSettingsService.checkAgents` checked each role the patch names
  against the driver catalog (422 `AgentSettingsApiError`). A project created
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
  one in `ORCH_ENVIRONMENT_PREVIOUS_KEYS` (comma-separated), restart: the
  server seals every value again with the new key at start (it logs how
  many). Then remove the old key and restart again.
- **A lost key** cannot be recovered: values sealed with it stay listed as
  set, the runner route answers `internal` for their projects (the runner
  then fails the session with `environment_unavailable`), and the server logs
  how many it cannot open at start. Entering each value again (or deleting
  it) repairs the project.
- **Cues**: CRUD under `/api/projects/:id/cues` and `/api/cues/:id`. Running a
  prompt cue goes through `SessionsService.prompt`; a command cue becomes a
  `session.run_script` built from the cue's row, one at a time per session.

## Runner and blob budgets

The server accepts these limits in bytes. Compose exposes the same settings in
its `.env`. The event log and per-event chunk settings are passed to new runner
containers. The runner's chunk budget is capped at the server-wide budget.

| Variable                          |               Default | Scope                                                             |
| --------------------------------- | --------------------: | ----------------------------------------------------------------- |
| `ORCH_RUNNER_EVENT_LOG_MAX_BYTES` | `268435456` (256 MiB) | JSONL buffer per runner session                                   |
| `ORCH_RUNNER_CHUNK_MAX_BYTES`     |   `33554432` (32 MiB) | UTF-8 bytes of one chunked event                                  |
| `ORCH_RUNNER_CHUNKS_TOTAL_BYTES`  |   `67108864` (64 MiB) | UTF-8 bytes of unfinished events across connections on one server |
| `ORCH_BLOB_MAX_OBJECT_BYTES`      |   `33554432` (32 MiB) | One stored blob                                                   |
| `ORCH_BLOB_MAX_SESSION_BYTES`     | `536870912` (512 MiB) | All blob bytes in one session namespace                           |
| `ORCH_BLOB_MAX_STORE_BYTES`       |  `8589934592` (8 GiB) | All blob bytes under the local store directory                    |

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

Migration `0006-blob-deletions` adds a durable queue and the preview digest column. Ingest records a cleanup
intent for its unique blob prefix before creating files and cancels it in the
transaction that commits the events. Deleting a session commits its blob cleanup
intent with the database deletion. The server processes both kinds of intent in
the background and retries failures across restarts. Files orphaned before this
migration require manual cleanup.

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
updates, prompts and permission answers require `Content-Type: application/json`.
Logout, cancel, stop and delete also accept
an empty request without a content type. A body sent to any mutation must use
`application/json` or the server responds with 415.

Login admits up to five attempts per case-insensitive email in fixed 60-second
windows. Postgres shares the quota across server instances and restarts.
Every admitted attempt counts, including successful logins and unknown
emails. Requests over the quota receive `429 Too Many Requests` with
`Retry-After: 60`. Each server also allows four password checks in flight.
Busy servers return `429` with `Retry-After: 1` before charging the email quota.

First-run setup (`POST /api/setup`) uses the same mechanism with one quota
for every caller instead of one per email: the secret is the token, so the
quota caps guesses globally. A request whose password breaks the rules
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

SSE replay reads one page of up to 500 events at a time. When the response
buffer fills, subsequent writes and page reads wait for drain. The server
disconnects a reader after 30 seconds without drain, and the client can
resume from its last received event id.

## Running outside Docker

Leave out the two `ORCH_ADMIN_*` variables to try the first-run setup page
instead (the token is printed at start).

```bash
docker run -d --name orch-dev-pg --label orch.managed=dev -e POSTGRES_PASSWORD=orch -p 127.0.0.1:5432:5432 postgres:17.12-alpine3.25
pnpm build
ORCH_DATABASE_URL=postgres://postgres:orch@127.0.0.1:5432/postgres \
ORCH_ADMIN_EMAIL=admin@example.com ORCH_ADMIN_PASSWORD=change-me-now \
ORCH_DOCKER_HOST=unix:///var/run/docker.sock ORCH_SANDBOX_NETWORK=bridge \
ORCH_RUNNER_SERVER_URL=ws://host.docker.internal:3000 ORCH_BLOB_DIR=.data/blobs \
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
"not configured" and everything else works. Setup, variables and behaviour:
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
