# Progress

## Morning report (2026-12-11)

All nine milestones (M0 to M8) are done, committed and pushed to the private
repository `Neptnium/orchestrator` (`main`, CI green). Every check listed
below was run tonight and passed.

### What works

- `cp deploy/compose/.env.example deploy/compose/.env && docker compose -f
deploy/compose/docker-compose.yml up --build` gives a working app on
  http://localhost:8080 (login `admin@example.com` / `change-me-now`, change
  it). All 8 goal steps work: log in, create a session (name + optional public
  git URL), a sandbox container starts and its runner connects, a prompt
  streams the fake agent's scripted reply (chunks, tool call with result,
  permission request), Allow/Deny continues the turn, reload or a second
  device shows the full history, a server restart mid-turn loses nothing,
  Stop removes the container (Delete also removes the volume).
- A sandbox that exits or is OOM-killed is detected within about 2 s and the
  session shows as crashed with the reason.
- The UI works on a 375 px wide screen and installs as a PWA (manifest and
  icons; no service worker or push yet).
- Real agents (M8): sessions can use **Claude Code** (ACP, with your
  subscription token) or **Codex** (`codex app-server`, device-code login),
  chosen per session. Claude Code was verified for real; Codex only up to the
  handshake (no credential). Start with `--profile agents` and read
  [docs/real-agents.md](docs/real-agents.md).

### How to run it

```bash
cp deploy/compose/.env.example deploy/compose/.env
docker compose -f deploy/compose/docker-compose.yml up --build
# real agents: add --profile agents, and put CLAUDE_CODE_OAUTH_TOKEN in ./.env.secrets
```

### What was verified, and with which command

| Check                                                           | Command                                                              | Result                                                                                                                                                   |
| --------------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lint (ESLint with TSDoc rules, Prettier, CLAUDE.md = AGENTS.md) | `pnpm lint`                                                          | pass                                                                                                                                                     |
| Types                                                           | `pnpm typecheck`                                                     | pass                                                                                                                                                     |
| Unit tests                                                      | `pnpm test`                                                          | 184 pass (protocol 13, server 70, runner 58, web 43)                                                                                                     |
| Integration (real Postgres, real Docker, socket proxy)          | `pnpm --filter @app/server test:integration`                         | 32 pass                                                                                                                                                  |
| Build                                                           | `pnpm build`                                                         | pass                                                                                                                                                     |
| API docs                                                        | `pnpm run docs`                                                      | no warnings                                                                                                                                              |
| End to end, steps 1 to 8 + crash                                | `scripts/e2e.sh`                                                     | 3 consecutive green runs on the final code (10 green runs tonight in total; 2 failures were builds of a half-edited tree, see known issues)              |
| Real Claude Code, in a sandbox                                  | `scripts/real-claude-check.sh`                                       | pass: streaming, tool call, permission allow (hello.txt created) and deny (bye.txt absent), turn completion, token in no log; 3 real turns used in total |
| Real Codex handshake, no credential                             | ad-hoc script against `codex app-server` 0.176.0 in the agents image | `initialize`, `account/read`, `thread/start`, `turn/start` shapes as implemented                                                                         |
| UI against the real stack                                       | built-in browser at 375 px                                           | login, create, live stream, tool cards, permission Allow, reload with history                                                                            |
| CI                                                              | GitHub Actions on push                                               | green                                                                                                                                                    |

### What does not work or was skipped

- **Codex end to end is untested**: no credential. The real device-code login,
  approvals and file changes have only been exercised against a scripted
  app-server.
- **Container creation with host access** is the remaining Docker risk: the
  proxy refuses bind mounts and exec, but not privileged mode, host network
  or host PID in a create body (ARCHITECTURE.md, security model).
- Sandboxes on the shared network can reach each other.
- Single server instance only (in-memory EventBus, connection flag reset at
  startup, crash monitor without leader election).
- No service worker, no push notifications, no offline mode.
- The terms of both vendors restrict subscription logins in third-party
  products; check them before offering this to others (docs/real-agents.md).
- License not chosen (TODO; no LICENSE file).

### The three most useful next steps

1. **Try Claude Code yourself in the UI** (`--profile agents`, the token is
   already in `.env.secrets`), then **log Codex in** with the device code
   from a Codex session (enable device-code login in ChatGPT first).
2. **Close the container-creation risk**: validate `POST /containers/create`
   bodies (no privileged, no host namespaces, no devices, no extra
   capabilities) with a small filtering proxy, or move sandboxes to rootless
   Docker / gVisor; and isolate sandboxes from each other on the network.
3. **Make the agent loop pleasant on a phone**: web push for permission
   requests and finished turns (service worker), plus the "Agent accounts"
   settings page so credentials are entered in the UI instead of a file.

## Pull requests merged during the unattended run (2026-12-11 to 12)

This table records the first five pull requests merged during the run.

