# Sandbox image

The image every sandbox container runs: the runner bundle, a headless
Chromium for the live browser and a non-root `agent` user. The server creates containers from it through
`DockerSandboxProvider` (see `docs/docker.md`).

## Build

From the repository root (the build context; the root `.dockerignore` keeps
`.env*`, `.git`, `node_modules` and `dist` out of it):

```bash
docker build -f images/sandbox/Dockerfile --target runtime -t orch-sandbox:<tag> .
```

`--target runtime` matters: the Dockerfile's last stage, `agents`, adds the
real agent CLIs (Claude Code adapter, Codex, Gemini CLI, OpenCode and Aider). Build that image only for real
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
  Then, in a layer of its own, `chromium-headless-shell` (Debian's
  headless-only build, security-supported) and `fonts-liberation`. That
  layer comes before anything that depends on the runner's source, so it is
  rebuilt only when the snapshot or its versions change.
- **agents**: installs the CLI versions in `images/sandbox/package.json` and
  their transitive dependencies with `npm ci` from the adjacent
  `package-lock.json`. To update a CLI, edit the manifest and run
  `npm --prefix images/sandbox install --package-lock-only` from the root.
  Keep the platform packages in the lockfile. What to check in the new
  versions before trusting them: `docs/real-agents.md`, "Updating the agents
  in the sandbox image". Aider is pinned in the Dockerfile
  and installed in its own Python environment.

The runtime layer installs exact apt package versions from the signed Debian
snapshot in `debian-snapshot.sources`. Update the snapshot timestamps and
the package versions in the Dockerfile together. The snapshot is mounted
only while building that layer. Interactive apt commands in a running
sandbox use the base image's live Debian repositories.

`chromium-common` depends on `x11-utils`, which pulls Mesa and LLVM: 208 MB
(44 packages) a headless browser never loads. The Chromium layer installs a
placeholder package named `x11-utils` first, with a lower version than
Debian's, which satisfies the dependency. `apt-get install x11-utils` in a
sandbox replaces it with the real one. Without the placeholder the image is
1.27 GB instead of 989 MB.

Only one font family is installed: a page in a script it does not cover
(CJK, emoji) shows empty boxes until the agent installs fonts.

## Contents

| Item              | Value                                                                                     |
| ----------------- | ----------------------------------------------------------------------------------------- |
| User              | `agent`, uid/gid 1001, home `/home/agent`, shell `/bin/bash`                              |
| sudo              | passwordless for `agent` (`/etc/sudoers.d/agent`, mode 0440), so agents can install tools |
| `/data`           | sandbox volume mount point; `/data/workspace` and `/data/runner` owned by `agent`         |
| Runner            | `/opt/runner/runner.mjs`, owned by root, mode 0644                                        |
| Runner tools      | `/opt/runner/tools.mjs`, owned by root, mode 0644 (git credential helper, `orch-pr`)      |
| Browser           | `/usr/lib/chromium/chromium-headless-shell` 156.0.8078.129 (no setuid sandbox helper)     |
| `orch-browser`    | `/usr/local/bin/orch-browser`: how an agent drives the browser (`orch-browser --help`)    |
| `orch-resources`  | `/usr/local/bin/orch-resources`: view or request sandbox CPU and memory limits            |
| Working directory | `/data/workspace`                                                                         |
| Environment       | `ORCH_DATA_DIR=/data`, `NODE_ENV=production`, `ORCH_BROWSER_EXECUTABLE`,                  |
|                   | `ORCH_BROWSER_NO_SANDBOX=1`                                                               |
| Entrypoint        | `node /opt/runner/runner.mjs`                                                             |
| Labels            | OCI `org.opencontainers.image.*`, `orch.role=sandbox-image`                               |

A fresh named volume copies the image's `/data` content and ownership on its
first mount, which is why the directories are created and chowned in the
image. There is no `VOLUME` instruction: it would create unlabeled anonymous
volumes whenever the image runs without the provider's mount.

## Secrets

Nothing secret is in the image or its build arguments. The runner token (and,
from M8, agent credentials) reach the container only as environment variables
set by the server at creation. Git transport credentials go through the
runner's credential helper, which keeps the short-lived token in process
memory. The pinned `gh` and `glab` clients use scoped read credentials in a
single invocation's environment. Their output is redacted before it reaches
the agent. See [GitHub](../../docs/github.md#credentials-for-sandboxes) and
[GitLab](../../docs/gitlab.md#credentials-for-sandboxes).

## Known limitations

- Passwordless `sudo` gives the agent root inside the container, which defeats
  `no-new-privileges`; isolation relies on Docker (see ARCHITECTURE.md,
  "Security model").
- Chromium runs with `--no-sandbox` (`ORCH_BROWSER_NO_SANDBOX=1`): neither of
  its sandboxes can start under Docker's default seccomp profile and
  capabilities. The container is the boundary; the trade-off and what would
  remove it are in ARCHITECTURE.md, "Security model", "Live browser".
- The browser adds 495 MB to the image (494 MB to 989 MB; 116 MB to 264 MB
  compressed) and, while open with one page, about 70 MiB to a sandbox's
  memory.
- The builder installs the workspace root's dev dependencies along with the
  runner's (pnpm includes the root project); only the bundle reaches the
  runtime stage.
