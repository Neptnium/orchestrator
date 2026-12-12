# Sandbox image

The image every sandbox container runs: the runner bundle and a non-root
`agent` user. The server creates containers from it through
`DockerSandboxProvider` (see `docs/docker.md`).

## Build

From the repository root (the build context; the root `.dockerignore` keeps
`.env*`, `.git`, `node_modules` and `dist` out of it):

```bash
docker build -f images/sandbox/Dockerfile --target runtime -t orch-sandbox:<tag> .
```

`--target runtime` matters: the Dockerfile's last stage, `agents`, adds the
real agent CLIs (Claude Code adapter, Codex). Build that image only for real
agents, under its own name (compose builds it with the `agents` profile):

```bash
docker build -f images/sandbox/Dockerfile --target agents -t orch-sandbox-agents:<tag> .
```

`scripts/check-sandbox-image.sh <image>` verifies that an image contains no
agent CLI.

Optional build arguments: `VERSION` and `REVISION` (OCI labels).

The provider never pulls images: build or pull the image on the Docker host
before starting sandboxes.

## Stages

- **builder** (`node:24.24.0-bookworm-slim`): pnpm 11.25.0 through corepack;
  copies the workspace manifests, `packages/protocol` and `apps/runner` first
  for layer caching, then installs the runner's dependencies
  (`pnpm install --frozen-lockfile --filter @app/runner...`) and runs
  `pnpm --filter @app/runner bundle`, which must produce
  `apps/runner/dist/runner.mjs` (a single self-contained ESM file) and
  `apps/runner/dist/tools.mjs` (the runner's tools: git's credential helper
  and the pull request command).
- **runtime** (`node:24.24.0-bookworm-slim`): `git`, `ca-certificates`,
  `sudo` (no SSH client, no build tools, no agent CLIs); apt lists removed.
- **agents**: installs the CLI versions in `images/sandbox/package.json` and
  their transitive dependencies with `npm ci` from the adjacent
  `package-lock.json`. To update a CLI, edit the manifest and run
  `npm --prefix images/sandbox install --package-lock-only` from the root.
  Keep the platform packages in the lockfile.

The runtime layer installs exact apt package versions from the signed Debian
snapshot in `debian-snapshot.sources`. Update the snapshot timestamps and
the package versions in the Dockerfile together. The snapshot is mounted
only while building that layer. Interactive apt commands in a running
sandbox use the base image's live Debian repositories.

## Contents

| Item              | Value                                                                                     |
| ----------------- | ----------------------------------------------------------------------------------------- |
| User              | `agent`, uid/gid 1001, home `/home/agent`, shell `/bin/bash`                              |
| sudo              | passwordless for `agent` (`/etc/sudoers.d/agent`, mode 0440), so agents can install tools |
| `/data`           | sandbox volume mount point; `/data/workspace` and `/data/runner` owned by `agent`         |
| Runner            | `/opt/runner/runner.mjs`, owned by root, mode 0644                                        |
| Runner tools      | `/opt/runner/tools.mjs`, owned by root, mode 0644 (git credential helper, `orch-pr`)      |
| Working directory | `/data/workspace`                                                                         |
| Environment       | `ORCH_DATA_DIR=/data`, `NODE_ENV=production`                                              |
| Entrypoint        | `node /opt/runner/runner.mjs`                                                             |
| Labels            | OCI `org.opencontainers.image.*`, `orch.role=sandbox-image`                               |

A fresh named volume copies the image's `/data` content and ownership on its
first mount, which is why the directories are created and chowned in the
image. There is no `VOLUME` instruction: it would create unlabeled anonymous
volumes whenever the image runs without the provider's mount.

## Secrets

Nothing secret is in the image or its build arguments. The runner token (and,
from M8, agent credentials) reach the container only as environment variables
set by the server at creation. Git credentials never reach the environment or
the volume: git asks the runner through its credential helper, and the runner
keeps the short-lived token in its process memory (see the runner's README,
"Git").

## Known limitations

- Passwordless `sudo` gives the agent root inside the container, which defeats
  `no-new-privileges`; isolation relies on Docker (see ARCHITECTURE.md,
  "Security model").
- The builder installs the workspace root's dev dependencies along with the
  runner's (pnpm includes the root project); only the bundle reaches the
  runtime stage.
