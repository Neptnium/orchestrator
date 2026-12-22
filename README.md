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

Use the [release installer](docs/install.md) for Docker Compose or Kubernetes
with Helm. For an existing installation, see [Upgrading](docs/upgrade.md).
To build from a checkout, follow the manual steps below.

Requirements: Docker with Compose v2.

```bash
cp deploy/compose/.env.example deploy/compose/.env
docker compose -f deploy/compose/docker-compose.yml up --build
```

`.env` holds what belongs to hosting: the port, the public address, the
database, Docker. Every line is optional for a local trial, and
[the install guide](docs/install.md#environment-reference) lists them all.
Sandbox sizes, limits and retention are set in the app, under Settings. Keys
and credentials go in a separate secrets file (see
[Encryption key](#encryption-key)).

After pulling an update, rebuild with the same Compose profiles you use.
Include `--profile agents` if you use real agents.

On its first start the server has no account, so it prints a one-time
setup token in its logs, on the line marked `*** FIRST-RUN SETUP`. Open
http://localhost:8080: the app asks for that token, an email and a password
(8 characters or more), creates the admin account and logs you in. The token
is valid for one hour; a restart prints a new one while no account exists.
Once the account exists, no token is printed and the setup page is gone.
With `up -d`, find the token with:

```bash
docker compose -f deploy/compose/docker-compose.yml logs server | grep 'FIRST-RUN SETUP'
```

Anyone who can read these logs before you use the token can create the
admin: do the setup right after the first start, and change the secrets in
`deploy/compose/.env` (the Postgres password) before exposing the server
anywhere.

**Automated installs** (CI, scripted deployments) can skip the setup page:
set both `ORCH_ADMIN_EMAIL` and `ORCH_ADMIN_PASSWORD` in
`deploy/compose/.env`. The admin is then created on the first start and no
setup token is printed.

For an HTTPS reverse proxy, set `ORCH_PUBLIC_ORIGIN` to the browser-facing
origin (for example `https://app.example.com`) and `ORCH_COOKIE_SECURE=true`
in `deploy/compose/.env`. Leave `ORCH_PUBLIC_ORIGIN` empty for direct access
on the published port. See the [server's request policy](apps/server/README.md#http-request-policy).

`ORCH_ADMIN_PASSWORD` only seeds the account on the first boot of a database;
changing it later has no effect. To change the admin password of an existing
installation, however the account was created (this also logs out every
browser), run:

```bash
docker compose -f deploy/compose/docker-compose.yml exec -T server node dist/cli/reset-admin-password.js admin@example.com
```

and type the new password followed by Enter (it is read from stdin, never
from the command line). While the stored password is still the placeholder
`change-me-now` (which `.env.example` used to set), the server logs a warning
at every start and every login.

Upgrading an installation created before the setup page needs no step:

- `.env` sets both admin variables: the account is seeded as before.
- `.env` sets only one of them: compose still fills in the other with its
  former default (`admin@example.com` for the email, the placeholder
  `change-me-now` for the password), exactly as before.
- `.env` sets neither (the former compose defaults applied): the account
  already exists, so no setup token is printed and the same login works.

In every case the placeholder warning stays until you reset the password.
Outside compose, setting only one of the two variables stops the server with
a configuration error naming the missing one.

### Encryption key

Project environment values and source control connections (GitHub, GitLab)
are stored encrypted with `ORCH_ENVIRONMENT_KEY`. The server also uses it to
seal the internal runner CA signing key unless you supply a CA. It lives in
the secrets file, `.env.secrets`, for which
`deploy/compose/.env.secrets.example` is a starting point. On a new
installation, set the key from the repository root. See
[Runner channel TLS](docs/runner-tls.md) for existing sandboxes and external CAs. The file is
made readable by you only first, and each step runs only if the one before
it succeeded:

```bash
touch .env.secrets && chmod 600 .env.secrets &&
  key="$(openssl rand -base64 32)" &&
  printf '\nORCH_ENVIRONMENT_KEY=%s\n' "$key" >> .env.secrets &&
  docker compose -f deploy/compose/docker-compose.yml up -d
```

The key starts on a line of its own, even when the file's last line has no
line break.

- **An installation that already stored values or connections** and lost
  the key from its configuration needs the same key back, not a new one: a
  new key cannot read what the old one sealed. Put the former key in the
  secrets file and recreate the server. To replace a key that works, rotate
  it (link below).

- **Where.** In the secrets file (`ORCH_SECRETS_FILE` in
  `deploy/compose/.env`, default `.env.secrets` at the repository root),
  which compose loads into the server as it is. A key written in
  `deploy/compose/.env` never reaches the server: compose only passes on the
  variables its file lists.
- **What.** The base64 of 32 random bytes. Any other value (`test`, a
  password) stops the server with a configuration error.
- **Recreate.** `up -d` recreates the server with the new file;
  `docker compose restart` keeps the old environment.
- **Back it up** with the database: a lost key cannot be recovered, and
  every environment value and connection must then be entered again.

Rotation and details: [apps/server/README.md, "Encryption key"](apps/server/README.md#encryption-key).

### Real agents

Sessions can use Claude Code (with a Claude subscription token) or Codex
(with a ChatGPT login) instead of the scripted fake agent. Add
`--profile agents` to build the agents image; see
[docs/real-agents.md](docs/real-agents.md).

After pulling an update, rebuild with the same profiles you use, including
`--profile agents up --build` for real agents. If
`ORCH_SANDBOX_AGENTS_IMAGE` names a pinned image, select one built from the
same version as the server. An incompatible image fails sandbox startup,
including CLI sign-in, with a rebuild message. For older installations,
see [docs/real-agents.md, "Upgrading"](docs/real-agents.md#upgrading).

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
- [docs/orchestrator.md](docs/orchestrator.md): project conversations, restarting, and history.
- [docs/api.md](docs/api.md): HTTP authentication, token scopes and outgoing webhooks.
- [Backups and recovery](docs/backup-recovery.md) for Compose deployment and runner recoveries.
- [docs/design/v2/SPEC.md](docs/design/v2/SPEC.md): V2 interface spec (tokens, components, rules) and static mockups.
- [docs/github.md](docs/github.md): the optional GitHub App integration (git host).
- [docs/gitlab.md](docs/gitlab.md): the optional GitLab integration (git host).
- [docs/issue-trackers.md](docs/issue-trackers.md): link GitHub Issues, Jira Cloud or Linear and start work from a ticket.
- [docs/sso.md](docs/sso.md): single sign-on with OpenID Connect (Google, Microsoft Entra ID, Okta, Keycloak).
- [CONTRIBUTING.md](CONTRIBUTING.md): local setup, tests, conventions, renaming.
- [DECISIONS.md](DECISIONS.md): decisions and their alternatives.
- [CLAUDE.md](CLAUDE.md) / [AGENTS.md](AGENTS.md): instructions for coding agents.