| PR  | Topic                                                                              | Author (agent / model)                                                     | Reviewer                                                                                                                       | Checks                                                                                                                      | Merged (CET)                |
| --- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| #1  | fix: first code review findings F01–F11, F22, F24                                  | earlier Claude session; review fixes by Claude Code / Opus 5.5 (1M), xhigh | Codex / GPT-6.2-Sol, high: 3 rounds (4, 2, 0 findings), approved                                                               | gate + e2e pass on `f24d78e`; GitHub CI green                                                                               | 2026-12-11 23:06, `ff3fcbe` |
| #2  | docs: add V2 design (docs/design/v2 as provided, pointers in README/CLAUDE/AGENTS) | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: 2 rounds (1 finding, then approved)                                                        | gate pass on `69a093a` (no e2e: docs only); GitHub CI green                                                                 | 2026-12-11 23:21, `568b59d` |
| #3  | fix(server): harden HTTP mutations (F16)                                           | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: approved first round, no findings                                                          | gate + e2e pass on `5fdce91`; GitHub CI green                                                                               | 2026-12-11 23:22, `f080ae1` |
| #4  | fix(deps): pin tooling and image dependencies (F25)                                | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: approved first round; base image digest pin added afterwards at the orchestrator's request | gate + e2e pass on `c5e5923` (one intermittent runner unit test failure on the first run, passed on retry); GitHub CI green | 2026-12-11 23:39, `1f38b15` |
| #5  | fix(server): fence sandbox jobs and recover cleanup (F13); migration 0002          | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: approved first round; migration rename and index added afterwards from its suggestions     | gate + e2e pass on `01391fc`; GitHub CI green; merge result on `1f38b15` verified with gate + e2e                           | 2026-12-11 23:43, `c06b273` |

## Milestones

| Milestone             | Status | Verified by                                                                                                                                                                                   |
| --------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M0 Repo skeleton      | done   | `pnpm install && pnpm lint && pnpm test`                                                                                                                                                      |
| M1 Protocol           | done   | `pnpm --filter @app/protocol test` (13), lint, typecheck, `pnpm run docs`                                                                                                                     |
| M2 Server core        | done   | `pnpm --filter @app/server test:integration` against real Postgres (restart without loss, resync on gap, stop, OOM crash, vanished container, provisioning failure), 3 consecutive green runs |
| M3 Runner             | done   | `pnpm --filter @app/runner test`: disconnect mid-turn, server data loss, runner restart, command idempotency; 10+ consecutive green runs                                                      |
| M4 Docker sandbox     | done   | integration tests against real Docker: lifecycle, idempotency, exit code, OOM kill, limits, socket proxy allowlist with exec denied                                                           |
| M5 Web app            | done   | 43 tests, build, browser check against a mock and then the real stack at 375 px                                                                                                               |
| M6 Compose + e2e      | done   | `scripts/e2e.sh` green; quick start checked by hand                                                                                                                                           |
| M7 Hardening          | done   | `scripts/e2e.sh` 3 consecutive green runs from a clean state; one real bug found and fixed (see log)                                                                                          |
| M8 Real agent drivers | done   | `scripts/real-claude-check.sh`; driver tests with a scripted ACP agent and a scripted app-server; real Codex handshake; `scripts/e2e.sh` 3 green runs afterwards                              |

## Log

- 2026-12-10 M0: pnpm workspace, TypeScript 5.9 strict, ESLint (TSDoc rules
  verified to flag undocumented exports), Prettier, Vitest, TypeDoc, CI
  workflow, first drafts of the docs, pre-commit secret check (verified on
  fake values). Private repository created.
- 2026-12-10 M1: protocol package: event types and payload schemas,
  session/sandbox statuses with the status projection, runner commands and
  WebSocket messages, REST DTOs, SSE names; docs/protocol.md.
- 2026-12-10 M2: NestJS server: config, Kysely migrations, scrypt auth with
  HTTP-only cookie, sessions/sandboxes API, idempotent event log with status
  projection, persisted runner commands, runner WebSocket gateway, SSE with
  Last-Event-ID resume, pg-boss provisioning and stop jobs, crash monitor,
  BlobStore for large tool outputs.
- 2026-12-10 M3 (parallel worktree, merged): runner with WebSocket client,
  per-session on-disk buffer and state, resend after reconnect, idempotent
  commands, workspace clone, AgentDriver interface and FakeAgentDriver.
- 2026-12-10 M4 (parallel worktree, merged): DockerSandboxProvider through
  wollomatic/socket-proxy 1.14.0 (allowlist in docs/docker.md), sandbox
  image, server entry point.
- 2026-12-10 M5 (parallel worktree, merged): React 19 + Vite 8 SPA with
  TanStack Router/Query and Tailwind 4, PWA manifest from the naming
  constants, PNG icons.
- 2026-12-10 M6: compose stack, server image, `scripts/e2e.sh`. First run
  green: 137 contiguous events across a server restart mid-turn.
- 2026-12-10 M7: e2e three times in a row, green. TypeDoc extended to server
  and runner, full tool output link in the UI, CONTRIBUTING completed. Fixed
  an unhandled ECONNRESET on refused WebSocket upgrade sockets, which could
  kill the server process (found through a flaky runner test); regression
  test added.
- 2026-12-11 M8: ClaudeCodeDriver (ACP via claude-agent-acp 0.117.0),
  CodexDriver (codex app-server 0.176.0) with device-code login, agents image
  target (compose profile `agents`), per-session driver choice in the API and
  UI, Claude token passed only to claude-code sandboxes. The first real run
  showed the adapter defaults to `auto` permissions; the driver now selects
  `default` (manual). e2e re-run three times afterwards, green.

## Known issues

- `scripts/e2e.sh` builds images from the working tree: editing files while
  it runs makes it test (or fail to build) a half-written state. Two e2e
  failures tonight had this cause, none was a product bug.
- The first `tool.call` of a Claude Code edit carries the adapter's
  placeholder title ("Preparing file…"); the permission card shows the real
  one. The protocol has no tool-title update yet.
- Token usage is not reported by the real drivers (`usage: null`).
- The runner's `events.jsonl` is never compacted (deleted with the session).
- The web bundle is one 450 kB chunk (mostly zod); no code splitting.
- `GET /containers/json` through the proxy lists every container on the host.
- Codex shows a "bubblewrap not found" warning on stderr; harmless with
  `danger-full-access`.
