# syntax=docker/dockerfile:1
#
# Sandbox image: the runner bundle plus a non-root `agent` user.
# Build context: the repository root (its .dockerignore keeps .env*, .git,
# node_modules and dist out of the context).
#
#   docker build -f images/sandbox/Dockerfile -t orch-sandbox:<tag> .
#
# Nothing secret is ever baked in: the runner token and agent credentials are
# passed as container environment variables when the server creates a sandbox.

ARG NODE_IMAGE=node:24.24.0-bookworm-slim

# ---------------------------------------------------------------------------
# builder: install the runner's workspace dependencies and bundle it into a
# single ESM file (apps/runner/dist/runner.mjs).
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS builder

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    PNPM_HOME=/pnpm \
    CI=true
RUN corepack enable && corepack prepare pnpm@11.25.0 --activate

WORKDIR /build

# Workspace manifests first, then only the packages the runner needs, so the
# install layer is reused while dependencies do not change.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY packages/protocol packages/protocol
COPY apps/runner apps/runner

RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store \
 && pnpm install --frozen-lockfile --filter @app/runner...

RUN pnpm --filter @app/runner bundle \
 && test -s apps/runner/dist/runner.mjs

# ---------------------------------------------------------------------------
# runtime: Node, git, sudo and the bundle. No build tools, no agent CLIs.
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime

ARG DEBIAN_FRONTEND=noninteractive
ARG VERSION=dev
ARG REVISION=unknown

LABEL org.opencontainers.image.title="sandbox" \
      org.opencontainers.image.description="Sandbox image: runner bundle and a non-root agent user with passwordless sudo" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.base.name="docker.io/library/node:24.24.0-bookworm-slim" \
      orch.role="sandbox-image"

# git: agents clone and commit. ca-certificates: HTTPS for git and package
# managers. sudo: the agent may install what it needs (owner decision,
# DECISIONS.md Phase 1 answer 5). bash is part of the base image.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates sudo \
 && rm -rf /var/lib/apt/lists/*

# uid 1001: the base image already uses 1000 for `node`.
RUN groupadd --gid 1001 agent \
 && useradd --uid 1001 --gid 1001 --create-home --home-dir /home/agent --shell /bin/bash agent \
 && printf 'agent ALL=(ALL) NOPASSWD:ALL\n' > /etc/sudoers.d/agent \
 && chmod 0440 /etc/sudoers.d/agent \
 && visudo -cf /etc/sudoers.d/agent \
 && mkdir -p /data/workspace /data/runner /opt/runner \
 && chown -R agent:agent /data

# Root-owned and read-only for the agent user (it can still sudo; this only
# avoids accidental edits). /opt/runner is created above: a directory created
# implicitly by COPY --chmod would get 0644 and not be traversable.
COPY --from=builder --chown=root:root --chmod=0644 /build/apps/runner/dist/runner.mjs /opt/runner/runner.mjs

# /data is where the provider mounts the sandbox volume. A fresh named volume
# copies this directory's content and ownership on first mount, so `agent`
# owns it. No VOLUME instruction: it would create unlabeled anonymous volumes
# whenever the image runs without the provider's mount.

ENV ORCH_DATA_DIR=/data \
    NODE_ENV=production

USER agent
WORKDIR /data/workspace

ENTRYPOINT ["node", "/opt/runner/runner.mjs"]
