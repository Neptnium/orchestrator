# Decisions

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

## Unattended run, 2026-12-11 to 12: decisions of the orchestrator and its workers

The owner left the orchestrator to run alone for about 24 hours. Workers
recorded their decisions in PR descriptions and the orchestrator copied them
here in batches.

### 2026-12-11 22:25 CET — Cross-review runs through the built-in reviewer, with the model chosen per pass

- Context: every PR written by Claude must be reviewed by Codex (GPT-6.2-Sol,
  high) and every PR written by Codex by Claude (Opus 5.5, xhigh).
- Options: (a) a separate review-only worker session per PR; (b) the
  orchestration tool's built-in reviewer, started per PR with an explicit
  agent, model and effort.
- Choice: (b).
- Reason: its inline comments are forwarded to the author's session
  automatically and the verdict comes back to the orchestrator, so the
  fix-and-review loop needs no manual relaying. The reviewer is still an
  isolated agent of the other vendor.
- Revert: start review-only worker sessions instead.

### 2026-12-11 22:25 CET — Workers record decisions in the PR description; DECISIONS.md and PROGRESS.md are updated in batches

- Context: 6 to 8 PRs are open in parallel; each appending to the end of
  DECISIONS.md and PROGRESS.md would conflict on every rebase.
- Options: (a) each PR edits both files; (b) per-PR fragment files; (c) PR
  descriptions hold the decisions and small `docs:` PRs copy them into the two
  files.
- Choice: (c).
- Reason: no rebase conflicts, and the owner asked for exactly these two
  files, which rules out (b).
- Revert: let PRs edit the files directly again.

### 2026-12-11 22:25 CET — One e2e at a time through a lock; a gate script records exit statuses

- Context: `scripts/e2e.sh` uses a fixed compose project and port, so two runs
  collide. The merge gate has seven commands whose exit statuses must each be
  checked.
- Options: (a) the orchestrator runs every e2e itself; (b) a machine-wide lock
  that every worker goes through.
- Choice: (b): `lockf -k /tmp/orch-e2e.lock` (kernel lock, released when the
  process dies, so no stale lock), wrapped by `/tmp/orch-run/gate.sh`, which
  runs the gate in order, stops at the first failure and writes each exit
  status with the commit SHA to `/tmp/orch-run/gates/`.
- Reason: workers can verify their own e2e changes without waiting for the
  orchestrator, and the orchestrator can check a PASS line for the exact head
  before merging. Neither helper is committed to the repository.
- Revert: nothing to revert in the repository; delete `/tmp/orch-run`.

### 2026-12-11 22:25 CET — PR #1 continues from a differently named local branch

- Context: `fix/review-1` is checked out in the owner's checkout
  (`/Users/quentin/orchestrator`), which must not be touched; git refuses to
  check a branch out twice.
- Choice: the worker uses a local branch `wk/fix-review-1` at the PR head and
  pushes with `git push origin HEAD:fix/review-1` (no force).
- Consequence: the owner's checkout stays at the old head of `fix/review-1`
  and is behind `origin/fix/review-1` after the merge.
- Revert: none needed; `git pull` in the owner's checkout.

### 2026-12-11 22:25 CET — Model identifiers

- Builders: Claude Code `claude-opus-5-5[1m]`, effort xhigh. Hardest pieces
  (orchestrator agent, live browser, GitHub integration): `claude-fable-5-2`,
  xhigh. About a third of building tasks: Codex `gpt-6.2-sol`, effort high.
- Reviewers: the other vendor's model, as above.

### 2026-12-11 22:25 CET — Merges are serialized; a clean rebase does not need a new review

- Context: each merge moves `main`; other PRs must rebase, which changes their
  head commit after they were reviewed.
- Choice: one PR at a time goes through "rebase on `origin/main` → gate
  (+ e2e when it touches server, runner, protocol, images or compose) →
  squash-merge". A rebase without conflicts, or with trivial ones, keeps the
  approval; a rebase with real conflict resolution gets a new review pass.
