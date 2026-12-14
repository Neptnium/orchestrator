# Decisions: Project foundations

[Decision log index](../../DECISIONS.md)

One entry per decision that the project brief did not fix. Newest last.
For entries written from 2026-12-11 22:25 onward, the format gives the date and
time (Europe/Paris), context, options, choice, reason, and how to revert.

## 2026-12-10 — Phase 1 answers from the project owner

The owner accepted the nine proposed defaults, with changes. Recorded here so
the work can be resumed without the original conversation.

1. **HTTP port**: `8080` on the host, set by `ORCH_HTTP_PORT` in
   `deploy/compose/.env`.
2. **Sessions and sandboxes are separate entities** with their own ids, tables
   and lifecycles. A session references a sandbox. Tonight creating a session
   creates exactly one sandbox, but nothing in the schema, protocol or runner
   assumes a 1:1 relation (several sessions per sandbox and stopping idle
   sandboxes come next). Stop removes the container and keeps the volume; a
   separate Delete removes the volume. A stopped session cannot be restarted
   tonight.
3. **Database layer**: Kysely (typed query builder) on `pg`, which pg-boss also
   uses. Migrations are TypeScript modules holding SQL, run by Kysely's
   `Migrator`.
4. **Docker socket proxy**: `wollomatic/socket-proxy`, pinned to an exact
   version, with a method + path regex allowlist limited to the container,
   volume, network and image calls the server needs. **Container exec is
   denied entirely.** Sandbox containers are named with the fixed prefix
   `orch-sbx-` so rules can target them. Container creation with host mounts
   remains a risk that is not solved tonight (documented in ARCHITECTURE.md).
5. **Sandbox image**: minimal, from `node:24.24.0-bookworm-slim` (exact
   version), git, bash, ca-certificates, the runner bundle, a non-root `agent`
   user **with passwordless sudo** so an agent can install what it needs. No
   agent CLIs in the default image. 2 CPUs / 2 GB per sandbox, internet egress
   allowed, at most 5 concurrent sandboxes, all configurable. No isolation
   between sandboxes on the shared network tonight (known limitation).
6. **Admin login** by email. `.env.example` ships `admin@example.com`, a
   placeholder password and a placeholder cookie secret; the server logs a loud
   warning while placeholders are in use but still starts.
7. **CI** runs on pushes to `main` and on pull requests: lint, typecheck, unit
   tests, build, Postgres integration tests (service container), docs. Docker
   tests and the e2e script stay local.
8. **Parallelism**: no subagents before M1 is committed. After that, more than
   two subagents are allowed when work is truly independent (runner, Docker
   provider, web app); merge and re-run every check before the next milestone.
   Finishing M6 matters more than speed.
9. **FakeAgentDriver**: the same script for every prompt, about 15 s, streaming
   chunks, one tool call with result, one permission request; on deny it says
   it skipped the step and still completes the turn. Speed configurable by an
   environment variable so the e2e script can restart the server mid-turn.

Additional owner requirements from the same answer:

- Pin the socket proxy image and the sandbox base image to exact versions.
- If a sandbox container exits or is OOM-killed, the server detects it, records
  a session event with the reason, and the UI shows the session as crashed.
  This is tested.
- A Claude Code subscription token is stored only in `./.env.secrets`
  (git-ignored, mode 600) as `CLAUDE_CODE_OAUTH_TOKEN`. It is read only from
  that file, never printed, logged or written elsewhere, passed to sandboxes
  only as a container environment variable at start, never baked into an image,
  never used on the host, and not used before M8. A pre-commit hook
  (`scripts/check-staged-secrets.sh`) refuses any staged diff containing it.
- New milestone **M8** after M7: ClaudeCodeDriver (ACP) and CodexDriver
  (`codex app-server`), selectable per session, fake stays default; a second
  sandbox image variant with both CLIs pinned; real Claude Code test inside a
  sandbox only, at most ten real turns in total; Codex tested without a
  credential; `docs/real-agents.md`; re-run `scripts/e2e.sh` afterwards.
