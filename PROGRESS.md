# Progress

## Milestones

| Milestone             | Status  | Verified by                              |
| --------------------- | ------- | ---------------------------------------- |
| M0 Repo skeleton      | done    | `pnpm install && pnpm lint && pnpm test` |
| M1 Protocol           | pending |                                          |
| M2 Server core        | pending |                                          |
| M3 Runner             | pending |                                          |
| M4 Docker sandbox     | pending |                                          |
| M5 Web app            | pending |                                          |
| M6 Compose + e2e      | pending |                                          |
| M7 Hardening          | pending |                                          |
| M8 Real agent drivers | pending |                                          |

## Log

- 2026-12-10 M0: pnpm workspace, TypeScript 5.9 strict, ESLint (TSDoc rules
  verified to flag undocumented exports), Prettier, Vitest, TypeDoc (no
  warnings), CI workflow, first drafts of the docs, pre-commit secret check
  (verified on fake values).

- 2026-12-10 M1: protocol package: event types and payload schemas, session/sandbox
  statuses with the status projection, runner commands and WebSocket messages,
  REST DTOs, SSE names; docs/protocol.md with an example of every message.

- 2026-12-10 M2: NestJS server: config, Kysely migrations, scrypt auth with
  HTTP-only cookie, sessions/sandboxes API, idempotent event log with status
  projection, persisted runner commands, runner WebSocket gateway, SSE with
  Last-Event-ID resume, pg-boss provisioning and stop jobs, crash monitor,
  BlobStore for large tool outputs. Tested with a stub sandbox provider and a
  scripted runner: restart without loss, resync on gap, stop, OOM crash,
  vanished container, provisioning failure. Runner, Docker provider and web
  app are being built in parallel worktrees.
- 2026-12-10 M3 (parallel worktree, merged): runner with WebSocket client,
  per-session on-disk buffer and state, resend after reconnect, idempotent
  commands, workspace clone, AgentDriver interface and FakeAgentDriver,
  esbuild bundle `apps/runner/dist/runner.mjs`.
- 2026-12-10 M4 (parallel worktree, merged): DockerSandboxProvider through
  wollomatic/socket-proxy 1.14.0 (allowlist in docs/docker.md), sandbox image
  `images/sandbox/Dockerfile`, server entry point `apps/server/src/main.ts`.
- 2026-12-10 M5 (parallel worktree, merged): React 19 + Vite 8 SPA with
  TanStack Router/Query and Tailwind 4: login, session list and creation,
  live session view (streamed text, tool cards, permission prompt, stop,
  delete, cancel), SSE with Last-Event-ID, PWA manifest generated from the
  naming constants, PNG icons.
- 2026-12-10 M6: compose stack (server, Postgres, socket proxy, sandbox image
  build), server image, `scripts/e2e.sh` + `scripts/e2e/scenario.mjs`. First
  e2e run green: 137 contiguous events across a server restart mid-turn, no
  duplicate, container removed on stop, volume removed on delete, killed
  sandbox reported as crashed. UI checked against the real stack: login,
  create, live stream, tool cards, permission Allow, reload with history.
- 2026-12-10 M7: e2e three times in a row, all green, no flakiness found.
  TypeDoc extended to server and runner. Web links truncated tool output to
  the full text. Removed dead code, completed CONTRIBUTING (drivers,
  providers, rename), README per app, agent docs. Found and fixed one
  flaky failure: an unhandled ECONNRESET on a refused WebSocket upgrade
  socket (runner test server and, more importantly, the real server gateway,
  where it could kill the process); regression test added.
- 2026-12-11 M8: ClaudeCodeDriver (ACP via claude-agent-acp 0.117.0),
  CodexDriver (codex app-server 0.176.0) with device-code login, agents image
  target, per-session driver choice in the API and UI, Claude token passed
  only to claude-code sandboxes. Real check: streaming, tool call,
  permission allow (file created) and deny (file absent), turn completion,
  no token in any log. Found and fixed: the adapter defaults to `auto`
  permissions; the driver now selects `default` (manual).

## Known issues

- None yet.