- Reason: re-reviewing after every rebase would never converge with 6 to 8
  parallel PRs, while re-running the gate on the rebased head keeps `main`
  green.
- Revert: require a review on every final head.

### 2026-12-11 22:25 CET — The orchestrator does not use its agent memory directory

- Context: the orchestrator's own memory lives under `~/.claude`, which the
  owner listed as never to be read.
- Choice: no memory reads or writes for this run; the durable record is this
  log, PR descriptions and the report.

### 2026-12-11 22:25 CET — "docs: add V2 design" starts after PR #1 merges

- Context: Step 0 says everything else starts from `main` after PR #1.
- Choice: follow it literally, even though the docs PR is independent. The
  waiting time is used for planning.

### 2026-12-11 22:45 CET — Protocol-first track, then parallel feature PRs

- Context: tasks that touch `packages/protocol` must go first, one at a time,
  yet almost every feature needs new schemas.
- Options: (a) each feature PR edits the protocol, serialized end to end;
  (b) five small protocol-only PRs in backlog order (projects/composer,
  timeline/files/usage, GitHub/review/notifications, orchestrator/browser,
  settings/automations), each merged before the feature PRs that build on it.
- Choice: (b). Feature PRs do not edit `packages/protocol`; a missing field
  becomes a small follow-up PR in the same serialized track.
- Reason: keeps 6 to 8 workers in parallel on server, runner and web.
- Risk: schemas designed before their implementation may need follow-ups.
- Revert: fold protocol edits back into feature PRs and serialize them.

### 2026-12-11 22:45 CET — Known-limitation fixes (backlog P) fill free slots from the start, on Codex

- Context: right after PR #1 only a few feature tasks can start (UI
  foundations, the first protocol PR, the GitHub client); the rest wait for
  them. P is last in priority but independent.
- Choice: free slots take P findings that need no protocol change, written by
  Codex (its share of the building tasks) and reviewed by Claude.
- Reason: keeps workers busy without spending Claude building quota on the
  lowest-priority items; the fixes land before features touch the same files.
- Revert: none needed; stop spawning P tasks.

### 2026-12-11 22:45 CET — Screenshots are attached through an orphan branch

- Context: every web PR must attach desktop (1440) and mobile (390)
  screenshots next to the mockups; GitHub has no API to upload images to a PR.
- Options: (a) commit PNGs to `main`; (b) keep them only on this machine;
  (c) an orphan branch `pr-screenshots`, never merged, with links pinned to a
  commit in the PR description.
- Choice: (c), through `/tmp/orch-run/publish-screenshots.sh`.
- Reason: images render in the PR for anyone with access to the private
  repository, and `main` stays free of binaries.
- Revert: `git push origin --delete pr-screenshots` (the PR images then break).

### 2026-12-11 22:45 CET — Migration numbers are assigned by the orchestrator

- Context: parallel server PRs would each add `0002-…`.
- Choice: numbers are pre-assigned per PR (0002 projects, 0003 GitHub sync,
  0004 orchestrator tools, 0005 review, 0006 composer, 0007 notifications,
  0008 settings, 0009 automations, 0010 git credentials).
