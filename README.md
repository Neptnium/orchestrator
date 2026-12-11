# Orchestrator

> "Orchestrator" is a temporary working name. See CONTRIBUTING.md for how to
> rename the project.

A self-hosted, open-source orchestrator for AI coding agents. Agents (Claude
Code and Codex first) run in isolated sandboxes on your server while you are
away. You start, watch, steer and approve their work from a web app that also
installs as a PWA on your phone.

## Status

Early prototype. See [PROGRESS.md](PROGRESS.md) for what works today.
License: **TODO, not chosen yet.**

## Quick start

Requirements: Docker with Compose v2.

```bash
cp deploy/compose/.env.example deploy/compose/.env
docker compose -f deploy/compose/docker-compose.yml up --build
```

Open http://localhost:8080 and log in with `ORCH_ADMIN_EMAIL` /
`ORCH_ADMIN_PASSWORD` from `deploy/compose/.env`. Change the placeholder
password and secrets before exposing the server anywhere.

For an HTTPS reverse proxy, set `ORCH_PUBLIC_ORIGIN` to the browser-facing
origin (for example `https://app.example.com`) and `ORCH_COOKIE_SECURE=true`
in `deploy/compose/.env`. Leave `ORCH_PUBLIC_ORIGIN` empty for direct access
on the published port. See the [server's request policy](apps/server/README.md#http-request-policy).

`ORCH_ADMIN_PASSWORD` only seeds the account on the first boot of a database;
changing it later has no effect. To change the admin password of an existing
installation (this also logs out every browser), run:

```bash
docker compose -f deploy/compose/docker-compose.yml exec -T server node dist/cli/reset-admin-password.js admin@example.com
```

and type the new password followed by Enter (it is read from stdin, never
from the command line). While the stored password is still the placeholder,
the server logs a warning at every start and every login.

### Real agents

Sessions can use Claude Code (with a Claude subscription token) or Codex
(with a ChatGPT login) instead of the scripted fake agent. Add
`--profile agents` to build the agents image; see
[docs/real-agents.md](docs/real-agents.md).

## Screenshots

_Placeholder: session list and live session view on desktop and phone._

## Repository layout

```
apps/server        NestJS API, SSE, runner WebSocket, serves the SPA
apps/web           React + Vite SPA / PWA
apps/runner        process running inside each sandbox container
packages/protocol  shared types and runtime schemas (start here)
images/sandbox     sandbox container image
deploy/compose     docker compose deployment
scripts            e2e script, secret check, helpers
docs               protocol reference and guides
```

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md): components, data flow, interfaces, security model.
- [docs/protocol.md](docs/protocol.md): every event type and runner message.
- [docs/design/v2/SPEC.md](docs/design/v2/SPEC.md): V2 interface spec (tokens, components, rules) and static mockups.
- [docs/github.md](docs/github.md): the optional GitHub App integration (git host).
- [CONTRIBUTING.md](CONTRIBUTING.md): local setup, tests, conventions, renaming.
- [DECISIONS.md](DECISIONS.md): decisions and their alternatives.
- [CLAUDE.md](CLAUDE.md) / [AGENTS.md](AGENTS.md): instructions for coding agents.