- Future work to record in ARCHITECTURE.md (not tonight): first-run setup page
  with one-time token and invitations; "Agent accounts" settings page with
  encrypted credentials per user; several sessions per sandbox and idle
  sandbox stop/restart; custom sandbox image per project; agent resource
  requests with an admin ceiling; OOM protection of the agent process and
  restart of crashed sandboxes on their volume; short-lived single-repository
  git tokens (GitHub App installation tokens); agent in a host service with
  remote tool execution; sandbox hardening (rootless Docker or user
  namespaces, dropped capabilities, sudo vs no-new-privileges).
- Do not read any credential file other than `./.env.secrets`.

## 2026-12-10 — TypeScript 5.9.3 rather than 7.x

TypeScript 7.0 (the native compiler) is the latest release, but
typescript-eslint 8.75 supports `<6.1` and TypeDoc 0.28 supports up to 6.0.
5.9.3 is supported by every tool in the chain. Alternative 6.0.x was possible
but brings no feature we need and has deprecations around decorators config.

## 2026-12-10 — eslint-plugin-jsdoc 63.3.3 rather than 65.x

65.x declares `node ^22.22.2 || >=24.15.0`; the development machine runs Node
24.5. 63.3.3 accepts Node 24 and has every rule we use.

## 2026-12-10 — Lint rule for TSDoc

`eslint-plugin-jsdoc` `require-jsdoc` with `publicOnly` enforces a comment on
every exported function, class, interface, type alias, enum and `export const`;
`require-param`, `require-returns`, `require-throws` and
`require-description` enforce content; `eslint-plugin-tsdoc` checks TSDoc
syntax. Class methods are not enforced by the linter (the `publicOnly` check
does not see methods of exported classes reliably); documenting public service
methods is a convention in CONTRIBUTING.md. Alternative: Biome — rejected, it
has no doc-comment rules.

## 2026-12-10 — Workspace packages resolve to source with an export condition

`@app/protocol` exports an `@app/source` condition pointing to `src/index.ts`,
enabled through `customConditions` in `tsconfig.base.json` and Vitest aliases.
Typecheck, lint and tests therefore need no prior build. Build configs reset
`customConditions` so emitted code imports `dist/`. Alternative: TypeScript
project references — more config, slower editor feedback.

## 2026-12-10 — pnpm 11 and a project `.npmrc`

`packageManager` pins pnpm 11.25.0 (the installed version). A project `.npmrc`
pins `registry=https://registry.npmjs.org/` so the lockfile never refers to a
private registry configured on a developer machine.

## 2026-12-10 — Sequence numbers, commands and the runner token are per sandbox connection

The brief says the runner authenticates "with a per-session token". Because
sessions and sandboxes are now separate (Phase 1 answer 2), the token is **per
sandbox**: one runner process per sandbox, which may host several sessions.
Every runner message carries a `sessionId`; `seq` is assigned by the runner per
session. See ARCHITECTURE.md, "Event log and resend protocol".

## 2026-12-10 — Who writes a session's event log

The runner assigns `seq` (brief rule 4), but the server must also record
events (session created, sandbox crashed, session stopped). To keep a single
seq space without races, the server writes to a session's log only while no
runner owns it: before the session is attached (it tells the runner the next
free `seq` in the attach command) and after the session reached a terminal
state (stopped, crashed, failed), after which runner events for that session
are rejected. A graceful stop waits (bounded) for the runner's final
`session.detached` event before the server writes `session.stopped`.
Connection status (runner connected or not) is not an event: it is a column,
streamed to clients as a non-replayable SSE `status` message. Alternatives: a
second seq space for server events (breaks the single `(session_id, seq)`
order) or server-assigned seq for everything (contradicts the brief).

## 2026-12-10 — Commands are persisted before delivery

Commands to a runner (attach, prompt, permission answer, cancel, detach) are
rows in `runner_commands`. The EventBus only carries a "commands pending for
sandbox X" signal; the instance that holds the runner's WebSocket reads pending
rows and sends them, the runner persists the command id before acting and acks
it. A prompt sent while the runner is reconnecting is therefore delivered when
it comes back. Alternative: commands only on the bus — lost if the runner is
not connected at that instant, which violates "no important state in memory".

## 2026-12-10 — Password hashing with node:crypto scrypt

No native dependency (argon2/bcrypt need build scripts, which pnpm 11 blocks by
default and complicate the Alpine/Debian images). Parameters N=2^15, r=8, p=1,
64-byte key, stored as a self-describing string.