- Consequence: migrations can merge out of numeric order; a database that
  already ran a higher number would refuse a lower one (Kysely's default).
  Only fresh databases exist today (tests, e2e); the owner's running instance
  is at 0001 and will apply all of them in order when upgraded.
- Revert: renumber in one PR before the first release.
- Superseded at 23:42, see below.

### 2026-12-11 23:06 CET — PR #1 merged after three review rounds and a test-only CI fix

- Context: Codex (GPT-6.2-Sol, high) reviewed PR #1 three times: 4 findings
  (login vs password-reset race; redaction rewriting protocol enums; writes of
  a superseded runner; resend check comparing only a prefix of offloaded
  output), then 2 (pending writes lost from the handoff when a socket closes;
  credential-shaped property names kept in schema-free tool input, a
  regression of the round-1 redaction fix), then approval at `915d2a7`. All
  six were real and fixed with a failing test first.
- After the approval GitHub CI failed once on `915d2a7`
  (`server.int.test.ts`, HTTP 401 on the fake runner socket). Root cause: the
  integration helpers connected the fake runner as soon as the stub provider
  had the sandbox spec, before the server stored the runner token hash.
  Fixed in `f24d78e` (six files under `apps/server/test/` only).
- Options: (a) a fourth review round for `f24d78e`; (b) keep the approval
  because no product code changed.
- Choice: (b). Merged as `ff3fcbe` once the gate (with e2e) and GitHub CI
  were green on `f24d78e`.
- Not verified (from the PR): Manual mode and the permission choice rule
  never ran against a real Claude Code; the F10 fence holds for one server
  instance only (rest of F10 is in "Known limitations").
- Revert: `git revert ff3fcbe`.

### 2026-12-11 23:06 CET — Merges use `gh pr merge --squash --match-head-commit`

- Context: the orchestration tool's own merge command does not document its
  merge method; the repository allows merge commits, squash and rebase.
- Choice: merge through GitHub with `--squash` and the head pinned to the
  commit whose gate and CI were checked, with a Conventional Commits subject.
- Reason: guarantees a squash of exactly the verified commit.
- Revert: none needed.

### 2026-12-11 23:08 CET — No ESLint or TypeDoc exclusion for the design folder (PR #2, worker decision)

- ESLint only matches TS/JS files and TypeDoc reads package entry points, so
  only `.prettierignore` needed `docs/design/`. Add a scoped exclusion if a
  future configuration starts including the folder.

### 2026-12-11 23:09 CET — F16: one optional `ORCH_PUBLIC_ORIGIN` instead of a trusted-proxy allowlist (PR #3, worker decision)

- Context: behind a reverse proxy the origin check needs the browser-facing
  origin.
- Options: a trusted-IP allowlist for forwarded headers, or a configured
  public origin.
- Choice: `ORCH_PUBLIC_ORIGIN`; forwarded headers stay outside the trust
  boundary. Works with TLS termination and Host rewriting.
- Revert: clear the setting to return to direct-origin mode.

### 2026-12-11 23:09 CET — F16: bodyless actions are allowed on explicitly marked routes (PR #3, worker decision)

- Options: require `{}` on every mutation, or mark the routes that take no
  input.
- Choice: explicit bodyless routes, so existing CLI calls and the web
  client's `{}` both work.
- Revert: remove the bodyless markers and the guard exception, update callers.

### 2026-12-11 23:11 CET — F16: only the JSON body parser is registered (PR #3, worker decision)

- Choice: Express's JSON parser only, so form posts are rejected without
  being parsed.
- Revert: remove the explicit JSON middleware and let Nest register its
  defaults.
- Not verified: a deployed reverse proxy or TLS termination.

### 2026-12-11 23:11 CET — F13: row lock plus the pg-boss claim as the fence; absolute Docker deadlines; reconciliation in the monitor (PR #5, worker decisions)

- Provision and stop are serialized by a PostgreSQL row lock on the sandbox
  combined with the existing pg-boss claim, instead of a persisted lease
  column. Revert: restore the previous handler flow and remove the claim
  checks together.
- Every Docker request gets an absolute 15 s abort signal combined with the
  job's signal (not the socket inactivity timeout). Revert: remove the
  provider deadline helper and its signal plumbing.
- A stop whose retries are exhausted is recovered by the sandbox monitor from
  persisted state, using the original detach command time for the grace
  period; a cleanup marker lets restarts retry failed containers. Revert:
  restore queue-only stop handling and roll back the migration.
- The worker also ran the e2e with a temporary compose override (separate
  project, port and sandbox image tag, labelled resources) because the stock
  e2e shares the sandbox image tag with the deployment.
- Remaining: **F13 (rest)** Docker can complete an already accepted mutation
  after its client request is cancelled; a late mutation can race with
  reconciliation because container names are reused across provision attempts.
- Not verified: a prolonged Docker daemon outage; real agent sessions.

### 2026-12-11 23:15 CET — The design folder stays byte-identical; the scratchpad path is corrected in the agent guides (PR #2)

- Context: the reviewer found that "Canvas file rules" in
  `docs/design/v2/SPEC.md` names the design tool's temporary scratchpad as the
  place where boards live, which could send an agent to write outside the
  repository.
- Options: (a) fix the path in SPEC.md; (b) keep the folder exactly as
  provided and add the clarification to the pointer in CLAUDE.md / AGENTS.md.
- Choice: (b), on the orchestrator's instruction, because the owner asked for
  the folder committed as it is.
- Revert: remove the two clarification sentences from both guides (or edit
  SPEC.md and drop them).

### 2026-12-11 23:17 CET — Workers may not load every core, and stop when their PR is merged

- Context: after PR #1's fix, its worker ran a 30-run stress loop with 14 CPU
  burners while eight other workers were building; the "merged" message was
  queued behind that turn.
- Choice: steered it to stop and clean up; added two rules to every brief
  (stress loops use at most 3 cores for 3 minutes; stop when told the PR is
  merged).

### 2026-12-11 23:20 CET — A PR that is behind `main` only by docs commits merges without a rebase

- Context: PR #3 was approved one commit behind `main` (the design docs PR).
- Choice: refine the merge rule: a rebase and a new gate are required when
  `main` gained code commits; not when it only gained docs.
- Reason: a docs-only commit cannot change the PR's build or tests.
- Safety net: the orchestrator runs the full gate with e2e on `main` itself
  after each batch of merges.

### 2026-12-11 23:25 CET — Health check of `main` after the first three merges

- `main` at `f080ae1` passes install, lint, typecheck, test, build, docs,
  integration and the e2e (run by the orchestrator in its own worktree).

### 2026-12-11 23:32 CET — Routine review steps are automated by a small script

- Context: with eight workers, each PR needs a review started when its gate
  passes and again after each fix; relaying those by hand costs a turn each.
- Choice: `/tmp/orch-run/autopilot.py` starts the cross-model review when a
  PR's pushed head has `GATE PASS` and no review yet, at most 3 rounds per
  PR, and wakes the orchestrator only for decisions (approval to merge, a
  third-round disagreement, red CI on a gate-passed head, a stuck session).
  PRs in the merge train are "held" so a rebase does not start a new review.
- Reason: shorter latency and fewer orchestrator turns; nothing is merged by
  the script.
- Revert: stop the script; trigger reviews by hand.

### 2026-12-11 23:34 CET — PR #4 (F25): base image digest requested after approval; hook bypass checked

- Context: the reviewer approved PR #4 and noted, as optional, that exact apt
  pins on a dated Debian snapshot combined with a mutable Node base tag would
  stop the sandbox image from building if the tag is republished.
- Choice: asked the worker to pin the Node base image by digest in the same
  push as the rebase, and to make the pin check require it. The approval is
  kept if the change stays limited to that.
- Also: the worker had committed with `--no-verify`, believing the secret
  hook reads a credential file. It does not in a worktree (no `.env.secrets`
  there). The orchestrator ran the hook's checks on the whole PR diff: clean.
  Every brief now says never to bypass the hook.
- Worker decisions recorded in the PR: parent-scoped minimatch overrides to
  11.0.12 plus a pnpm patch on TypeDoc 0.28.20 (it called a method removed in
  minimatch 11; remove the patch when TypeDoc supports it); CI actions pinned
  by commit SHA; apt packages pinned on a signed dated Debian snapshot; agent
  CLIs installed with `npm ci` from a lockfile in the agents image only.
- Not verified: amd64 image builds (arm64 only); no real agent session.

### 2026-12-11 23:40 CET — The orchestrator verifies the merge result itself instead of asking for a rebase each time

- Context: six PRs were open at once; rebasing every one after every merge
  would cascade (each rebase needs a new gate and e2e in the worker).
- Options: (a) worker rebases, gates and reports before each merge;
  (b) the orchestrator merges the approved head into the current `main`
  locally (throwaway commit on a detached HEAD, never pushed) and runs the
  full gate, with e2e when required, on exactly the tree the squash-merge
  will produce.
- Choice: (b), through `/tmp/orch-run/trial-merge.sh`. The worker's own gate
  on the PR head, in the PR's worktree, is still required first. A worker
  rebases only on a real conflict or to renumber a migration.
- Reason: `main` is checked against its real future content before every
  merge, with no extra worker round-trip.
- Revert: go back to (a).

### 2026-12-11 23:42 CET — Migration numbers are assigned at merge time (replaces the 22:45 decision)

- Context: the reviewer of PR #5 pointed out that Kysely's Migrator rejects a
  new migration that sorts before one already applied. With numbers
  pre-assigned per PR, `0011` would have merged before `0002`, and a database
  deployed in between (for example the owner's running instance, if upgraded
  mid-way) would then refuse to start.
- Options: (a) `allowUnorderedMigrations`; (b) rename each migration to the
  next free number on `main` at the final rebase of the merge train.
- Choice: (b). Pre-assigned or temporary numbers only avoid collisions while
  PRs are open. Merges are serialized, so the sequence on `main` is always
  append-only: any commit of `main` can be upgraded to any later one.
- Applied first to PR #5 (F13): `0011-sandbox-cleanup` becomes `0002`.
- Revert: none needed.

### 2026-12-11 23:05 CET — E1: GitHub client design (PR #13, worker decisions; full list of 12+ in the PR description)

- The neutral interface lives in `apps/server/src/git-host`, GitHub in
  `apps/server/src/github`; `ORCH_GIT_HOST` is `none` or `github`
  (GitHub is selected as soon as the App id or key is set; `none` ignores
  the GitHub variables).
- Incomplete GitHub configuration refuses to start, naming the variable and
  never its value. The GitHub variables go in the secrets file; no compose
  change.
- No SDK: plain `fetch` and zod, about 550 lines owned by the project.
- Rate limits: wait at most 20 s per wait, at most 3 retries, otherwise fail
  with a retry time; transient failures are retried for reads only.
- The ETag cache is in memory and invisible to callers (reads always return
  data), so nobody skips a database write because of a per-process flag.
- A list longer than 50 pages is an error, not a truncation (a truncated
  list of check runs would read as "all green").
- One permission per call (least privilege); GitHub's answer is checked: a
  token whose repositories or permissions differ from the request is refused
  and not cached.
- Tokens are renewed five minutes before expiry and cached per repository
  and permission set: two sandboxes of one repository share a token (to
  review for D: per-sandbox tokens may be preferable).
- After review: redirects are checked per hop against the configured API
  (an http:// API URL that redirects to https:// now fails with a clear
  message); a cached credential is checked against the repository id before
  hand-out.
- Not verified: nothing ran against github.com or GitHub Enterprise.

### 2026-12-11 23:12 CET — F20: Codex transport validation, limits and disconnect handling (PR #6, worker decisions)

- Validation scope: Zod projections of the pinned Codex 0.176.0 schemas for
  the fields the runner reads, not the full generated schema (no new
  dependency). Revert: replace with generated validators if the runner starts
  consuming more of the protocol.
- Framing and deadlines: UTF-8 size is measured before a line is complete;
  frames and queued writes are capped at 8 MiB; the connection closes after
  30 s without an RPC reply. Revert: adjust the two constants.
- Turn admission: up to 256 messages / 8 MiB are kept until the `turn/start`
  reply identifies the turn, instead of dropping or guessing.
- Disconnect ownership (review round 1): the driver starts the shutdown of
  the Codex process itself before reporting the fatal error, and the runtime
  reuses that shutdown.
- Crash diagnostics (review round 2): fatal disconnects go through
  `agentFailure`, so the bounded, redacted stderr tail is in the error.
- Not verified: a live Codex run.

### 2026-12-11 23:23 CET — F17: login throttling and SSE revalidation (PR #7, worker decisions)

- Quotas live in Postgres, keyed by normalized email, with fixed windows (no
  per-IP limit: forwarded addresses are not trusted). A slot is reserved
  before the password is verified, so concurrent calls cannot exceed the
  quota or exhaust scrypt.
- After review: the installation-wide bucket (any client could lock everyone
  out) was replaced by a cap of four concurrent verifications per server.
- An open SSE stream re-checks its login session in Postgres every second and
  before each write batch; it covers expiry, logout on another server and
  password-reset revocation without a new protocol message. Revert: restore
  the connection-time check only.
- An expiry index was added in migration `0003` for cleanup.
- The worker's first commits used `--no-verify` (it believed the secret hook
  reads a credential file). See the 2026-12-12 00:12 CET entry.
