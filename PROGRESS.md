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

This table records the pull requests merged during the run, in merge order.

| PR  | Topic                                                                                                                                        | Author (agent / model)                                                     | Reviewer                                                                                                                                                                 | Checks                                                                                                                             | Merged (CET)                |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| #1  | fix: first code review findings F01–F11, F22, F24                                                                                            | earlier Claude session; review fixes by Claude Code / Opus 5.5 (1M), xhigh | Codex / GPT-6.2-Sol, high: 3 rounds (4, 2, 0 findings), approved                                                                                                         | gate + e2e pass on `f24d78e`; GitHub CI green                                                                                      | 2026-12-11 23:06, `ff3fcbe` |
| #2  | docs: add V2 design (docs/design/v2 as provided, pointers in README/CLAUDE/AGENTS)                                                           | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: 2 rounds (1 finding, then approved)                                                                                                  | gate pass on `69a093a` (no e2e: docs only); GitHub CI green                                                                        | 2026-12-11 23:21, `568b59d` |
| #3  | fix(server): harden HTTP mutations (F16)                                                                                                     | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: approved first round, no findings                                                                                                    | gate + e2e pass on `5fdce91`; GitHub CI green                                                                                      | 2026-12-11 23:22, `f080ae1` |
| #4  | fix(deps): pin tooling and image dependencies (F25)                                                                                          | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: approved first round; base image digest pin added afterwards at the orchestrator's request                                           | gate + e2e pass on `c5e5923` (one intermittent runner unit test failure on the first run, passed on retry); GitHub CI green        | 2026-12-11 23:39, `1f38b15` |
| #5  | fix(server): fence sandbox jobs and recover cleanup (F13); migration 0002                                                                    | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: approved first round; migration rename and index added afterwards from its suggestions                                               | gate + e2e pass on `01391fc`; GitHub CI green; merge result on `1f38b15` verified with gate + e2e                                  | 2026-12-11 23:43, `c06b273` |
| #11 | docs: log batch 1 (decisions, merged PRs, known limitations)                                                                                 | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: approved first round                                                                                                                 | gate pass on `4b0b237` (no e2e: docs only); GitHub CI green                                                                        | 2026-12-11 23:52, `755a66e` |
| #8  | feat(protocol): projects, session metadata, board and composer contracts (protocol track, PR 1 of 5)                                         | Claude Code / Opus 5.5 (1M), xhigh                                         | Codex / GPT-6.2-Sol, high: 3 findings fixed, approved (one extra round on an intermediate head not counted)                                                              | gate + e2e pass on `e4f76fb`; GitHub CI green; merge result on `755a66e` verified with gate + e2e                                  | 2026-12-11 23:56, `8834488` |
| #6  | fix(runner): validate Codex JSON-RPC transport (F20)                                                                                         | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: 3 rounds (1, 1, 0 findings), approved                                                                                                | gate + e2e pass on `896d76c`; GitHub CI green; merge result on `8834488` verified with gate + e2e                                  | 2026-12-12 00:04, `5ad64aa` |
| #7  | fix(server): throttle login and revalidate SSE sessions (F17); migration 0003                                                                | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: 2 rounds (1 finding each: lockout through a shared bucket; migration number), no third round (orchestrator checked the rename)       | gate + e2e pass on `aa4b31a`; GitHub CI green; identical tree verified by the orchestrator's trial merge                           | 2026-12-12 00:11, `ab6de01` |
| #14 | test(runner): fix the F01 command-record flake (the "command ran twice" symptom was a test race, no product bug)                             | Claude Code / Opus 5.5 (1M), xhigh                                         | Codex / GPT-6.2-Sol, high: approved first round                                                                                                                          | gate + e2e pass on `6de5c13`; GitHub CI green; merge result on `ab6de01` verified with gate + e2e                                  | 2026-12-12 00:17, `693084a` |
| #12 | fix(e2e): label every resource, run-specific image tags, clean teardown (found during the run)                                               | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: 2 rounds (2 findings, then approved)                                                                                                 | gate + e2e pass on `c71dc8c`; GitHub CI green; merge result on `693084a` verified with gate + new e2e                              | 2026-12-12 00:22, `84a87dc` |
| #17 | fix(server): backpressure on SSE replay and live frames (F18)                                                                                | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: approved first round                                                                                                                 | gate + e2e pass on `617a03d`; GitHub CI green; merge result on `84a87dc` verified with gate + e2e                                  | 2026-12-12 00:30, `1c290b6` |
| #9  | fix(runner): bound agent shutdown and clean up process groups (F14)                                                                          | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: 4 rounds (1, 0, 1, 0 findings), approved; extra round granted after a rebase with real conflicts                                     | gate + e2e pass on `2011469`; GitHub CI green; merge result on `1c290b6` verified with gate + e2e                                  | 2026-12-12 00:38, `cab13d2` |
| #16 | feat(protocol): rich timeline, workspace RPC, usage and attachment download contracts (protocol track, PR 2 of 5)                            | Claude Code / Opus 5.5 (1M), xhigh                                         | Codex / GPT-6.2-Sol, high: 2 rounds (1 finding, then approved)                                                                                                           | gate + e2e pass on `dbe7f30` (contains main); GitHub CI green                                                                      | 2026-12-12 00:42, `fba403a` |
| #10 | feat(web): V2 design foundations: tokens, fonts, primitives, gallery, screenshot harness (backlog A, part 1)                                 | Claude Code / Opus 5.5 (1M), xhigh                                         | Codex / GPT-6.2-Sol, high: 3 rounds (4, 3, 2 findings), all fixed; merged on the orchestrator's decision after round 3, final diff checked                               | gate pass on `f26c44a` (web only, no e2e); GitHub CI green; merge result on `fba403a` verified with the gate                       | 2026-12-12 00:45, `2b148da` |
| #13 | feat(server): GitHub App client, single-repository tokens, fake GitHub server (backlog E, part 1)                                            | Claude Code / Fable 5.2, xhigh                                             | Codex / GPT-6.2-Sol, high: 3 rounds (6 findings in total, all fixed), approved                                                                                           | gate + e2e pass on `11bfb64`; GitHub CI green; merge result on `2b148da` verified with gate + e2e                                  | 2026-12-12 00:49, `1bb79ff` |
| #19 | fix(runner): replay from disk under socket backpressure (F09 rest)                                                                           | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: 2 rounds (1 finding, then approved)                                                                                                  | gate + e2e pass on `b874f2a` (contains main); GitHub CI green                                                                      | 2026-12-12 01:09, `fd739da` |
| #22 | docs: log batch 2 (decisions, merged PRs, known limitations)                                                                                 | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: 2 rounds (1 finding each), merged after the orchestrator checked the one-line fix                                                    | gate pass on `8961467` (docs only); GitHub CI green                                                                                | 2026-12-12 01:11, `cbf3696` |
| #20 | feat(web): V2 shell, session page, create dialog, login, phone layouts (backlog A, part 2)                                                   | Claude Code / Opus 5.5 (1M), xhigh                                         | Codex / GPT-6.2-Sol, high: 3 rounds (3, 2, 2 findings), all fixed; merged on the orchestrator's decision after round 3, final diff checked                               | gate pass on `4c45980` (web only; contains main); GitHub CI green                                                                  | 2026-12-12 01:27, `496ab9c` |
| #15 | feat(composer): runner and server composer controls: models, approval modes, queue, cancel, attachments; migration 0004 (backlog H, backend) | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: approved, then 2 more rounds after rebases (1 finding each); merged on the orchestrator's decision after round 3, final diff checked | gate + e2e pass on `c380a31`; GitHub CI green; merge result on `496ab9c` verified with gate + e2e                                  | 2026-12-12 01:44, `fc460dd` |
| #23 | feat(workspace): runner workspace tree, file previews and git state (backlog J, backend)                                                     | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: 3 rounds (1, 2, 1 findings), all fixed; merged on the orchestrator's decision after round 3, final diff checked                      | gate + e2e pass on `960d8a6`; GitHub CI green; merge result with #24 on `fc460dd` verified with gate + e2e                         | 2026-12-12 08:02, `8a70649` |
| #24 | feat(web): rich session timeline (backlog I, web)                                                                                            | Claude Code / Opus 5.5 (1M), xhigh                                         | Codex / GPT-6.2-Sol, high: 3 rounds (3, 1, 0 findings), approved                                                                                                         | gate pass on `79ac143` (web only); GitHub CI green; merge result with #23 on `fc460dd` verified with gate + e2e                    | 2026-12-12 08:02, `b93593a` |
| #29 | fix(runner): Codex login abort and Claude tool state on cancel (F23)                                                                         | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: approved first round                                                                                                                 | gate + e2e pass on `a2c8c7d`; GitHub CI green; merge result on `b93593a` verified with gate + e2e                                  | 2026-12-12 08:08, `cae0adf` |
| #32 | fix(runner): no empty model catalog before the driver knows its options (follow-up to #15)                                                   | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: approved first round                                                                                                                 | gate + e2e pass on `63cc9dd` (contains main); GitHub CI green                                                                      | 2026-12-12 08:18, `5908f35` |
| #25 | feat(web): V2 composer, model and approval pickers, prompt queue, attachments (backlog H, web)                                               | Claude Code / Opus 5.5 (1M), xhigh                                         | Codex / GPT-6.2-Sol, high: 3 rounds (5, 3, 2 findings), all fixed; merged on the orchestrator's decision after round 3                                                   | gate pass on `973a7f8` (web only); GitHub CI green; merge result on `5908f35` verified with the gate                               | 2026-12-12 08:26, `dba3516` |
| #26 | feat(web): projects in the sidebar, live sessions, hover card, pin/archive, dialogs (backlog B, web)                                         | Claude Code / Opus 5.5 (1M), xhigh                                         | Codex / GPT-6.2-Sol, high: 3 rounds (4, 3, 1 findings), all fixed; merged on the orchestrator's decision after round 3, final diff checked                               | gate pass on `5b24c21` (web only; contains main); GitHub CI green                                                                  | 2026-12-12 08:37, `1e8d957` |
| #33 | feat(web): project board with live columns, cards, search, phone layout (backlog C)                                                          | Claude Code / Opus 5.5 (1M), xhigh                                         | Codex / GPT-6.2-Sol, high: 3 rounds (3, 2, 0 findings), approved                                                                                                         | gate pass on `7ff0d4a` (web only; contains main); GitHub CI green                                                                  | 2026-12-12 08:45, `d2c0fd8` |
| #27 | feat(protocol): git credentials, pull requests, review and notification contracts (protocol track, PR 3 of 5)                                | Claude Code / Fable 5.2, xhigh                                             | Codex / GPT-6.2-Sol, high: 3 rounds (3, 2, 1 findings), all fixed; merged on the orchestrator's decision after round 3, final diff checked                               | gate + e2e pass on `b93b7ca`; GitHub CI green; merge result on `d2c0fd8` verified with gate + e2e                                  | 2026-12-12 08:55, `b5f217e` |
| #30 | feat(web): Files panel with workspace tree, filter, git marks, preview (backlog J, web)                                                      | Claude Code / Opus 5.5 (1M), xhigh                                         | Codex / GPT-6.2-Sol, high: 3 rounds (4, 2, 0 findings), approved                                                                                                         | gate pass on `f5a8be0` (web only); GitHub CI green; merge result on `b5f217e` verified with the gate                               | 2026-12-12 08:59, `be06442` |
| #18 | feat(server): projects, session metadata, board and project stream; migration 0005 (backlog B server, C server)                              | Claude Code / Opus 5.5 (1M), xhigh                                         | Codex / GPT-6.2-Sol, high: 3 rounds (4, 2, 1 findings), all fixed; merged on the orchestrator's decision after round 3, final diff checked                               | gate + e2e pass on `cf8f0e5`; GitHub CI green; merge result on `be06442` verified with gate + e2e                                  | 2026-12-12 09:13, `a2aeae2` |
| #21 | fix(runner): bound event buffers and retry blob cleanup (F21); migration 0006 (backlog P)                                                    | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: 3 rounds, all fixed; merged on the orchestrator's decision after round 3, final diff checked                                         | gate + e2e pass on `71efed9` (contains main `a2aeae2`); GitHub CI green                                                            | 2026-12-12 09:22, `064ef39` |
| #28 | test(e2e): browser smoke test of the V2 web app against a real stack (`pnpm e2e:ui`); found two timeline bugs (X3)                           | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: 3 rounds, approved                                                                                                                   | gate + e2e pass on `2b063e6`; GitHub CI green; merge result verified by a batch trial (gate + e2e) on the tree of main + #21 + #28 | 2026-12-12 09:25, `7289e5c` |
| #36 | refactor(web): features register themselves (routes, screenshots, mocks in their own folder), no shared file to edit (W1)                    | Codex / GPT-6.2-Sol, high                                                  | Claude Code / Opus 5.5 (1M), xhigh: 1 round, approved, no finding                                                                                                        | gate pass on `63d93ae` (web only); GitHub CI green; merge result on `7289e5c` passed the gate                                      | 2026-12-12 09:30, `393e7aa` |
| #34 | feat(auth): first-run setup page, first admin created with a one-time token printed in the logs; migration 0007 (backlog Q)                  | Claude Code / Opus 5.5 (1M), xhigh                                         | Codex / GPT-6.2-Sol, high: 2 rounds, approved; after three rebases the orchestrator compared the patch with the approved one and read the web port                       | gate + e2e pass on `e223925` (contains main `393e7aa`); GitHub CI green; browser smoke test not run (red on main, see #39)         | 2026-12-12 09:45, `c237aba` |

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
