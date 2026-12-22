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

- Decision log: [DECISIONS.md](DECISIONS.md) indexes the files in
  `docs/decisions/`.
- `packages/protocol/src`: event, command and runner message schemas. Change
  the protocol here first, then `docs/protocol.md`.
- `apps/server/src`: see `apps/server/README.md` for the module map. The
  pluggable interfaces: `apps/server/src/sandbox/sandbox-provider.ts`,
  `apps/server/src/bus/event-bus.ts`, `apps/server/src/blob/blob-store.ts`,
  `apps/server/src/git-host/git-host-provider.ts` (GitHub: `docs/github.md`,
  GitLab: `docs/gitlab.md`)
  and `apps/runner/src/drivers/agent-driver.ts`.
- `apps/runner/src`: `runner.ts` (lifecycle), `connection/` (WebSocket
  client), `store/` (on-disk buffer), `session/` (turn wrapper, workspace),
  `drivers/` (AgentDriver, fake driver, registry), `browser/` (the
  sandbox's Chromium, its frames, the `orch-browser` command).
- `apps/egress-proxy/src`: the egress proxy of sandboxes in restricted
  egress mode; the server's side is `apps/server/src/egress`
  (`docs/docker.md`, "Network egress").
- Live browser: `apps/runner/src/browser` and `apps/server/src/browser`
  (relay of frames to viewers). ARCHITECTURE.md, "Live browser".
- `apps/web/src`: `routes/`, `components/`, `lib/` (API client, SSE hook,
  timeline fold).
- `docs/design/v2`: the target interface. `SPEC.md` (tokens, components, rules), `preview/*.html` (mockups: open at 1440 px wide, 390 px for mobile), `boards/*.dc.html` (their source). The "Canvas file rules" section in `SPEC.md` applies to the design tool, and the path it lists is the tool's scratchpad. Put repository artboards in `docs/design/v2/boards/`.
- `deploy/compose`, `images/server`, `images/sandbox`: deployment.
  `docs/docker.md`: the socket proxy allowlist.
- `scripts/e2e.sh` + `scripts/e2e/scenario.mjs`: end-to-end test.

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
- Never commit secrets. `.env*` files are ignored, except `.env.example` and
  `.env.secrets.example`, which hold placeholders only.
  `scripts/check-staged-secrets.sh` runs as a pre-commit hook
  (`pnpm hooks:install`).
- Docker resources created by tests must carry the `orch.managed` label and be
  removed by the test. Never touch unlabeled Docker resources.
- Conventional Commits, English only.

## Reviewing pull requests

- Request changes only for blocking findings: bugs, security issues, data loss,
  broken contracts or protocol, missing or incorrect tests for changed behaviour,
  or violations of this file. Put style, naming, wording, and optional improvements
  in one summary comment marked “non-blocking”.
- On re-review, check only the commits since the last head you reviewed and whether
  the earlier findings were addressed. Leave settled points closed and skip new
  non-blocking findings.

## Common pitfalls

- Never read `docs/decisions/*`, `docs/protocol.md`, `ARCHITECTURE.md` or
  `pnpm-lock.yaml` in full. Find relevant text with `rg -n` and read line ranges.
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
- A raw socket handed to an HTTP `upgrade` handler has no error listener. Add
  one before any `await`: a client resetting the connection otherwise throws
  an uncaught exception that kills the process (found in M7 through a flaky
  runner test).
- `scripts/e2e.sh` builds the images from the working tree: do not edit files
  while it runs, or it tests (or fails to build) a half-written state.
- `docker compose config` prints the resolved environment, secrets included
  (`.env.secrets` is loaded into the server). Never paste or log its output.
- The callback of a socket write gets `null` on success on some Node
  versions and `undefined` on others, whatever the types say: test it with
  `if (!error)`. The host and the sandbox image run different Node patch
  versions, so run runner changes in the image (the e2e) before trusting
  host tests (found in K1: the runner died at its first DevTools command).
- `esbuild-wasm` crashes when it prints its summary to a stdout that is a
  file. `apps/runner/bundle.mjs` prints its own; keep `logLevel: 'warning'`.