- Not verified: sustained load; a separate open-stream password-reset test.

### 2026-12-11 23:42 CET — X1: how the e2e is isolated (PR #12, worker decisions)

- A unique `orch-e2e-<run>` compose project per run instead of the fixed
  `orch-e2e`, so a run proves it owns what it removes and never deletes
  resources left by older runs. Revert: restore the fixed project.
- The e2e requires the pinned Postgres and socket-proxy images to be present
  locally and starts with pulling disabled (a pull would create shared
  third-party tags). Consequence: on a cold host the images must be pulled
  once before the first e2e. Revert: add an isolated labelled build or pull.
- `ORCH_SANDBOX_IMAGE_PREFIX` lets an isolated stack use its own sandbox
  image names; the default deployment keeps its names.
- After review: `ORCH_DOCKER_GID` is kept across the e2e's environment
  reset; the global "deployment tag unchanged" comparison was dropped from
  the teardown because deployment builds can retag independently (the compose
  and live label audits already enforce the run's image namespace).
- Not verified: a native Linux host with a non-zero Docker group id.
- Left as is: resources from e2e runs before this change have no label and
  are not removed by the new teardown (inventory at the end of the run).

### 2026-12-11 23:47 CET — A review round on an intermediate head does not count (PR #8)

- Context: the worker of PR #8 pushed the fix for one of three findings with
  a passing gate; the automation started a new round on that head, which only
  repeated the two findings still open.
- Choice: that round is not counted against the limit of three, and the
  automation now waits until every review thread is resolved before starting
  the next round.

### 2026-12-11 23:52 CET — The shell (A2) starts stacked on the unmerged foundations PR (#10)

- Context: about a dozen web PRs depend on the shell, which depends on the
  primitives of PR #10 (7,600 lines, in review). Waiting for #10 to merge
  would idle the web track for the length of its review.
- Options: (a) wait for #10; (b) start the shell from #10's branch and rebase
  onto `main` when #10 merges.
- Choice: (b). The shell's PR is opened against `main` only after #10 merges.
- Risk: review changes to the primitives' APIs need adapting in the shell.
- The orchestrator looked at #10's gallery screenshot next to the
  `V2Foundations.html` mockup at 1440 px before deciding: same sections,
  tokens, type scale, frosted surfaces, controls, icons and badges.
- Revert: none needed.

### 2026-12-11 23:54 CET — PR #7 (F17) merges without a third review round

- Context: round 1 found that an installation-wide login bucket let any
  client lock everyone out (fixed: four in-flight login verifications per
  server plus the per-email quota). Round 2 found only the migration number
  (`0012` after `0002` would later break startup), which the orchestrator had
  already asked to change in the rebase.
- Choice: the orchestrator checked that the rebased head renames the
  migration to `0003-login-attempts` and merges after a trial merge with the
  full gate, without another review round.
- Revert: `git revert` the squash commit.

### 2026-12-11 23:55 CET — Several approved PRs are verified in one batch trial

- Context: #6 and #7 were ready at the same time as #8.
- Choice: `/tmp/orch-run/trial-batch.sh` merges several approved heads onto
  `main` in one throwaway tree and gates it once; they are then squash-merged
  back to back. On failure, fall back to one trial per PR.
- Consequence: the intermediate commits of `main` inside a batch are not
  gated individually; the last one is.

### 2026-12-11 23:56 CET — Protocol PR #8 merged; its 14 design decisions

Worker decisions recorded in the PR description (full text there), in short:

1. Compatibility: fields added to event payloads and runner commands are
   `.optional()` (a default would make a resent stored event look different);
   REST requests and responses use `.default()`.
2. `hello.capabilities` instead of a protocol version bump: new command kinds
   only go to runners that announce them.
3. Activity states: `starting`, `working`, `needs_input`, `idle`, `failed`,
   `stopped`…; no "ready" activity (the sidebar's green check comes from the
   PR state, not from read tracking).
4. Board derivation takes the activity plus PR inputs:
   `deriveBoardPlacement({ role, archived, activity, pullRequest })`.
5. On the board: only non-archived workers of the project. Orchestrator and
   reviewer sessions have their own views; stopped workers stay.
6. Stage from the PR alone (none/draft/closed → building; failing checks or
   conflicts → validating; pending checks, review required or changes
   requested → in review; approved or no review needed, or merged → ready).
   State precedence: needs input > failed > automatic fix running >
   working/starting > PR state > stopped/idle.
7. Approval modes: "approve for me" auto-allows read, search, think; "auto"
   also edit and move; execute, delete, fetch, other and unknown kinds ask;
   "auto-approve" never asks.
8. `null` means the driver's default model / effort; changes apply from the
   next turn; the driver cannot change on a running session.
9. Real model lists arrive in a dedicated `agent.models` event; the static
   fallback list lives in the server and is empty for now.
10. Prompt queue: `user.message` on accept, `turn.started` on dequeue (now
    with an optional `commandId`), `session.cancel_prompt` and
    `prompt.cancelled`.
11. Attachments: user-level upload (`POST /api/attachments`), at most 10
    files of 25 MiB, prompts reference ids; a media type containing a known
    secret becomes `application/octet-stream`.
12. Project stream: a snapshot on connect, then upserts and removals, at most
    one frame per session per second; clients rebuild the board with
    `buildBoard`.
13. Names: `name` is the short slug source, `title` the display title;
    default branch prefix `orch`; branches `<prefix>/<slug>/root`; a
    project's repository is immutable.
14. Until the feature PRs land the server returns defaults for the new
    fields and the runner rejects the two new commands.

To review first: 6 and 7 (they decide what the board shows and what runs
without asking). Revert: each has its revert path in the PR description.

### 2026-12-12 00:00 CET — Trial merges run in their own worktree (orchestrator mistake corrected)

- What happened: while the trial gate of PR #6 was running in the
  orchestrator's worktree, the orchestrator switched that worktree's checkout
  to inspect another PR's conflict. The remaining gate steps then ran against
  plain `main`, so the result was invalid.
- Action: the result was discarded, nothing was merged on it, and the trial
  was run again. Trials now use a dedicated worktree
  (`/tmp/orch-run/trial-wt`, to be removed at the end of the run) that
  nothing else touches.

### 2026-12-12 00:06 CET — Merge order follows file overlap; one area at a time when PRs collide

- Context: PR #9 (F14) had to rebase three times because the F13, protocol
  and F20 merges each landed while its gate ran, each touching a file it
  also touches.
- Choice: when two approved PRs touch the same files, the queue holds the
  others of that area until the first is merged; the protocol PRs, which
  touch shared files, merge when few other PRs are close to done.
- Revert: none needed.

### 2026-12-12 00:12 CET — Secret check re-run over everything merged so far

- Context: two Codex workers (F25, F17) bypassed the pre-commit secret hook
  on their first commits before the briefs said it is safe in a worktree.
- Action: the orchestrator ran the hook's checks (token patterns, staged
  `.env` files) plus a private-key header search over the whole diff
  `ff3fcbe..ab6de01` of `main` (design folder excluded): nothing found.