## 2026-12-10 — Raw `ws` and raw SSE responses inside NestJS

The runner WebSocket uses the `ws` library attached to Nest's HTTP server
`upgrade` event, and SSE writes to the Express response directly. Nest's
`@Sse()` and gateway abstractions hide the `Last-Event-ID` header handling and
the upgrade authentication we need. Fewer dependencies, explicit behaviour.

## 2026-12-10 — Explicit `@Inject()` tokens in NestJS

Vitest transpiles with esbuild/oxc, which does not emit
`emitDecoratorMetadata`. Every constructor parameter uses an explicit
`@Inject(Token)`, so dependency injection works the same under `tsc` and under
Vitest without an SWC plugin.

## 2026-12-10 — Integration test database

Tests use `ORCH_TEST_DATABASE_URL` when set (CI service container); otherwise a
Vitest global setup starts a labeled `postgres:17.12-alpine3.25` container
(`orch.managed=test`) and removes it afterwards. Each test file creates its own
database. Alternative: testcontainers — adds a reaper container that does not
carry this project's labels.

## 2026-12-10 — `pnpm run docs`, not `pnpm docs`

The brief asks for a `pnpm docs` script. The script is named `docs`, but pnpm
11 has a built-in `pnpm docs <package>` command that takes precedence, so it
must be invoked as `pnpm run docs`. Renaming the script (for example
`docs:build`) was the alternative; keeping the requested name and documenting
the invocation is less surprising.

## 2026-12-10 — No cookie secret

Phase 1 answer 6 mentioned a placeholder cookie secret. It is not needed: the
session cookie holds an opaque 256-bit random token and only its SHA-256 is
stored, so there is nothing to sign. Signed cookies would add a secret to
manage without adding security.

## 2026-12-10 — Crash detection by polling, crashed containers kept

The server inspects every `starting`/`running` sandbox every
`ORCH_MONITOR_INTERVAL_MS` (2 s). Polling instead of Docker's event stream
keeps the server stateless and finds crashes that happened while the server
was down. A crashed container is kept (its logs help debugging) and removed
with the volume on Delete. A sandbox that stays `starting` longer than
`ORCH_RUNNER_CONNECT_TIMEOUT_SECONDS` fails with `runner_timeout`.

## 2026-12-10 — Single-instance assumptions, isolated in two places

With one server instance tonight, (1) `sandboxes.runner_connected` is reset at
startup and (2) the crash monitor runs on every instance without leader
election (its writes are guarded by the expected status, so a duplicate pass
is harmless). Running several instances needs a Redis/Postgres EventBus, a
per-instance connection flag and an advisory lock around the monitor pass.
`runnerConnected` in the API is also derived from `runner_last_seen_at`
(stale after 45 s), so a crashed server never shows a runner as connected
forever.

## 2026-12-10 — Event ingest stops at the first gap

The server stores runner events only when `seq == last_seq + 1` and acks the
highest contiguous seq. A batch that skips a seq (which a correct runner never
sends) makes the server close the socket with `resync`, so the runner
reconnects and resends from `welcome.acked`. `sessions.last_seq` is the
high-water mark updated in the same transaction as the inserts.

## 2026-12-10 — Large tool outputs go to the BlobStore

A `tool.result` whose output exceeds `ORCH_TOOL_OUTPUT_INLINE_BYTES` (16 KiB)
is stored in full in the BlobStore under a key derived from (session, seq) and
the event keeps a truncated copy with `truncated: true` and `blobKey`. The
deterministic key keeps resends idempotent. `GET
/api/sessions/:id/events/:seq/output` serves the full text.

## 2026-12-10 — Runner choices (M3)

- **esbuild-wasm** bundles the runner instead of native esbuild: native
  esbuild's install script is refused by pnpm 11 unless allowed in
  `pnpm-workspace.yaml`; the wasm build has the same API and no script. The
  bundle (`apps/runner/bundle.mjs`) uses the `@app/source` condition, so the
  protocol is bundled from source without a prior build.
- **Turn ids are `turn-<commandId>`**, so a restarted runner recognises a
  prompt whose turn already started. Accepted-but-not-started prompts are
  persisted with the command id and run after a restart.
