# Instructions for coding agents

This file and `AGENTS.md` have the same content (`pnpm lint` checks it). Edit
both, or edit `CLAUDE.md` and copy it over.

## Commands

```bash
pnpm install                 # install (pnpm 11, Node 24)
pnpm build                   # build every package (protocol first)
pnpm lint                    # eslint (incl. TSDoc rules) + prettier check + AGENTS.md sync
pnpm typecheck               # tsc --noEmit in every package
pnpm test                    # unit tests (Vitest), no Docker needed
pnpm test:integration        # Postgres + Docker integration tests (Docker required)
pnpm run docs                # TypeDoc into docs/api, warnings are errors (`pnpm docs` is a pnpm built-in)
pnpm e2e                     # scripts/e2e.sh: full stack through docker compose
pnpm format                  # prettier --write
```

Run the stack: see README.md, "Quick start".

## Where things live

- `packages/protocol/src`: event, command and runner message schemas. Change
  the protocol here first, then `docs/protocol.md`.
- `apps/server/src`: NestJS modules (`auth`, `sessions`, `sandboxes`,
  `events`, `runner-gateway`, `jobs`, `db`). The four pluggable interfaces:
  `sandbox/sandbox-provider.ts`, `bus/event-bus.ts`, `blob/blob-store.ts`, and
  `apps/runner/src/drivers/agent-driver.ts`.
- `apps/runner/src`: WebSocket client, on-disk buffer, drivers.
- `apps/web/src`: routes, API client, components.
- `deploy/compose`, `images/*`: deployment.

## Rules

- TypeScript strict everywhere. Every exported function, class, interface,
  type and constant has a TSDoc comment (what, params, returns, throws, why).
  The linter enforces it.
- The display name and slug are defined only in
  `packages/protocol/src/naming.ts` and `ORCH_APP_SLUG` in the compose `.env`.
  Never hard-code the project name elsewhere, nor in table names, API routes
  or file paths. Use the `ORCH_` env prefix and `orch.` label prefix.
- Postgres is the only source of truth. Do not keep important state in
  server memory. The EventBus carries signals, never data.
- `session_events` is append-only; inserts are idempotent on
  `(session_id, seq)`.
- The server never execs into containers. The runner dials out.
- Pin exact dependency versions. Check library APIs against the installed
  version (`node_modules/<pkg>`), not from memory.
- Never commit secrets. `.env*` files are ignored, except `.env.example`.
  `scripts/check-staged-secrets.sh` runs as a pre-commit hook
  (`pnpm hooks:install`).
- Docker resources created by tests must carry the `orch.managed` label and be
  removed by the test. Never touch unlabeled Docker resources.
- Conventional Commits, English only.

## Common pitfalls

- NestJS dependency injection: always use explicit `@Inject(Token)` on
  constructor parameters. Vitest does not emit decorator metadata.
- ESM everywhere: relative imports need the `.js` extension in Node packages.
- pnpm 11 enforces `minimumReleaseAge`; a brand new package version may need a
  `minimumReleaseAgeExclude` entry in `pnpm-workspace.yaml`.
- Check a command's exit status, not its last lines: `pnpm lint | tail -1`
  in an `&&` chain hides a failure (the pipe returns `tail`'s status).
- Agent worktrees live in `.claude/worktrees/` (git-ignored). Never
  `git add -A` while one is outside `.gitignore`: it records them as
  embedded repositories.