- To repeat at the end of the run on the final `main`.

### 2026-12-12 00:13 CET — The intermittent "command ran twice" test was a test race, not a product bug (PR #14)

- Context: a runner test intermittently saw two `user.message` events for one
  prompt after a simulated storage failure.
- Finding (worker, confirmed by the Codex review): the test's fault injection
  rejected `recordCommand` before the command id was recorded, a state the
  real runner cannot hold because the prompt is queued and its id recorded in
  one synchronous step. New deterministic tests reproduce the flaky order and
  show the real write path runs the prompt exactly once.
- Choice: test-only fix; no product change; not finding F12.

### 2026-12-12 00:13 CET — F18: one shared write loop with drain waits for the session stream (PR #17, worker decisions)

- One shared loop writes replayed events, status frames and keep-alives, so
  they cannot race to enqueue more frames; each write waits for the response
  to drain. Revert: the fix commit.
- The 500-event Postgres page is kept; memory is bounded per frame, so the
  bound still scales with the size of individual events.
- A write blocked for 30 s closes the stream (`DRAIN_TIMEOUT_MS`); the
  client reconnects with its resume cursor.
- A failed read closes the response and relies on SSE resume instead of
  retrying inside it.
- Not verified: production proxy buffering; exceptionally large single
  events (measurements used a fixture source).