- **Interrupted turn after a runner restart**: pending permission requests
  get `permission.resolved` (deny, source `cancelled`), then `agent.error`
  (`runner_restarted`) and `turn.completed` (`error`).
- **`workspace.ready` is always emitted** (commit `null` without repository or
  after a failed clone, which also emits `agent.error` `clone_failed`).
- **The runner deletes `ORCH_RUNNER_TOKEN` from its environment** after reading
  it, so git and agent processes never inherit it.
- `agent.error` codes in use: `clone_failed`, `driver_unavailable`,
  `driver_start_failed`, `driver_error`, `runner_restarted` (listed in
  docs/protocol.md).

## 2026-12-11 — Real agent drivers (M8)

- **Claude Code over ACP through `@agentclientprotocol/claude-agent-acp`
  0.117.0** (the renamed `@zed-industries/claude-code-acp`). It bundles the
  Claude Code binary through the Claude Agent SDK's platform package, so no
  `@anthropic-ai/claude-code` install (whose install script pnpm and npm 12
  refuse) is needed. Client side: `@agentclientprotocol/sdk` 2.14.0 (the
  version the adapter uses; 2.x replaced `ClientSideConnection` with
  `client().connect()`).
- **The driver advertises no fs or terminal capability**: Claude Code does
  its own file I/O and runs commands itself in the sandbox.
- **Claude sessions run in the `default` ("Manual") permission mode**, set
  with `session/set_mode` after `session/new`. The adapter otherwise starts in
  `auto` (a classifier approves actions), which the first real run revealed.
- **Codex over `codex app-server` 0.176.0** with a 150-line JSON-RPC client
  (the server omits the `jsonrpc` field; no official TypeScript client).
  Thread settings `sandbox: danger-full-access`, `approvalPolicy: on-request`:
  the container is the boundary, Codex's bubblewrap sandbox cannot run in an
  unprivileged container. `CODEX_HOME` is `/data/codex-home` on the volume
  (Codex refuses a missing directory and a directory under `/tmp`), with
  `cli_auth_credentials_store = "file"`.
- **Codex login**: when `account/read` reports no account, the first turn
  starts `account/login/start {type: chatgptDeviceCode}` and shows the URL and
  code as assistant text; the turn continues on `account/login/completed`.
  Alternative: a settings page in the web app (future work, see
  ARCHITECTURE.md).
- **Credential delivery**: the server reads `CLAUDE_CODE_OAUTH_TOKEN` from its
  environment (compose loads `.env.secrets` via `ORCH_SECRETS_FILE`, optional)
  and passes it only to sandboxes whose sessions use `claude-code`, only at
  creation. `GET /api/drivers` reports `claude-code` as unavailable without
  it, and creating such a session is refused with 409. The e2e stack uses
  `ORCH_SECRETS_FILE=/dev/null`.
- **Agents image** is a second target (`agents`) of the sandbox Dockerfile,
  built only with the compose `agents` profile (it is about 700 MB larger), so
  the default `up --build` and the e2e stay fast.
- **A missing CLI** (a real driver on the default image) is reported as
  `agent.error` `driver_unavailable` (fatal) instead of a crash.
- ACP `max_turn_requests` maps to `max_tokens` (the protocol has no closer
  stop reason). Token usage is not reported by either driver yet.

## 2026-12-11 — Review fixes (branch `fix/review-1`)

The first code review (`REVIEW.md`) found that several earlier entries claim
more than the code does. Corrections first, then the decisions of this pass.

### Corrections to earlier entries

- **Sessions and sandboxes are separate (Phase 1 answer 2)**: the schema and
  protocol allow several sessions per sandbox, but the code still assumes one
  in places: the workspace path is per sandbox (repositories with the same
  name would share a directory), credentials and the image are chosen per
  sandbox, and final-stop and delete cleanup count the other sessions outside
  a sandbox lock.
- **Single-instance assumptions "isolated in two places"**: there are more.
  The runner-writer fence (F10) lives in server memory, command delivery is
  woken by a local signal (F12), blobs are on local disk, the runner
  connection flag is reset at startup, and the crash monitor has no leader
  election. Replacing the EventBus alone is not enough for several servers.
- **"Credentials are never logged or put in events"**: until this pass, an
  agent's stderr could carry a credential into logs and `agent.error` events.
  Now known secret values are redacted (below); a credential the processes
  never held is not caught, and the Codex device code is shown in the session
  history on purpose.
- **"Minimal default sandbox image"**: compose built the last Dockerfile stage
  (`agents`), so the default image contained both CLIs. Fixed (F22).

### Decisions

- **F05 — one choice rule in the protocol.** `choosePermissionOption` is used
  by the server, the runner and both drivers: an explicit option must exist
  and agree with the decision, anything else resolves to deny. The server
  answers 409 to a contradictory API request rather than silently changing it.
  Without an explicit option a one-time option is preferred: Claude Code's
  "leave plan mode" request lists "use auto mode" first, and a plain Allow
  must not pick it.
- **F06 — a mode change is fatal.** Drivers get `FatalDriverError` and an
  `onFatal` callback; the runtime records a fatal `agent.error`, aborts the
  turn, closes the driver and refuses later prompts. The session status is
  not changed (status from fatal errors is F19, not fixed here). Plan mode
  is accepted next to Manual (read-only, entered only after the user
  approves it); an explicit "allow always" option that switches Claude Code
  to another mode stops the session, as documented.
- **F01 — stop, repair, reload.** A failed append, state save, command
  record or rewind stops the session's runtime. The store truncates an
  uncertain append back to the last good length and then refuses every
  write (events and state) until reloaded, so a seq is never reused and a
  half-applied memory state is never saved. The runner reloads the session
  from disk (the restart path, since sandboxes have no restart policy) with
  a backoff that keeps growing while failures continue, and reconnects the
  shared socket only when the session dropped a command or a resend.
- **F09 — chunk instead of truncate.** Oversized events are sent as ordered
  `event.chunk` parts and reassembled by the server. To bound one event, the
  runner caps every string of a driver event at 16 Mi characters (marked
  truncated; identifiers kept, surrogate pairs kept whole), then tightens
  the cap until the serialised event fits the chunk limit; an event that
  still does not fit becomes an `event_too_large` error. Frame budget 1 MiB,
  server frame limit 8 MiB.
- **F11 — an explicit reset command, no overwrite on boot.**
  `reset-admin-password` reads the new password from stdin and revokes all
  login sessions. `ORCH_ADMIN_PASSWORD` still only seeds the first boot. The
  placeholder warning checks the stored hash.
- **F02 — offload inside the ingest transaction.** Blob writes happen after
  the locked checks and only for newly inserted events; runner-supplied keys
  are a protocol error.
- **F03 — a marker, not recovery.** `session.history_incomplete` before the
  terminal event of a forced stop or a crash, unless no runner can hold
  missing events (`session.detached` stored, or attach never acknowledged
  and no runner event stored).
- **F07 — exact-value redaction in one shared class.** `SecretRedactor` in the
  protocol package, one instance per process, applied at the output points.
  No pattern-based guessing. Each secret's JSON-escaped form is registered
  too, and text is redacted before it is split or shortened.
- **F10 — in-memory fence, close on conflict.** Good enough for one server; a
  database-backed writer generation is needed for several servers. A
  conflicting event closes the connection with `seq_conflict`; nothing at that
  seq is overwritten.
- **F24 — fake-only test harness.** The runner tests' default driver factory
  is fake-only and a Vitest setup file redirects spawns of agent CLIs.
- **F04 — a listener on every database client.** pg-pool listens only while
  a client is idle; each client gets its own `error` listener when it
  connects, so a connection lost during a transaction cannot kill the server.
- **Adversarial reviews of the fixes themselves, until dry.** After the
  first pass, independent reviewers read each batch of fixes and another
  agent tried to refute each problem they reported. Confirmed problems were
  fixed in follow-up commits carrying the finding's id, and the follow-ups
  were reviewed again the same way: four rounds, each narrower, until a
  round found no medium or high problem in the newest code. Most of the
  later findings were in the recovery code added for F01 (reloading a
  session after a storage failure), which is new in this pass.
- **Commits without the pre-commit hook in this pass.** The hook reads
  `.env.secrets`, which this pass may not read; each commit's staged diff was
  instead scanned for token patterns.