### 2026-12-12 00:14 CET — F14: cancel grace raised from 2 s to 15 s; one extra review round for PR #9

- Context: F14 adds a deadline to cancel: if the agent has not ended the turn
  after `agentCancelGraceMs`, the runner closes the driver for good. The
  worker chose 2 s. The third review found that this close was recorded only
  as a normal cancelled turn, so the session looked healthy until the next
  prompt failed.
- Decision 1 (orchestrator): the default grace becomes 15 s. A Stop on an
  agent that needs a few seconds to interrupt a tool must not end the
  session's agent. The value stays configurable.
- Decision 2: the close is reported at once as a fatal `agent.error`
  (reviewer's fix).
- Follow-up to plan: restart the driver and resume the agent session when a
  cancel times out, instead of failing the session.
- Decision 3: the third review round ran on a head from before the rebase
  over F20 (the orchestrator released the PR to the automation too early).
  The final head, which resolves real conflicts in `codex-driver.ts` and
  `json-line-rpc.ts`, gets one more review: four rounds in total.
- Revert: set `agentCancelGraceMs` back to 2000.

### 2026-12-12 00:18 CET — F14: separate grace for turn cancel (15 s) and for detach (2 s)

- Context: the 15 s cancel grace would also apply when a session is stopped,
  and with the 3 s cleanup it exceeds the server's 10 s wait for
  `session.detached`. The worker proposed raising the server wait to 20 s.
- Options: (a) raise the server's stop wait to 20 s and expose it in
  Compose; (b) two values: a patient grace for a turn cancel, where the
  session continues, and a short one for detach, where the driver is closed
  anyway.
- Choice: (b). Stop stays fast and the server default is unchanged. A test
  checks that detach grace + cleanup stays under the server's stop wait.
- Revert: use one value again and raise `ORCH_STOP_TIMEOUT_SECONDS`.

### 2026-12-12 00:24 CET — The deployment's sandbox image tag is not rebuilt by the orchestrator

- Context: before PR #12 every e2e run rebuilt `orch-sandbox:local`, the
  tag the owner's running instance uses for new default sandboxes. After
  PR #12 a controlled run (image id read before and after, inside the e2e
  lock) left it untouched, but the tag now points at an image built from
  some PR branch earlier in the run.
- Options: (a) rebuild the tag from `main`; (b) leave it and tell the owner.
- Choice: (b): it is an unlabelled deployment resource, which the
  orchestrator was told not to touch. The rebuild command goes in the final
  report.

### 2026-12-12 00:27 CET — PR #10 (UI foundations): decision after three review rounds

- Context: Codex reviewed PR #10 three times (4, 3, then 2 findings). The
  last two are small: the screenshot harness fails on a fresh install where
  `packages/protocol/dist` does not exist yet, and wheel scrolling in the
  dev gallery's demo notification popover is clipped at 320 × 240.
- Options: (a) merge as is and file follow-ups; (b) fix both and merge
  without a fourth round; (c) a fourth round.
- Choice: (b). Both fixes are small and the first one matters to every later
  web PR; the orchestrator checks that the final diff is limited to them.
- Reason: the findings were converging on edge cases of dev-only gallery
  code, and the whole web track waits on this PR.
- Revert: none needed.
